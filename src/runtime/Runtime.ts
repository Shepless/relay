import { runtimeRequests, type AgentInfo, type ChangeEvent, type RuntimeParams, type RuntimeRequestName, type RuntimeResponse, type RuntimeResult } from '../shared/contracts/runtimeApi';
import { relativeInside } from '../shared/contracts/changes';
import { validate } from '../shared/validate';
import { JournalStore, type RecoveryCounts } from './store/JournalStore';
import { OrchestrationStore, type OrchestrationRecoveryCounts } from './store/OrchestrationStore';
import { StoreCore, refuse, silentLog, type Clock, type IdSource, type Outcome, type RuntimeLog } from './store/StoreCore';
import { AcpAdapter } from './acp/session/AcpAdapter';
import { dialectFor } from './acp/dialects';
import { ProcessRegistry, type ReconcileReport } from './processes/ProcessRegistry';
import { NodeProcessInspector, NodeProcessSpawner, type ProcessInspector, type ProcessSpawner } from './processes/ProcessSpawner';
import type { McpServerSpec, RunnerLaunch } from './runners/RunnerAdapter';
import { SessionManager } from './sessions/SessionManager';
import { Changes } from './changes/Changes';
import { NodeGitRunner, type GitRunner } from './git/Git';
import type { Session } from '../shared/contracts/journal';

/** What the runtime is given instead of reaching for it, so tests can replace each one. */
export interface RuntimeDeps {
  /** The workspace's database file (or ':memory:'). */
  storePath: string;
  clock?: Clock;
  ids?: IdSource;
  log?: RuntimeLog;
  git?: GitRunner;
  spawner?: ProcessSpawner;
  inspector?: ProcessInspector;
  /** How to start the runner of a session's agent. Undefined when the agent has no runner configured. */
  launchFor?(session: Session): (RunnerLaunch & { nativeSubagents?: boolean }) | undefined;
  /** The agents a chat can be started with. */
  agents?(): AgentInfo[];
  preambleFor?(session: Session): string | undefined;
  mcpServersFor?(session: Session): McpServerSpec[];
  clientInfo?: { name: string; version: string };
  /** Waiting times, shortened in tests. */
  timing?: { stopGraceMs?: number; termGraceMs?: number; killGraceMs?: number; pollMs?: number };
}

export type RecoveryReport = RecoveryCounts & OrchestrationRecoveryCounts;

type Answer<T> = T | undefined | Outcome<T> | Outcome<unknown>;
type Handlers = { [K in RuntimeRequestName]: (params: RuntimeParams<K>) => Answer<RuntimeResult<K>> | Promise<Answer<RuntimeResult<K>>> };

const isOutcome = (value: unknown): value is Outcome<unknown> => typeof value === 'object' && value !== null && typeof (value as { ok?: unknown }).ok === 'boolean';

/**
 * The headless core (brief, section 6). It owns the store, and answers its clients (the VS Code
 * host and the MCP server) through `request` and `onChange`. No `vscode` here.
 */
export class Runtime {
  readonly journal: JournalStore;
  readonly orchestration: OrchestrationStore;
  /** What opening the store found in flight from before a restart, and marked as such. */
  readonly recovery: RecoveryReport;
  readonly processes: ProcessRegistry;
  readonly sessions: SessionManager;
  readonly changes: Changes;
  private readonly core: StoreCore;
  private readonly handlers: Handlers;

  constructor(deps: RuntimeDeps) {
    this.core = new StoreCore({ path: deps.storePath, clock: deps.clock, ids: deps.ids, log: deps.log });
    this.journal = new JournalStore(this.core);
    this.orchestration = new OrchestrationStore(this.core);
    this.recovery = this.core.transaction(() => ({ ...this.journal.recover(), ...this.orchestration.recover() }));
    if (Object.values(this.recovery).some((count) => count > 0)) {
      this.core.log.info('runtime.recovered', { ...this.recovery });
    }

    const log = deps.log ?? silentLog;
    const clock = this.core.clock;
    const spawner = deps.spawner ?? new NodeProcessSpawner();
    this.processes = new ProcessRegistry(this.orchestration, deps.inspector ?? new NodeProcessInspector(), clock, log, {
      termGraceMs: deps.timing?.termGraceMs ?? 3000,
      killGraceMs: deps.timing?.killGraceMs ?? 2000,
      pollMs: deps.timing?.pollMs ?? 50,
    });
    this.changes = new Changes(deps.git ?? new NodeGitRunner(), log);
    this.sessions = new SessionManager({
      changes: this.changes,
      journal: this.journal,
      registry: this.processes,
      clock,
      log,
      stopGraceMs: deps.timing?.stopGraceMs,
      preambleFor: deps.preambleFor,
      mcpServersFor: deps.mcpServersFor,
      adapterFor: (session, sink) => {
        const launch = deps.launchFor?.(session);
        if (!launch) {
          throw new Error(`No runner is configured for ${session.agentName}.`);
        }
        return new AcpAdapter({
          sessionId: session.id,
          launch,
          nativeSubagents: launch.nativeSubagents,
          dialect: dialectFor(session.runnerKind),
          spawner,
          registry: this.processes,
          sink,
          log,
          clientInfo: deps.clientInfo ?? { name: 'relay', version: '0.0.0' },
        });
      },
    });

    const journal = this.journal;
    const orchestration = this.orchestration;
    const sessions = this.sessions;
    const changes = this.changes;
    /** The session's pending files, or a refusal when the session is unknown. */
    const pending = async (id: string) => {
      const session = journal.getSession(id);
      if (!session) {
        return undefined;
      }
      if (!session.cwd || !session.baseTree) {
        return { session, tracked: false, files: [] };
      }
      const now = await changes.snapshot(session.cwd, { sessionId: id });
      return { session, tracked: true, files: now ? await changes.diff(session.cwd, session.baseTree, now) : [], now };
    };
    this.handlers = {
      'agents.list': () => deps.agents?.() ?? [],
      'sessions.list': () => journal.listSessions(),
      'session.transcript': (params) => {
        const session = journal.getSession(params.sessionId);
        return session && { session, turns: journal.listTurns(session.id), items: journal.listItems(session.id, params.afterOrdinal), draft: journal.getDraft(session.id) };
      },
      'session.open': (params) => {
        const agent = deps.agents?.().find((candidate) => candidate.name === params.agentName);
        return sessions.open({ agentName: params.agentName, runnerKind: agent?.runnerKind ?? 'generic', cwd: params.cwd });
      },
      'session.send': (params) => sessions.send(params.sessionId, { source: 'user', text: params.text, images: params.images }),
      'session.stop': async (params) => {
        const stopped = await sessions.stop(params.sessionId);
        return stopped.ok ? { stopped: stopped.value !== undefined } : stopped;
      },
      'session.continue': (params) => {
        const waiting = sessions.continueQueue(params.sessionId);
        return waiting.ok ? { waiting: waiting.value } : waiting;
      },
      'session.answer': (params) => sessions.answer(params.sessionId, params.questionId, params.answer),
      'session.setOption': async (params) => {
        const set = await sessions.setOption(params.sessionId, params.optionId, params.value);
        return set.ok ? journal.getSession(params.sessionId) : set;
      },
      'session.close': (params) => sessions.close(params.sessionId),
      'session.resume': (params) => sessions.resume(params.sessionId),
      'session.setDraft': (params) => {
        if (!journal.getSession(params.sessionId)) {
          return undefined;
        }
        journal.setDraft(params.sessionId, params.text);
        return {};
      },
      'session.changes': async (params) => {
        const found = await pending(params.sessionId);
        return found && { tracked: found.tracked, files: found.files };
      },
      'session.keep': async (params) => {
        const found = await pending(params.sessionId);
        if (!found) {
          return undefined;
        }
        const { session } = found;
        if (!session.cwd || !session.baseTree || !found.now) {
          return refuse('conflict', 'this session\'s folder is not tracked by git');
        }
        const base = params.path === undefined ? found.now : await changes.keepFile(session.cwd, session.baseTree, params.path);
        if (!base) {
          return refuse('conflict', 'that file is not inside the session\'s folder');
        }
        journal.setBaseTree(session.id, base);
        await changes.pin(session.cwd, `sessions/${session.id}`, base);
        return { files: await changes.diff(session.cwd, base, found.now) };
      },
      'session.undo': async (params) => {
        const found = await pending(params.sessionId);
        if (!found) {
          return undefined;
        }
        const { session } = found;
        if (!session.cwd || !session.baseTree) {
          return refuse('conflict', 'this session\'s folder is not tracked by git');
        }
        // Only a file that is pending can be undone: never a path outside the folder, never an unchanged file
        const inside = relativeInside(session.cwd, params.path);
        if (!inside || !found.files.some((file) => file.path === inside)) {
          return refuse('conflict', 'that file has no pending change in this session');
        }
        await changes.restoreFile(session.cwd, session.baseTree, inside);
        return { files: (await pending(session.id))?.files ?? [] };
      },
      'session.fileAtBase': async (params) => {
        const session = journal.getSession(params.sessionId);
        if (!session) {
          return undefined;
        }
        const text = session.cwd && session.baseTree ? await changes.fileAt(session.cwd, session.baseTree, params.path) : undefined;
        return { text: text ?? null };
      },
      'runs.list': () => orchestration.listRuns(),
      'run.get': (params) => {
        const run = orchestration.getRun(params.runId);
        return (
          run && {
            run,
            tasks: orchestration.listTasks(run.id),
            dispatches: orchestration.listRunDispatches(run.id),
            gates: orchestration.listRunGates(run.id),
            checks: orchestration.listChecks(run.id),
            reviews: orchestration.listReviews(run.id),
          }
        );
      },
      'inbox.list': (params) => orchestration.inbox(params.to, { unreadOnly: params.unreadOnly, afterSequence: params.afterSequence }),
    };
  }

  /**
   * Answers one request. The parameters come from another process or a webview, so they are checked
   * first. Never rejects: a failure is an answer too.
   */
  async request<K extends RuntimeRequestName>(name: K, params: unknown): Promise<RuntimeResponse<K>> {
    const contract = Object.hasOwn(runtimeRequests, name) ? runtimeRequests[name] : undefined;
    if (!contract) {
      return { ok: false, error: { code: 'unknown_request', issues: [] } };
    }
    const checked = validate(contract.params, params);
    if (!checked.ok) {
      return { ok: false, error: { code: 'invalid_params', issues: checked.issues } };
    }
    try {
      const answer = await (this.handlers[name] as (params: unknown) => unknown)(checked.value);
      if (answer === undefined) {
        return { ok: false, error: { code: 'not_found', issues: [] } };
      }
      if (isOutcome(answer)) {
        return answer.ok ? { ok: true, value: answer.value as RuntimeResult<K> } : { ok: false, error: { code: answer.reason === 'not_found' ? 'not_found' : 'refused', issues: [answer.detail] } };
      }
      return { ok: true, value: answer as RuntimeResult<K> };
    } catch {
      this.core.log.warn('runtime.request_failed', { request: name });
      return { ok: false, error: { code: 'failed', issues: [] } };
    }
  }

  /** Committed changes, in order. Returns the function that stops listening. */
  onChange(listener: (event: ChangeEvent) => void): () => void {
    return this.core.onChange(listener);
  }

  /**
   * Run once after construction: closes what an earlier host left running and can prove is ours
   * (brief, section 8.4). Sessions are not resumed here; that is the user's call.
   */
  start(): Promise<ReconcileReport> {
    return this.processes.reconcile();
  }

  /** Closes every live session and its processes, then the store. */
  async shutdown(): Promise<void> {
    await this.sessions.closeAll();
    this.close();
  }

  get schemaVersion(): number {
    return this.core.schemaVersion;
  }

  close(): void {
    this.core.close();
  }
}
