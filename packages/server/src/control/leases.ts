import type { EngineToServer, ServerToEngine } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { ProjectWindow, type CoreOverrides, type GovernorStatus, type LeaseKind, type ResourceBudget, type ResourceGovernor } from './governor';

type LeaseMessage = Extract<EngineToServer, { type: 'lease.request' | 'lease.renew' | 'lease.release' }>;
type Answer = Extract<ServerToEngine, { type: 'lease.grant' | 'lease.deny' }>;

interface ArbiterOptions {
  readonly governor: ResourceGovernor;
  /** How long a lease lives unless renewed. */
  readonly ttlMs: number;
  /** How long a request may wait for a slot before it is refused with `wait_timeout`. */
  readonly maxWaitMs?: number;
  /** Answers an engine. */
  readonly send: (projectId: string, answer: Answer) => void;
  /** Told whenever whether anyone waits changes: the pressure monitor samples (and calls `tick`) while anyone does. */
  readonly waiting?: (anyone: boolean) => void;
  readonly now: () => number;
}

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
  /** Set for the host's own request: told the answer here, as no engine asked, and refused sooner than an engine's. */
  readonly host?: { readonly reply: (answer: Answer) => void; readonly maxWaitMs: number } | undefined;
}

/** A lease this server granted: whose it is, its kind and test slot, and when it lapses unless renewed. */
interface Held {
  readonly projectId: string;
  readonly kind: LeaseKind;
  readonly slot: number | undefined;
  readonly grantedAt: number;
  expiresAt: number;
}

/**
 * The host-wide arbiter of `concurrency_leases`, run by the `ResourceGovernor`: engines ask for a slot per dispatch
 * (`agent`), interactive chat turn (`chat`) or test run (`test`). A request past the kind's cap at the host's present
 * pressure waits, and is granted, with a `resourceBudget`, once pressure eases or a slot frees: to the waiting project
 * holding the fewest leases of that kind, then the one that held least over the last few minutes, then first come, so
 * one busy project cannot starve another. Transient CPU or memory pressure only holds the queue; a request is refused
 * at once only when the disk is past its hard floor, and a waiter only when it has waited past `maxWaitMs`.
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
  private anyoneWaited = false;
  /** Open `holdIdleWork` holds: while any is open, `agent` and `chat` requests only wait. */
  private idleHolds = 0;

  constructor(
    private readonly store: GlobalStore,
    private readonly options: ArbiterOptions,
  ) {}

  receive(projectId: string, message: LeaseMessage): void {
    if (message.type === 'lease.request') return this.request({ projectId, requestId: message.requestId }, message.kind);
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
      this.request({ projectId: HOST, requestId: randomUUID(), host: { reply, maxWaitMs } }, 'test');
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
    if (projectId !== HOST) this.store.leases.release(lease.kind, leaseId);
    this.end(leaseId, lease, this.options.now());
    this.grantWaiting(lease.kind);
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
      if (lease.kind === 'agent' || lease.kind === 'chat') return true;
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
        active: [...this.held.values()].filter((lease) => lease.kind === kind).length,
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

  private request(asker: Pick<Waiter, 'projectId' | 'requestId' | 'host'>, kind: LeaseKind): void {
    const { projectId, requestId } = asker;
    // a disk past its floor does not ease on its own: the request is refused, not queued
    if (this.options.governor.floor() === 'disk') return this.answer(asker, { type: 'lease.deny', requestId, reason: 'disk' });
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
    if (lease && lease.projectId === projectId && this.store.leases.renew(lease.kind, leaseId, this.options.ttlMs)) {
      lease.expiresAt = now + this.options.ttlMs;
      return this.options.send(projectId, { type: 'lease.grant', requestId, leaseId, resourceBudget: this.options.governor.budget(lease.kind, lease.slot) });
    }
    this.options.send(projectId, { type: 'lease.deny', requestId, reason: 'expired' });
    // the lapsed lease's slot is free for whoever waits
    if (lease && lease.projectId === projectId) {
      this.end(leaseId, lease, now);
      this.grantWaiting(lease.kind);
    }
  }

  /**
   * Grants waiting requests while the kind's cap at the present pressure has room, fairest first (see `nextFair`).
   * A disk past its floor refuses everyone waiting; any other pressure, a memory floor included, only holds them.
   */
  private grantWaiting(kind: LeaseKind): void {
    if (kind === 'test' || this.idleHolds === 0) this.grantQueue(kind);
    this.noteWaiting();
  }

  private grantQueue(kind: LeaseKind): void {
    const queue = this.waiters[kind];
    if (queue.length === 0) return;
    const { governor } = this.options;
    if (governor.floor() === 'disk') {
      for (const waiter of queue.splice(0)) this.answer(waiter, { type: 'lease.deny', requestId: waiter.requestId, reason: 'disk' });
      return;
    }
    const capacity = governor.capFor(kind);
    // no room at this pressure: nothing to weigh, and no transaction to open
    if (capacity <= 0) return;
    const now = this.options.now();
    this.expire(now);
    while (queue.length > 0) {
      const at = this.nextFair(queue, kind, now);
      const next = queue[at]!;
      const slot = kind === 'test' ? this.freeSlot() : undefined;
      if (kind === 'test' && slot === undefined) return;
      if (!this.take(next, kind, capacity)) return;
      queue.splice(at, 1);
      this.held.set(next.leaseId, { projectId: next.projectId, kind, slot, grantedAt: now, expiresAt: next.host ? Infinity : now + this.options.ttlMs });
      this.window.add(next.projectId, 'waitMs', now - next.since, now);
      this.answer(next, { type: 'lease.grant', requestId: next.requestId, leaseId: next.leaseId, resourceBudget: governor.budget(kind, slot) });
    }
  }

  /**
   * Takes one of `capacity` places for `waiter`. The host's own lease has no project to be stored under and dies with this
   * process, so it lives in `held` alone, without a time limit, and leaves the engines that much less room.
   */
  private take({ leaseId, projectId, host }: Waiter, kind: LeaseKind, capacity: number): boolean {
    const live = [...this.held.values()].filter((lease) => lease.kind === kind);
    if (host) return live.length < capacity;
    const room = capacity - live.filter((lease) => lease.projectId === HOST).length;
    return this.store.leases.acquire({ scope: kind, holder: leaseId, projectId, capacity: room, ttlMs: this.options.ttlMs });
  }

  /** The lowest test slot no live test lease holds. */
  private freeSlot(): number | undefined {
    const taken = new Set([...this.held.values()].filter((lease) => lease.kind === 'test').map((lease) => lease.slot));
    const free = this.options.governor.partition.testSlots.findIndex((_, slot) => !taken.has(slot));
    return free >= 0 ? free : undefined;
  }

  /**
   * The index of the waiter in a non-empty `queue` to grant next: its project holds the fewest live leases of `kind`,
   * then held the least (decayed) over the last few minutes, then asked first.
   */
  private nextFair(queue: readonly Waiter[], kind: LeaseKind, now: number): number {
    const weigh = new Map<string, readonly [number, number]>();
    const weight = (projectId: string) => weigh.get(projectId) ?? weigh.set(projectId, this.weightOf(projectId, kind, now)).get(projectId)!;
    let best = 0;
    queue.forEach((waiter, at) => {
      const [count, score] = weight(waiter.projectId);
      const [bestCount, bestScore] = weight(queue[best]!.projectId);
      if (count < bestCount || (count === bestCount && score < bestScore)) best = at;
    });
    return best;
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

/** A decayed hold score as it stands at `now`. */
const decay = (past: { readonly score: number; readonly at: number }, now: number): number => past.score * Math.exp(-(now - past.at) / HOLD_DECAY_MS);
