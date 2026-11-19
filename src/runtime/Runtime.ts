import { runtimeRequests, type ChangeEvent, type RuntimeRequestName, type RuntimeResponse, type RuntimeResult } from '../shared/contracts/runtimeApi';
import { validate } from '../shared/validate';
import { JournalStore, type RecoveryCounts } from './store/JournalStore';
import { OrchestrationStore, type OrchestrationRecoveryCounts } from './store/OrchestrationStore';
import { StoreCore, type Clock, type IdSource, type RuntimeLog } from './store/StoreCore';

/** What the runtime is given instead of reaching for it, so tests can replace each one. */
export interface RuntimeDeps {
  /** The workspace's database file (or ':memory:'). */
  storePath: string;
  clock?: Clock;
  ids?: IdSource;
  log?: RuntimeLog;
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

  get schemaVersion(): number {
    return this.core.schemaVersion;
  }

  close(): void {
    this.core.close();
  }
}
