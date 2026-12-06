import { createHash } from 'node:crypto';
import type { ProcessRecord } from '../../shared/contracts/orchestration';
import type { OrchestrationStore } from '../store/OrchestrationStore';
import type { Clock, RuntimeLog } from '../store/StoreCore';
import * as fs from 'node:fs';
import { inside, profileRootOf, type FoundBrowser } from '../browser/agentBrowser';
import type { ChildHandle, ProcessInspector } from './ProcessSpawner';

export interface ReconcileReport {
  /** Recorded as running, found gone: closed in the record. */
  gone: number;
  /** Still alive and provably ours (pid, start time and command match): killed. */
  orphansKilled: number;
  /** Ours, signalled, but its exit was not observed. */
  unknown: number;
  /** The pid is alive but belongs to something else now: reported, not touched. */
  reused: number;
  /**
   * Alive, but not provably this Relay home's: its record is another home's, or the live process does not carry this
   * home in its environment (or it cannot be read). Never signalled: said as a stray in Relay's health.
   */
  notOurs: number;
}

/** A process left alone at start because it is not provably this home's, and why. */
export interface Stray {
  record: ProcessRecord;
  why: 'other_home' | 'unproven';
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Process ownership (brief, section 8.4). Every child process the runtime starts is recorded with
 * its pid and start time before it is used, and marked closed when its exit is observed. Closing a
 * session closes everything recorded for it. Silence never proves an exit: a process that was
 * signalled and not seen to go is `exit_unknown`.
 */
export class ProcessRegistry {
  private stopped = false;

  constructor(
    private readonly store: OrchestrationStore,
    private readonly inspector: ProcessInspector,
    private readonly clock: Clock,
    private readonly log: RuntimeLog,
    private readonly timing: { termGraceMs: number; killGraceMs: number; pollMs: number; /** How long a group is watched after its leader exits (30 minutes). */ groupWatchMs?: number } = { termGraceMs: 3000, killGraceMs: 2000, pollMs: 50, groupWatchMs: 30 * 60_000 },
    /**
     * Where agents' profile roots are (`<relay home>/agent-profiles`), which tell which agent started a browser; and who
     * is told of a browser that was still running after its agent ended, as it is ended.
     */
    private readonly profiles?: {
      home: string;
      leftRunning?(found: FoundBrowser[]): void;
      /** Relay's copies (`<relay home>/worktrees`): a browser left to launchd that runs inside one was an agent's. */
      copies?: string;
      /** The copy a chat works in, when it works in one and no other live chat does: its browsers there are its. */
      copyOf?(sessionId: string): string | undefined;
      /** Whether a folder is inside one of this project's copies (at the start, when none of its agents is running). */
      ownCopy?(folder: string): boolean;
    },
    /**
     * The Relay home this Relay is (`RELAY_HOME`, else ~/.relay), which every process it records is stamped with; and who
     * is told of a process left alone at start because it is not provably this home's. Left out (a bare registry in a
     * test): no home is checked.
     */
    private readonly own?: { home: string; strays?(found: Stray[]): void },
  ) {}

  /**
   * Why a live recorded process is not this home's to end at start, or undefined when it is: its record is another
   * home's, or the live process does not carry this home in its environment, or that cannot be read. (A record from
   * before homes were recorded is this home's only by what the live process carries.)
   */
  private notOurs(record: ProcessRecord): Stray['why'] | undefined {
    if (!this.own) {
      return undefined;
    }
    if (record.home !== null && record.home !== this.own.home) {
      return 'other_home';
    }
    return this.inspector.carriesHome?.(record.pid, this.own.home) === true ? undefined : 'unproven';
  }

  /** Whether a record is this home's to signal: one it made (a registry with no home signals any). */
  private mine(record: ProcessRecord): boolean {
    return !this.own || record.home === this.own.home;
  }

  /** Records a process by pid for a session. Use `track` for a child the runtime spawned itself. */
  record(pid: number, sessionId: string | null): ProcessRecord | undefined {
    const seen = this.inspector.inspect(pid);
    // (not inspectable: recorded all the same, with values that can never match a later look, so it is never killed as an orphan)
    const recorded = this.store.recordProcess({
      pid,
      startedAt: seen?.startedAt ?? this.clock.now(),
      commandHash: seen ? hash(seen.command) : 'unseen',
      sessionId,
      home: this.own?.home ?? null,
    });
    if (!recorded.ok) {
      this.log.warn('process.record_refused', { pid, sessionId, reason: recorded.reason });
      return undefined;
    }
    this.log.info('process.recorded', { processId: recorded.value.id, pid, sessionId });
    return recorded.value;
  }

  /**
   * Records a process that announced itself (a tool-server's hello) and closes its record as soon as it is seen to go,
   * not only when its chat closes: Antigravity starts the tool-server twice and the first quits within seconds.
   */
  announce(pid: number, sessionId: string | null): ProcessRecord | undefined {
    const record = this.record(pid, sessionId);
    if (record) {
      void this.watchUntilGone(record, {});
    }
    return record;
  }

  /**
   * Polls (at a capped, growing interval, never keeping the host alive) until the process and its group have gone, then
   * marks the record exited. Stops when the registry stops, the record is closed elsewhere (`closeSession`), or after
   * `forMs` when given.
   */
  private async watchUntilGone(record: ProcessRecord, how: { code?: number | null; signal?: string | null }, forMs?: number): Promise<void> {
    const deadline = forMs === undefined ? Infinity : Date.now() + forMs;
    let wait = Math.max(this.timing.pollMs, 50);
    while (!this.gone(record)) {
      if (this.stopped || Date.now() > deadline || this.store.getProcess(record.id)?.state === 'exited') {
        return;
      }
      // (never what keeps the window's extension host, or a test run, from ending)
      await new Promise((resolve) => setTimeout(resolve, wait).unref?.());
      wait = Math.min(wait * 2, 5000);
    }
    if (!this.stopped && this.store.getProcess(record.id)?.state !== 'exited') {
      this.markExited(record.id, how);
    }
  }

  /** Stops background exit watchers when the runtime closes its store. */
  stop(): void {
    this.stopped = true;
  }

  /** Records a child the runtime spawned, before it is used, and closes the record when it exits. */
  track(child: ChildHandle, sessionId: string | null): ProcessRecord | undefined {
    const record = this.record(child.pid, sessionId);
    if (record) {
      // Its group may hold helpers it started; the leader's exit does not prove theirs. Watched until they have gone
      // too (an npm or a test runner's helpers finish a moment later): left unwatched, the record said "running" until
      // the window was next opened, reported every few minutes as lost.
      void child.exited.then((how) => this.watchUntilGone(record, how, this.timing.groupWatchMs ?? 30 * 60_000));
    }
    return record;
  }

  /** Signals everything recorded for the session and waits to see it go. Returns what could not be seen to exit. */
  async closeSession(sessionId: string): Promise<{ closed: number; unknown: number }> {
    // (only what this home started: a record of another's, in a store copied from it, is never signalled)
    const records = this.store.listProcesses({ sessionId }).filter((record) => record.state !== 'exited' && this.mine(record));
    const results = await Promise.all(records.map((record) => this.close(record)));
    // (and every browser it started, wherever it went: one whose script ended is no longer under the agent, and is
    // known by its profile root or by running in the agent's copy)
    const copy = this.profiles?.copyOf?.(sessionId);
    await this.endBrowsers((browser) => browser.sessionId === sessionId || (!!copy && !!browser.cwd && inside(browser.cwd, copy)), sessionId, !!copy);
    return { closed: results.filter(Boolean).length, unknown: results.filter((closed) => !closed).length };
  }

  /**
   * Ends the browsers agents started that `whose` says are of the agents ended (`agentBrowser.ts`: by the profile root
   * each was given, or, given `byFolder`, by running inside one of Relay's copies with its parent gone), an installed
   * Chrome as much as any other; each only while it is still the same process. Asked once the agent itself has ended,
   * so each found was left running after it: said (`leftRunning`), so a recurrence is seen. The agent's profile root
   * goes with it. A browser the owner opened themselves has neither and is never found.
   */
  async endBrowsers(whose: (browser: FoundBrowser) => boolean, sessionId?: string, byFolder = false): Promise<number> {
    if (!this.profiles || (!this.inspector.browsersAsync && !this.inspector.browsers)) {
      return 0;
    }
    const profileDir = sessionId ? profileRootOf(this.profiles.home, sessionId) : undefined;
    if (profileDir && !byFolder && !fs.existsSync(profileDir)) {
      return 0;
    }
    const all = this.inspector.browsersAsync
      ? await this.inspector.browsersAsync(this.profiles.home, byFolder ? this.profiles.copies : undefined)
      : (this.inspector.browsers?.(this.profiles.home, byFolder ? this.profiles.copies : undefined) ?? []);
    const found = all.filter(whose);
    if (found.length) {
      this.log.warn('browser.left_running', { count: found.length, sessionIds: [...new Set(found.flatMap((browser) => (browser.sessionId ? [browser.sessionId] : [])))].join(','), byFolder: found.filter((browser) => !browser.sessionId).length });
      this.profiles.leftRunning?.(found);
      await this.endEach(found);
    }
    if (profileDir) {
      await fs.promises.rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
    }
    return found.length;
  }

  /**
   * Run on activation. A recorded process that is still alive is an orphan only if its pid and its
   * start time (to the second) both match the record, its record is this Relay home's, and the live process carries
   * this home in its environment (`RELAY_STARTED_BY`, given to everything Relay starts); only those are killed. Anything
   * else is reported, not touched: a Relay started on a copy of another home's store (2026-12-01, a throwaway one on a
   * copy of wan-editor's) ended the owner's live agents by the pids it read there. The command is not compared: a
   * runner started through the user's login shell and npx renames itself as it starts (`zsh -l -c …` → `npm exec …`),
   * and judged by its command it was taken for someone else's process and never ended, left running after every chat
   * closed.
   */
  async reconcile(ownSession?: (sessionId: string) => boolean): Promise<ReconcileReport> {
    const report = await this.reconcileRecords();
    // Browsers agents of the last run left behind (four ran for eight days at 20% CPU each, 2026-11-30): its agents
    // were all ended above, so theirs are too. Only this project's (another project's agents are its own Relay's)
    // (and one left to launchd inside this project's copies: none of its agents runs now, so it was one of theirs)
    if (ownSession) {
      const ownCopy = this.profiles?.ownCopy;
      await this.endBrowsers((browser) => (browser.sessionId ? ownSession(browser.sessionId) : !!browser.cwd && !!ownCopy?.(browser.cwd)), undefined, !!ownCopy);
    }
    return report;
  }

  private async reconcileRecords(): Promise<ReconcileReport> {
    const report: ReconcileReport = { gone: 0, orphansKilled: 0, unknown: 0, reused: 0, notOurs: 0 };
    const strays: Stray[] = [];
    let why: Stray['why'] | undefined;
    for (const record of this.store.listProcesses().filter((candidate) => candidate.state !== 'exited')) {
      const seen = this.inspector.inspect(record.pid);
      if (seen && (seen.startedAt !== record.startedAt)) {
        // The pid was given to another process, so ours has exited. That other process is not ours to touch.
        this.log.warn('process.pid_reused', { processId: record.id, pid: record.pid });
        this.markExited(record.id, {});
        report.reused++;
      } else if (this.gone(record)) {
        this.markExited(record.id, {});
        report.gone++;
      } else if ((why = this.notOurs(record))) {
        // Never signalled: another home's (its record says so), or not provably this one's (the live process does not
        // carry this home, or its environment cannot be read). Its record is left as it is, and it is said as a stray
        this.log.warn('process.not_ours', { processId: record.id, pid: record.pid, sessionId: record.sessionId, why });
        strays.push({ record, why });
        report.notOurs++;
      } else if (await this.close(record)) {
        report.orphansKilled++;
      } else {
        report.unknown++;
      }
    }
    if (report.gone + report.orphansKilled + report.unknown + report.reused + report.notOurs > 0) {
      this.log.info('process.reconciled', { ...report });
    }
    if (strays.length) {
      this.own?.strays?.(strays);
    }
    return report;
  }

  /**
   * True when the recorded process and everything in its group have gone. A pid that now belongs to
   * another process (it started at another time) also means ours has gone: a pid is not reused while
   * its old group still has members.
   */
  private gone(record: ProcessRecord): boolean {
    const seen = this.inspector.inspect(record.pid);
    if (seen) {
      return seen.startedAt !== record.startedAt;
    }
    return !this.inspector.groupAlive(record.pid);
  }

  private async close(record: ProcessRecord): Promise<boolean> {
    // What it started that left its group (Antigravity's headless browser ran for 8 days at 20% CPU each, 2026-11-30):
    // found while its parent is still there, and ended with the group
    const strays = this.inspector.straysAsync ? await this.inspector.straysAsync(record.pid) : (this.inspector.strays?.(record.pid) ?? []);
    const closed = await this.closeGroup(record);
    await this.closeStrays(strays, record);
    return closed;
  }

  /** Ends what an agent left outside its group: each only while it is still the same process (pid and start time). */
  private async closeStrays(strays: { pid: number; startedAt: number }[], record: ProcessRecord): Promise<void> {
    if (!(await this.endEach(strays))) {
      return;
    }
    if (strays.some((stray) => this.inspector.inspect(stray.pid)?.startedAt === stray.startedAt)) {
      this.log.warn('process.stray_left', { pid: record.pid, sessionId: record.sessionId });
    } else if (strays.length) {
      this.log.info('process.strays_ended', { pid: record.pid, sessionId: record.sessionId, count: strays.length });
    }
  }

  /**
   * Ends each process, one by one (not its group): a polite signal, then a hard one, each only while the pid is still
   * the same process (its start time). False when none was left to signal.
   */
  private async endEach(processes: { pid: number; startedAt: number }[]): Promise<boolean> {
    const ours = (one: { pid: number; startedAt: number }) => this.inspector.inspect(one.pid)?.startedAt === one.startedAt;
    let signalled = false;
    for (const [signal, grace] of [
      ['SIGTERM', this.timing.termGraceMs],
      ['SIGKILL', this.timing.killGraceMs],
    ] as const) {
      const left = processes.filter(ours);
      if (!left.length) {
        return signalled;
      }
      signalled = true;
      left.forEach((one) => this.inspector.killOne?.(one.pid, signal));
      const deadline = Date.now() + grace;
      while (Date.now() < deadline && processes.some(ours)) {
        await sleep(this.timing.pollMs);
      }
    }
    return signalled;
  }

  private async closeGroup(record: ProcessRecord): Promise<boolean> {
    for (const [signal, grace] of [
      ['SIGTERM', this.timing.termGraceMs],
      ['SIGKILL', this.timing.killGraceMs],
    ] as const) {
      // Checked before every signal: a pid that is no longer provably ours is never signalled
      if (this.gone(record)) {
        this.markExited(record.id, {});
        return true;
      }
      this.inspector.kill(record.pid, signal);
      const deadline = Date.now() + grace;
      while (Date.now() < deadline) {
        if (this.gone(record)) {
          this.markExited(record.id, {});
          return true;
        }
        await sleep(this.timing.pollMs);
      }
    }
    if (this.store.getProcess(record.id)?.state === 'running') {
      this.store.setProcessState(record.id, 'exit_unknown');
    }
    this.log.warn('process.exit_unknown', { processId: record.id, pid: record.pid, sessionId: record.sessionId });
    return false;
  }

  private markExited(id: string, how: { code?: number | null; signal?: string | null }): void {
    const current = this.store.getProcess(id);
    if (current && current.state !== 'exited') {
      this.store.setProcessState(id, 'exited');
      this.log.info('process.exited', { processId: id, pid: current.pid, sessionId: current.sessionId, code: how.code ?? null, signal: how.signal ?? null });
    }
  }
}
