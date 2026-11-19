import { runtimeRequests, type ChangeEvent, type RuntimeRequestName, type RuntimeResponse, type RuntimeResult } from '../shared/contracts/runtimeApi';
import { validate } from '../shared/validate';
import { JournalStore, type RecoveryCounts } from './store/JournalStore';
import { OrchestrationStore, type OrchestrationRecoveryCounts } from './store/OrchestrationStore';
import { StoreCore, silentLog, type Clock, type IdSource, type RuntimeLog } from './store/StoreCore';
import { AcpAdapter } from './acp/session/AcpAdapter';
import { dialectFor } from './acp/dialects';
import { ProcessRegistry, type ReconcileReport } from './processes/ProcessRegistry';
import { NodeProcessInspector, NodeProcessSpawner, type ProcessInspector, type ProcessSpawner } from './processes/ProcessSpawner';
import type { McpServerSpec, RunnerLaunch } from './runners/RunnerAdapter';
import { SessionManager } from './sessions/SessionManager';
import type { Session } from '../shared/contracts/journal';

/** What the runtime is given instead of reaching for it, so tests can replace each one. */
export interface RuntimeDeps {
  /** The workspace's database file (or ':memory:'). */
  storePath: string;
  clock?: Clock;
  ids?: IdSource;
  log?: RuntimeLog;
  spawner?: ProcessSpawner;
  inspector?: ProcessInspector;
  /** How to start the runner of a session's agent. Undefined when the agent has no runner configured. */
  launchFor?(session: Session): (RunnerLaunch & { nativeSubagents?: boolean }) | undefined;
  preambleFor?(session: Session): string | undefined;
  mcpServersFor?(session: Session): McpServerSpec[];
  clientInfo?: { name: string; version: string };
  /** Waiting times, shortened in tests. */
  timing?: { stopGraceMs?: number; termGraceMs?: number; killGraceMs?: number; pollMs?: number };
}

export type RecoveryReport = RecoveryCounts & OrchestrationRecoveryCounts;

type Handlers = { [K in RuntimeRequestName]: (params: never) => RuntimeResult<K> | undefined };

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
    this.sessions = new SessionManager({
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
    this.handlers = {
      'sessions.list': () => journal.listSessions(),
      'session.transcript': (params: { sessionId: string; afterOrdinal?: number }) => {
        const session = journal.getSession(params.sessionId);
        return session && { session, turns: journal.listTurns(session.id), items: journal.listItems(session.id, params.afterOrdinal) };
      },
      'runs.list': () => orchestration.listRuns(),
      'run.get': (params: { runId: string }) => {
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
      'inbox.list': (params: { to: string; unreadOnly?: boolean; afterSequence?: number }) =>
        orchestration.inbox(params.to, { unreadOnly: params.unreadOnly, afterSequence: params.afterSequence }),
    };
  }

  /** Answers one request. The parameters come from another process or a webview, so they are checked first. */
  request<K extends RuntimeRequestName>(name: K, params: unknown): RuntimeResponse<K> {
    const contract = Object.hasOwn(runtimeRequests, name) ? runtimeRequests[name] : undefined;
    if (!contract) {
      return { ok: false, error: { code: 'unknown_request', issues: [] } };
    }
    const checked = validate(contract.params, params);
    if (!checked.ok) {
      return { ok: false, error: { code: 'invalid_params', issues: checked.issues } };
    }
    const value = (this.handlers[name] as (params: unknown) => RuntimeResult<K> | undefined)(checked.value);
    return value === undefined ? { ok: false, error: { code: 'not_found', issues: [] } } : { ok: true, value };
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
