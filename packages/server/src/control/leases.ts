import { matchMachine, type EngineToServer, type MachineFacts, type MachineNeed, type ServerToEngine, type WorkerRunnableAiTool, type WorkerTelemetry } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { bestCheckMachine, MachineSpeedTracker } from './machine-speed';
import { ProjectWindow, type CoreOverrides, type GovernorStatus, type LeaseKind, type ResourceBudget, type ResourceGovernor } from './governor';
import { closest, loadScore, refusalOf, WorkerPool, type Choice, type NoMatch, type WorkKind } from './worker-pool';

type LeaseMessage = Extract<EngineToServer, { type: 'lease.request' | 'lease.renew' | 'lease.release' }>;
type Answer = Extract<ServerToEngine, { type: 'lease.grant' | 'lease.deny' }>;
type Cancel = Extract<ServerToEngine, { type: 'lease.cancel' }>;

interface ArbiterOptions {
  readonly governor: ResourceGovernor;
  /** How long a lease lives unless renewed. */
  readonly ttlMs: number;
  /** How long a request may wait for a slot before it is refused with `wait_timeout`. */
  readonly maxWaitMs?: number;
  /** Answers an engine, or tells it a placement was cancelled. */
  readonly send: (projectId: string, answer: Answer | Cancel) => void;
  /** Told whenever whether anyone waits changes: the pressure monitor samples (and calls `tick`) while anyone does. */
  readonly waiting?: (anyone: boolean) => void;
  /** Told when a lease on a remote worker ends, however it does. */
  readonly placementEnded?: (leaseId: string) => void;
  readonly now: () => number;
  /** Each online worker's latest live processor and memory; absent for one that has not reported. */
  readonly telemetries?: () => ReadonlyMap<string, WorkerTelemetry>;
  /** Whether a worker is installing its tools now; no job is placed on it while it is. */
  readonly provisioning?: (workerId: string) => boolean;
  /** What this computer is, for jobs that name a `need`; defaults to the running process's platform and architecture. */
  readonly machine?: MachineFacts;
}

/** Why this computer runs fewer jobs than its cores allow. */
type ThrottleReason = 'cpu' | 'memory' | 'pressure';
const KINDS = ['agent', 'chat', 'test'] as const satisfies readonly LeaseKind[];
const DEFAULT_MAX_WAIT_MS = 30 * 60_000;
/** How many requests of one kind a project may have waiting at once: past it, a request is refused with `cap`. */
export const MAX_WAITERS_PER_PROJECT = 64;
/** The time constant hold time decays by in the fair order: what a project held five minutes ago weighs about a third. */
const HOLD_DECAY_MS = 5 * 60_000;
/** Who the host's own leases belong to: no project has an empty id. */
const HOST = '';
/** How long the host's own test run waits for a slot: someone is watching for its answer. */
const HOST_MAX_WAIT_MS = 2 * 60_000;

interface Waiter {
  readonly projectId: string;
  readonly requestId: string;
  readonly leaseId: string;
  readonly since: number;
  /** The job can run on a remote worker. */
  readonly remote: boolean;
  /** The AI tool that worker must have; only an AI turn names one. */
  readonly tool?: WorkerRunnableAiTool | undefined;
  /** The machine the job needs; absent when it may run anywhere. */
  readonly need?: MachineNeed | undefined;
  /** Set for the host's own request: told the answer here, as no engine asked, and refused sooner than an engine's. */
  readonly host?: { readonly reply: (answer: Answer) => void; readonly maxWaitMs: number } | undefined;
}

/** A lease this server granted: whose it is, its kind and test slot, and when it lapses unless renewed. */
interface Held {
  readonly projectId: string;
  readonly kind: LeaseKind;
  readonly slot: number | undefined;
  /** The remote worker it was placed on; undefined for work on this computer. */
  readonly workerId: string | undefined;
  readonly grantedAt: number;
  expiresAt: number;
}

/** One pass's reading of the worker pool; undefined when nobody waiting can run remotely. */
/** Remote workers tell only light agent turns from heavy test checks. */
const workKind = (kind: LeaseKind): WorkKind => (kind === 'test' ? 'test' : 'agent');

/** One pass's readings of the pool, one for each AI tool asked for. */
type Survey = (tool?: WorkerRunnableAiTool, need?: MachineNeed) => Choice;

/** Where a waiter could be granted now: on a worker, or (undefined `worker`) on this computer. */
interface Placement {
  readonly worker?: Choice['worker'];
}

/** The `concurrency_leases` scope a lease counts in: each worker's slots apart, so none takes from this computer's caps. */
const scopeOf = ({ kind, workerId }: Pick<Held, 'kind' | 'workerId'>): string => (workerId === undefined ? kind : `worker:${workerId}`);

/**
 * The host-wide arbiter of `concurrency_leases`, run by the `ResourceGovernor`: engines ask for a slot per dispatch
 * (`agent`), interactive chat turn (`chat`) or test run (`test`). A request past the kind's cap at the host's present
 * pressure waits, and is granted, with a `resourceBudget`, once pressure eases or a slot frees: to the waiting project
 * holding the fewest leases of that kind, then the one that held least over the last few minutes, then first come, so
 * one busy project cannot starve another. Transient CPU or memory pressure only holds the queue; a request is refused
 * at once only when the disk is past its hard floor, and a waiter only when it has waited past `maxWaitMs`.
 *
 * Connected remote workers add slots to the same queue (see `WorkerPool`): a job that says it can run on one is placed
 * there, whatever this computer's pressure, and counts against none of its caps.
 *
 * Every grant is remembered here with its project, so an engine can renew or release only its own leases, never
 * another project's; the leases themselves live in `global.db`, which the server alone opens.
 */
export class LeaseArbiter {
  private waiters: Record<LeaseKind, Waiter[]> = { agent: [], chat: [], test: [] };
  private readonly held = new Map<string, Held>();
  /** Per project and kind, the decayed hold time of leases that ended (`score` as of `at`). */
  private readonly decayed = new Map<string, { score: number; at: number }>();
  private readonly window = new ProjectWindow();
  /** How long heavy checks really took per project and machine; ranks where the next one runs. */
  private readonly speeds = new MachineSpeedTracker();
  private readonly pool: WorkerPool;
  private anyoneWaited = false;
  /** Open `holdIdleWork` holds: while any is open, `agent` and `chat` requests only wait. */
  private idleHolds = 0;

  constructor(
    private readonly store: GlobalStore,
    private readonly options: ArbiterOptions,
  ) {
    this.pool = new WorkerPool(store.workers, options.telemetries, options.provisioning);
  }

  receive(projectId: string, message: LeaseMessage): void {
    if (message.type === 'lease.request') {
      const { requestId, kind } = message;
      // an AI turn can only be placed once it names its tool
      const tool = kind === 'agent' ? message.remoteTool : undefined;
      const remote = kind === 'test' ? message.remote === true : tool !== undefined;
      return this.request({ projectId, requestId, remote, tool, need: message.need }, kind);
    }
    if (message.type === 'lease.renew') return this.renew(projectId, message.requestId, message.leaseId);
    this.release(projectId, message.leaseId);
  }

  /**
   * Runs `work` on a test slot for the host itself, queued with the engines' test runs, within the budget it is handed.
   * The slot is given back however `work` ends; rejects, never running it, when none comes free in time.
   */
  async withHostTestSlot<T>(work: (budget: ResourceBudget | undefined) => Promise<T>, maxWaitMs: number = HOST_MAX_WAIT_MS): Promise<T> {
    const { leaseId, resourceBudget } = await new Promise<Extract<Answer, { type: 'lease.grant' }>>((resolve, reject) => {
      const reply = (answer: Answer): void => {
        if (answer.type === 'lease.grant') resolve(answer);
        else reject(new Error(answer.reason === 'disk' ? 'This host is almost out of disk space, so no checks can run' : 'This host is busy with other test runs; try again in a few minutes'));
      };
      this.request({ projectId: HOST, requestId: randomUUID(), remote: false, host: { reply, maxWaitMs } }, 'test');
    });
    try {
      return await work(resourceBudget);
    } finally {
      this.release(HOST, leaseId);
    }
  }

  private release(projectId: string, leaseId: string): void {
    const lease = this.held.get(leaseId);
    // a lease this server never granted to this project is not this engine's to give back
    if (!lease || lease.projectId !== projectId) return;
    if (projectId !== HOST) this.store.leases.release(scopeOf(lease), leaseId);
    // only a check that ran to its normal end says how fast its machine is: a lapsed or lost lease may have been cut short
    if (lease.kind === 'test' && projectId !== HOST && lease.expiresAt > this.options.now()) this.speeds.record(projectId, machineKeyOf(lease.workerId), this.options.now() - lease.grantedAt);
    this.end(leaseId, lease, this.options.now());
    this.grantFreed(lease);
  }

  /** A worker's slots are shared by test runs and builds, so freeing one offers it to both; finishing work goes first. */
  private grantFreed({ kind, workerId }: Pick<Held, 'kind' | 'workerId'>): void {
    if (workerId === undefined) return this.grantWaiting(kind);
    this.grantWaiting('test');
    this.grantWaiting('agent');
  }

  /** The remote worker a lease `projectId` holds is on; undefined for any other lease. */
  placementOf(projectId: string, leaseId: string): string | undefined {
    const lease = this.held.get(leaseId);
    return lease?.projectId === projectId ? lease.workerId : undefined;
  }

  /** This computer's agent-job limit now, its limit when unpressed, and (when lower) why. */
  localLimit(): { readonly slots: number; readonly baseSlots: number; readonly throttleReason?: ThrottleReason } {
    const { governor } = this.options;
    const baseSlots = governor.caps.agent;
    const slots = governor.capFor('agent');
    if (slots >= baseSlots) return { slots, baseSlots };
    const { cpuPercent, memAvailableBytes, memTotalBytes } = governor.pressure.current();
    const memPercent = memTotalBytes > 0 ? 100 * (1 - memAvailableBytes / memTotalBytes) : 0;
    const floor = governor.floor();
    return { slots, baseSlots, throttleReason: floor === 'memory' || (floor === null && memPercent > cpuPercent) ? 'memory' : floor === 'disk' ? 'pressure' : 'cpu' };
  }

  /** How many jobs each remote worker is running now. */
  workerLoad(): ReadonlyMap<string, number> {
    return this.pool.running();
  }

  /**
   * Call when a worker, or what it may work for, changes. Placements it can no longer serve are cancelled (never moved
   * to this computer), and waiting jobs are offered whatever slots there are now.
   */
  workersChanged(): void {
    for (const leaseId of this.pool.lost()) {
      const lease = this.held.get(leaseId);
      if (!lease) continue;
      this.store.leases.release(scopeOf(lease), leaseId);
      this.end(leaseId, lease, this.options.now());
      this.options.send(lease.projectId, { type: 'lease.cancel', leaseId });
    }
    this.grantWaiting('test');
    this.grantWaiting('agent');
  }

  private answer(waiter: Pick<Waiter, 'projectId' | 'host'>, answer: Answer): void {
    if (waiter.host) waiter.host.reply(answer);
    else this.options.send(waiter.projectId, answer);
  }

  /** Forgets an engine that stopped: its open requests leave the queues, so no slot is granted to it, and those behind it move up. */
  drop(projectId: string): void {
    const now = this.options.now();
    for (const kind of KINDS) {
      this.waiters[kind] = this.waiters[kind].filter((waiter) => {
        if (waiter.projectId !== projectId) return true;
        this.window.add(projectId, 'waitMs', now - waiter.since, now);
        return false;
      });
      this.grantWaiting(kind);
    }
    this.noteWaiting();
  }

  /** Re-weighs every queue: lapsed leases free their slots, eased pressure grants, and overdue waiters are refused. */
  tick(): void {
    const now = this.options.now();
    const maxWaitMs = this.options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    for (const kind of KINDS) {
      this.waiters[kind] = this.waiters[kind].filter((waiter) => {
        if (now - waiter.since < (waiter.host?.maxWaitMs ?? maxWaitMs)) return true;
        this.window.add(waiter.projectId, 'waitMs', now - waiter.since, now);
        this.window.add(waiter.projectId, 'timeouts', 1, now);
        this.answer(waiter, { type: 'lease.deny', requestId: waiter.requestId, reason: 'wait_timeout' });
        return false;
      });
      this.grantWaiting(kind);
    }
    for (const [key, past] of this.decayed) if (decay(past, now) < 1) this.decayed.delete(key);
  }

  /**
   * Pauses new `agent` and `chat` grants while none is held or waiting, returning the release that resumes them; null
   * while any such work exists. Requests made meanwhile wait in their queues, so maintenance that replaces a tool in
   * place (a CLI's `npm install -g`) never races a worker starting it. The release is safe to call more than once.
   */
  holdIdleWork(): (() => void) | null {
    if (this.hasAgentOrChatWork()) return null;
    this.idleHolds += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.idleHolds -= 1;
      this.grantWaiting('agent');
      this.grantWaiting('chat');
    };
  }

  private hasAgentOrChatWork(): boolean {
    this.expire(this.options.now());
    for (const lease of this.held.values()) {
      // a worker runs its own tools, so its jobs never race maintenance on this computer
      if (lease.workerId === undefined && (lease.kind === 'agent' || lease.kind === 'chat')) return true;
    }
    return this.waiters.agent.length > 0 || this.waiters.chat.length > 0;
  }

  /**
   * Re-partitions the host's cores live. Held leases are never revoked (a kind over its new cap just grants nothing
   * until enough end); a kind whose cap grew grants its waiters at once.
   */
  reconfigure(overrides: CoreOverrides): void {
    this.options.governor.reconfigure(overrides);
    for (const kind of KINDS) this.grantWaiting(kind);
  }

  /** The slices one project may build at once, as `snapshot.config` carries it to the engines. */
  maxParallelSlices(): number {
    return this.options.governor.parallelSlices.effective;
  }

  /** The governor's state for `global.server.status`: pressure, partition, each kind's load and the last hour by project. */
  status(): GovernorStatus {
    const now = this.options.now();
    this.expire(now);
    const { governor } = this.options;
    const { partition } = governor;
    const live = new Map<string, { activeLeases: number; waitingLeases: number; openMs: number }>();
    const entry = (projectId: string) => live.get(projectId) ?? live.set(projectId, { activeLeases: 0, waitingLeases: 0, openMs: 0 }).get(projectId)!;
    for (const lease of this.held.values()) {
      const each = entry(lease.projectId);
      each.activeLeases += 1;
      each.openMs += now - lease.grantedAt;
    }
    for (const kind of KINDS) for (const waiter of this.waiters[kind]) entry(waiter.projectId).waitingLeases += 1;
    const projects = new Set([...this.window.projects(now), ...live.keys()]);
    projects.delete(HOST);
    return {
      pressure: governor.level,
      usableCores: partition.usable.length,
      reservedCores: partition.reserved.length,
      testSlots: partition.testSlots.length,
      coresPerTestSlot: partition.testSlots[0]?.length ?? 0,
      agentPoolCores: partition.agentPool.length,
      agentCap: governor.caps.agent,
      autoMaxParallelSlices: governor.parallelSlices.auto,
      maxParallelSlices: governor.parallelSlices.effective,
      leases: KINDS.map((kind) => ({
        kind,
        // against this computer's cap, so its own leases alone
        active: this.localLeases(kind).length,
        waiting: this.waiters[kind].length,
        cap: governor.capFor(kind),
      })),
      projects: [...projects].sort().map((projectId) => {
        const { activeLeases, waitingLeases, openMs } = live.get(projectId) ?? { activeLeases: 0, waitingLeases: 0, openMs: 0 };
        const totals = this.window.totals(projectId, now);
        return { projectId, activeLeases, waitingLeases, ...totals, heldMs1h: Math.min(60 * 60_000, totals.heldMs1h + openMs) };
      }),
    };
  }

  private request(asker: Pick<Waiter, 'projectId' | 'requestId' | 'remote' | 'tool' | 'need' | 'host'>, kind: LeaseKind): void {
    const { projectId, requestId } = asker;
    // no machine can ever run it as things stand: refused before disk or queue limits say anything misleading
    const unmet = this.unmet(asker, this.surveys(kind));
    if (unmet) return this.answer(asker, { type: 'lease.deny', requestId, reason: 'no_match', detail: unmet });
    // a disk past its floor does not ease on its own: the request is refused, not queued, unless a worker can take it
    if (this.options.governor.floor() === 'disk' && !(asker.remote && this.surveys(kind)(asker.tool, asker.need).qualified)) {
      return this.answer(asker, { type: 'lease.deny', requestId, reason: 'disk' });
    }
    // one project cannot grow the queues without bound, nor wait twice under one request id
    if (this.overQueued(projectId, requestId, kind)) return this.answer(asker, { type: 'lease.deny', requestId, reason: 'cap' });
    this.waiters[kind].push({ ...asker, leaseId: `${kind}:${randomUUID()}`, since: this.options.now() });
    this.grantWaiting(kind);
  }

  /** Whether `projectId` already waits under `requestId` (any kind), or has `MAX_WAITERS_PER_PROJECT` of `kind` waiting. */
  private overQueued(projectId: string, requestId: string, kind: LeaseKind): boolean {
    for (const each of KINDS) if (this.waiters[each].some((waiter) => waiter.projectId === projectId && waiter.requestId === requestId)) return true;
    let mine = 0;
    for (const waiter of this.waiters[kind]) if (waiter.projectId === projectId && ++mine >= MAX_WAITERS_PER_PROJECT) return true;
    return false;
  }

  private renew(projectId: string, requestId: string, leaseId: string): void {
    const lease = this.held.get(leaseId);
    const now = this.options.now();
    if (lease && lease.projectId === projectId && this.store.leases.renew(scopeOf(lease), leaseId, this.options.ttlMs)) {
      lease.expiresAt = now + this.options.ttlMs;
      return this.options.send(projectId, { type: 'lease.grant', requestId, leaseId, ...this.budgetOf(lease) });
    }
    this.options.send(projectId, { type: 'lease.deny', requestId, reason: 'expired' });
    // the lapsed lease's slot is free for whoever waits
    if (lease && lease.projectId === projectId) {
      this.end(leaseId, lease, now);
      this.grantFreed(lease);
    }
  }

  /** A grant's budget of this computer; a worker's job is not sized from it, so it carries none. */
  private budgetOf({ kind, slot, workerId }: Pick<Held, 'kind' | 'slot' | 'workerId'>): { resourceBudget?: ResourceBudget } {
    return workerId === undefined ? { resourceBudget: this.options.governor.budget(kind, slot) } : {};
  }

  /**
   * Grants waiting requests while there is room, on a worker or under this computer's cap at its present pressure,
   * fairest first (see `nextFair`). A disk past its floor refuses everyone no worker can take; any other pressure, a
   * memory floor included, only holds them.
   */
  private grantWaiting(kind: LeaseKind): void {
    this.grantQueue(kind);
    this.noteWaiting();
  }

  private grantQueue(kind: LeaseKind): void {
    this.refuseUnmatched(kind);
    const queue = this.waiters[kind];
    if (queue.length === 0) return;
    const survey = queue.some((waiter) => waiter.remote) ? this.surveys(kind) : undefined;
    const held = kind !== 'test' && this.idleHolds > 0;
    if (held && !survey) return;
    const { governor } = this.options;
    if (governor.floor() === 'disk') this.refuseForDisk(kind, survey);
    const capacity = held ? 0 : governor.capFor(kind);
    // no room anywhere: nothing to weigh, and no transaction to open
    if (capacity <= 0 && !survey) return;
    this.grantReady(kind, survey, capacity, this.options.now());
  }

  private surveys(kind: LeaseKind): Survey {
    const byAsk = new Map<string, () => Choice>();
    return (tool, need) => {
      const key = `${tool ?? ''}\u0000${need ? JSON.stringify(need) : ''}`;
      let survey = byAsk.get(key);
      if (!survey) byAsk.set(key, (survey = this.pool.survey(workKind(kind), tool, need)));
      return survey();
    };
  }

  /** Why no machine fits `waiter`'s need now (this computer, and the workers it may use); undefined when one does or it names none. */
  private unmet({ need, remote, tool }: Pick<Waiter, 'need' | 'remote' | 'tool'>, survey: Survey): NoMatch | undefined {
    if (!need) return undefined;
    const local = matchMachine(need, this.machine());
    if (local.ok) return undefined;
    if (!remote) return refusalOf(local);
    const choice = survey(tool, need);
    return choice.qualified ? undefined : closest([refusalOf(local), ...(choice.unmet ? [choice.unmet] : [])]);
  }

  /** Refuses the waiters whose machine need nothing fits any more, e.g. the last matching worker disconnected. */
  private refuseUnmatched(kind: LeaseKind): void {
    if (!this.waiters[kind].some((waiter) => waiter.need)) return;
    const survey = this.surveys(kind);
    const now = this.options.now();
    this.waiters[kind] = this.waiters[kind].filter((waiter) => {
      const detail = this.unmet(waiter, survey);
      if (!detail) return true;
      this.window.add(waiter.projectId, 'waitMs', now - waiter.since, now);
      this.answer(waiter, { type: 'lease.deny', requestId: waiter.requestId, reason: 'no_match', detail });
      return false;
    });
  }

  /** Grants, one at a time and fairest first, every waiter there is now a place for. */
  private grantReady(kind: LeaseKind, survey: Survey | undefined, capacity: number, now: number): void {
    this.expire(now);
    for (;;) {
      const ready = this.readyWaiters(kind, survey, capacity);
      if (ready.size === 0) return;
      const next = this.nextFair([...ready.keys()], kind, now);
      const { worker } = ready.get(next)!;
      // the store refused a local place it was thought to have: offer this computer nothing more in this pass
      if (!this.grant(next, kind, worker, capacity, now)) {
        if (worker) return;
        capacity = 0;
      }
    }
  }

  /** The waiters of `kind` that could be granted now, in queue order, each with where. */
  private readyWaiters(kind: LeaseKind, survey: Survey | undefined, capacity: number): Map<Waiter, Placement> {
    const localLoad = this.localLoad(kind, capacity);
    const ready = new Map<Waiter, Placement>();
    for (const waiter of this.waiters[kind]) {
      const placement = this.placementFor(kind, waiter, survey, this.fitsHere(waiter) ? localLoad : undefined);
      if (placement) ready.set(waiter, placement);
    }
    return ready;
  }

  /**
   * Where a job that can run remotely goes. An AI turn goes to the best worker with room, else this computer. A heavy
   * check goes to whichever machine, worker or this computer, is expected to finish soonest (see `bestCheckMachine`).
   * `localLoad` is undefined while this computer has no free slot. A saturated worker is never offered, but a saturated
   * computer (`localLoad` Infinity) still takes the job when no worker can: its own pressure already shrinks its slots
   * through the governor's `capFor`, so it is throttled rather than refused.
   */
  private placementFor(kind: LeaseKind, waiter: Waiter, survey: Survey | undefined, localLoad: number | undefined): Placement | undefined {
    const choice = waiter.remote ? survey?.(waiter.tool, waiter.need) : undefined;
    if (kind === 'test' && choice?.worker && waiter.projectId !== HOST) return this.fastestCheck(waiter.projectId, choice, localLoad);
    if (choice?.worker) return { worker: choice.worker };
    return localLoad === undefined ? undefined : {};
  }

  /** The worker or this computer expected to finish a check of `projectId` soonest; `choice.worker` is known to exist. */
  private fastestCheck(projectId: string, choice: Choice, localLoad: number | undefined): Placement {
    const local = machineKeyOf(undefined);
    const candidates = choice.roomy.map(({ id, load }) => ({ machineKey: machineKeyOf(id), load }));
    if (localLoad !== undefined && localLoad < Infinity) candidates.push({ machineKey: local, load: localLoad });
    const best = bestCheckMachine(this.speeds, projectId, candidates);
    return best === local ? {} : { worker: choice.roomy.find(({ id }) => machineKeyOf(id) === best) ?? choice.worker };
  }

  private machine(): MachineFacts {
    return { ...(this.options.machine ?? { os: process.platform, arch: process.arch }), labels: this.store.workers.localLabels() };
  }

  /** Whether this computer is a machine `waiter` may run on. */
  private fitsHere({ need }: Pick<Waiter, 'need'>): boolean {
    return !need || matchMachine(need, this.machine()).ok;
  }

  private refuseForDisk(kind: LeaseKind, survey: Survey | undefined): void {
    this.waiters[kind] = this.waiters[kind].filter((waiter) => {
      if (waiter.remote && survey?.(waiter.tool, waiter.need).qualified) return true;
      this.answer(waiter, { type: 'lease.deny', requestId: waiter.requestId, reason: 'disk' });
      return false;
    });
  }

  private localLeases(kind: LeaseKind): Held[] {
    return [...this.held.values()].filter((lease) => lease.kind === kind && lease.workerId === undefined);
  }

  /** This computer's {@link loadScore} from its live pressure and share of `capacity`; undefined when it has no room. */
  private localLoad(kind: LeaseKind, capacity: number): number | undefined {
    const jobs = this.localLeases(kind).length;
    if (jobs >= capacity || (kind === 'test' && this.freeSlot() === undefined)) return undefined;
    const { cpuPercent, memAvailableBytes, memTotalBytes } = this.options.governor.pressure.current();
    return loadScore({ jobs, slots: capacity, cpuPercent, memUsedRatio: memTotalBytes > 0 ? 1 - memAvailableBytes / memTotalBytes : 0 });
  }

  /** Takes the place in `global.db`, remembers the lease and answers; false when the scope turned out to be full. */
  private grant(waiter: Waiter, kind: LeaseKind, worker: Choice['worker'], capacity: number, now: number): boolean {
    const { leaseId, projectId, requestId, host, since } = waiter;
    const slot = !worker && kind === 'test' ? this.freeSlot() : undefined;
    const lease = { projectId, kind, slot, workerId: worker?.id, grantedAt: now, expiresAt: host ? Infinity : now + this.options.ttlMs };
    if (!this.take(waiter, lease, worker ? worker.slots : capacity)) return false;
    this.waiters[kind].splice(this.waiters[kind].indexOf(waiter), 1);
    this.held.set(leaseId, lease);
    if (worker) this.pool.occupy(leaseId, worker.id, projectId, workKind(kind));
    this.window.add(projectId, 'waitMs', now - since, now);
    this.answer(waiter, { type: 'lease.grant', requestId, leaseId, ...this.budgetOf(lease), ...(worker ? { workerId: worker.id } : {}) });
    return true;
  }

  /**
   * Takes one of `capacity` places in the lease's scope. The host's own lease has no project to be stored under and dies
   * with this process, so it lives in `held` alone, without a time limit, and leaves the engines that much less room.
   */
  private take({ leaseId, projectId, host }: Waiter, lease: Held, capacity: number): boolean {
    // `localRoom` already saw a place free for the host
    if (host) return true;
    const hosts = lease.workerId === undefined ? this.localLeases(lease.kind).filter((each) => each.projectId === HOST).length : 0;
    return this.store.leases.acquire({ scope: scopeOf(lease), holder: leaseId, projectId, capacity: capacity - hosts, ttlMs: this.options.ttlMs });
  }

  /** The lowest test slot no live test lease holds. */
  private freeSlot(): number | undefined {
    const taken = new Set([...this.held.values()].filter((lease) => lease.kind === 'test').map((lease) => lease.slot));
    const free = this.options.governor.partition.testSlots.findIndex((_, slot) => !taken.has(slot));
    return free >= 0 ? free : undefined;
  }

  /**
   * The waiter in a non-empty `queue` to grant next: its project holds the fewest live leases of `kind`,
   * then held the least (decayed) over the last few minutes, then asked first.
   */
  private nextFair(queue: readonly Waiter[], kind: LeaseKind, now: number): Waiter {
    const weigh = new Map<string, readonly [number, number]>();
    const weight = (projectId: string) => weigh.get(projectId) ?? weigh.set(projectId, this.weightOf(projectId, kind, now)).get(projectId)!;
    let best = 0;
    queue.forEach((waiter, at) => {
      const [count, score] = weight(waiter.projectId);
      const [bestCount, bestScore] = weight(queue[best]!.projectId);
      if (count < bestCount || (count === bestCount && score < bestScore)) best = at;
    });
    return queue[best]!;
  }

  /** How many live leases of `kind` `projectId` holds, and its decayed hold time (ended leases plus open ones). */
  private weightOf(projectId: string, kind: LeaseKind, now: number): readonly [number, number] {
    let count = 0;
    let open = 0;
    for (const lease of this.held.values()) {
      if (lease.projectId !== projectId || lease.kind !== kind) continue;
      count += 1;
      open += now - lease.grantedAt;
    }
    const past = this.decayed.get(`${projectId}\u0000${kind}`);
    return [count, open + (past ? decay(past, now) : 0)];
  }

  /** Frees every lease past its time: a holder that died without releasing gives its slot back. */
  private expire(now: number): void {
    for (const [leaseId, lease] of this.held) if (lease.expiresAt <= now) this.end(leaseId, lease, Math.min(now, lease.expiresAt));
  }

  /** Forgets a lease that ended at `at`, counting its hold time toward its project's decayed score and hour. */
  private end(leaseId: string, lease: Held, at: number): void {
    if (!this.held.delete(leaseId)) return;
    this.pool.vacate(leaseId);
    if (lease.workerId !== undefined) this.options.placementEnded?.(leaseId);
    const heldMs = Math.max(0, at - lease.grantedAt);
    const key = `${lease.projectId}\u0000${lease.kind}`;
    const past = this.decayed.get(key);
    const now = this.options.now();
    this.decayed.set(key, { score: heldMs + (past ? decay(past, now) : 0), at: now });
    this.window.add(lease.projectId, 'heldMs', heldMs, at);
  }

  private noteWaiting(): void {
    const anyone = KINDS.some((kind) => this.waiters[kind].length > 0);
    if (anyone === this.anyoneWaited) return;
    this.anyoneWaited = anyone;
    this.options.waiting?.(anyone);
  }
}

/** The speed tracker's name for a machine: a worker by id, or this computer when `workerId` is undefined. */
const machineKeyOf = (workerId: string | undefined): string => (workerId === undefined ? 'local' : `worker:${workerId}`);

/** A decayed hold score as it stands at `now`. */
const decay = (past: { readonly score: number; readonly at: number }, now: number): number => past.score * Math.exp(-(now - past.at) / HOLD_DECAY_MS);
