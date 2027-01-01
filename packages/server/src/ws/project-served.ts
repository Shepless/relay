import { previewSlotKey, describeProblem, problem, ProblemError, type ProblemParams, type ProblemPayload, type ProblemReason } from '@relay-v3/contract';
import type { EngineToServer, RpcInput, RpcName, RpcOutput, ServerToEngine, StreamDelta, ViewPatch } from '@relay-v3/contract';
import type { GlobalStore, SqlConnection } from '@relay-v3/storage';

type RpcError = Extract<EngineToServer, { type: 'rpc.error' }>['error'];
type ViewRef = Extract<ServerToEngine, { type: 'view.sub' }>['view'];
type StreamRef = Extract<ServerToEngine, { type: 'stream.sub' }>['stream'];
type ViewValue = ViewPatch['view'];
type StreamValue = StreamDelta['stream'];
type ProjectViewRef = Extract<ViewRef, { projectId: string }>;
type ProjectViewName = ProjectViewRef['name'];
type StreamName = StreamRef['name'];
type Chunk<N extends StreamName> = Extract<StreamValue, { name: N }>['chunk'];

/** A refusal a served procedure, view or stream throws to be answered with its own error code; any other throw is `failed`. */
export class CodedError extends Error {
  constructor(
    readonly code: 'invalid' | 'notFound' | 'conflict' | 'failed',
    message: string,
    /** The reason the page words itself, raw text in its `detail` only; `message` stays for older pages. */
    readonly problem?: ProblemPayload,
  ) {
    super(message);
  }
}

/**
 * The message and payload of a refusal with a known reason, as `new CodedError(code, ...problemArgs(...))` takes them.
 * The message ends with the next step: Lead and a stored last error read only that string.
 */
export function problemArgs(reason: ProblemReason, params?: ProblemParams, detail?: string): [message: string, payload: ProblemPayload] {
  const { message, payload } = problem(reason, params, detail);
  const { nextStep } = describeProblem(reason, params);
  return [nextStep === undefined ? message : `${message} ${nextStep}`, payload];
}

/** A thrown error as a reply carries it: its code, its sentence and, when known, the reason with the raw text in `detail`. */
export function replyErrorOf(error: unknown): RpcError {
  if (error instanceof CodedError) return { code: error.code, message: error.message, ...error.problem };
  if (error instanceof ProblemError) return { code: 'failed', message: error.message, ...error.payload };
  return { code: 'failed', message: error instanceof Error ? error.message : String(error) };
}

/**
 * What the server serves itself for one project, without waking (or even needing) its engine: procedures, views and
 * streams of something the server owns. Preview views include the workspace in their key. A new server-owned capability adds
 * entries here, not a branch in the multiplexer.
 */
export interface ProjectServices {
  readonly rpcs: { readonly [N in RpcName]?: (projectId: string, input: RpcInput<N>) => Promise<RpcOutput<N>> };
  /** Reads the view's whole value for one project. */
  readonly views: { readonly [N in ProjectViewName]?: (projectId: string) => Promise<Extract<ViewValue, { name: N }>> };
  /** Starts following a stream: `emit` sends what is new, `fail` ends it; returns what stops it. */
  readonly streams: {
    readonly [N in StreamName]?: (ref: Extract<StreamRef, { name: N }>, emit: (chunk: Chunk<N>) => void, fail: (error: unknown) => void) => () => void;
  };
}

type PullSummary = Extract<ViewValue, { name: 'pullSummary' }>;

/** The linked window alone cannot distinguish an empty watch from a disabled one. */
export function pullSummaryView(conn: SqlConnection, store: Pick<GlobalStore, 'githubPulls'>) {
  return async (projectId: string): Promise<PullSummary> => {
    const project = conn.prepare(`SELECT w.repo FROM projects p LEFT JOIN github_project_repos w ON w.project_id = p.id
      WHERE p.id = ?`).get(projectId);
    if (!project) throw new CodedError('notFound', `No project ${projectId}`);
    const repo = project.repo as string | null;
    if (repo === null) return { name: 'pullSummary', value: { repo, partial: false, pulls: [] } };
    const page = store.githubPulls.linkedSummary(projectId);
    // Storage validates the four states before returning them, but TypeScript widens the literals to string.
    return { name: 'pullSummary', value: { repo, ...page } as PullSummary['value'] };
  };
}

/** Observations are keyed by project#number, link and repository changes by project alone. */
export function pullSummaryProject(table: string, entityId: string | number): string | undefined {
  if (table === 'github_project_repos') return String(entityId);
  if (table === 'github_pulls') return String(entityId).replace(/#\d+$/, '');
  return undefined;
}

/** One subscriber: what it is sent, and how it is ended when what it follows fails. */
interface Follower<T> {
  send(seqOrRev: number, value: T): void;
  fail(error: unknown): void;
}

/** One followed project view: its followers, the last value sent and its revision, and whether a re-read is under way. */
interface Served {
  readonly projectId: string;
  readonly followers: Set<Follower<ViewValue>>;
  rev: number;
  json: string | null;
  value: ViewValue | null;
  reading: boolean;
  again: boolean;
}

/**
 * The server-served project scope behind the multiplexer. Each followed (view, project) is read once per change however
 * many sockets follow it, one read at a time, and re-sent only when its value changed; one nobody follows is forgotten.
 */
export class ProjectScope {
  private readonly served = new Map<string, Served>();

  constructor(private readonly services: ProjectServices) {}

  /** The procedure the server answers itself for a project, if it is one. */
  rpc(name: RpcName): ((projectId: string, input: unknown) => Promise<unknown>) | undefined {
    return this.services.rpcs[name] as ((projectId: string, input: unknown) => Promise<unknown>) | undefined;
  }

  servesView(ref: ProjectViewRef): boolean {
    return this.services.views[ref.name] !== undefined;
  }

  servesStream(ref: StreamRef): boolean {
    return this.services.streams[ref.name] !== undefined;
  }

  /** Follows a served view: the current value is sent at once when known, else once read; returns what unfollows. */
  followView(ref: ProjectViewRef, follower: Follower<ViewValue>): () => void {
    const scope = ref.name === 'preview' ? previewSlotKey(ref.projectId, ref.sessionId) : ref.projectId;
    const key = keyOf(ref.name, scope);
    let entry = this.served.get(key);
    if (!entry) this.served.set(key, (entry = { projectId: ref.projectId, followers: new Set(), rev: 0, json: null, value: null, reading: false, again: false }));
    entry.followers.add(follower);
    if (entry.value !== null) follower.send(entry.rev, entry.value);
    else if (!entry.reading) void this.read(key, ref.name, scope, entry);
    const followed = entry;
    return () => {
      followed.followers.delete(follower);
      if (followed.followers.size === 0 && this.served.get(key) === followed) this.served.delete(key);
    };
  }

  /** Follows a served stream; each delta is numbered from 1. Returns what stops it. */
  followStream(ref: StreamRef, follower: Follower<StreamValue>): () => void {
    const start = this.services.streams[ref.name] as (ref: StreamRef, emit: (chunk: unknown) => void, fail: (error: unknown) => void) => () => void;
    let seq = 0;
    return start(
      ref,
      (chunk) => follower.send(++seq, { name: ref.name, chunk } as StreamValue),
      (error) => follower.fail(error),
    );
  }

  /** What a served view shows of a project changed: it is re-read if followed, after any read under way. */
  changed(name: ProjectViewName, projectId: string): void {
    const key = keyOf(name, projectId);
    const entry = this.served.get(key);
    if (!entry) return;
    if (entry.reading) entry.again = true;
    else void this.read(key, name, projectId, entry);
  }

  /** The database event updates the main view. The same recipe also backs every followed workspace. */
  previewConfigChanged(projectId: string): void {
    const prefix = keyOf('preview', '');
    for (const [key, entry] of this.served) {
      if (entry.projectId !== projectId || !key.startsWith(prefix)) continue;
      const slot = key.slice(prefix.length);
      if (slot !== projectId) this.changed('preview', slot);
    }
  }

  /** What a served view shows changed for every project: each followed project's copy is re-read. */
  changedAll(name: ProjectViewName): void {
    const prefix = `${name}\n`;
    for (const key of this.served.keys()) if (key.startsWith(prefix)) this.changed(name, key.slice(prefix.length));
  }

  private async read(key: string, name: ProjectViewName, projectId: string, entry: Served): Promise<void> {
    const reader = this.services.views[name] as (projectId: string) => Promise<ViewValue>;
    entry.reading = true;
    entry.again = false;
    let value: ViewValue;
    try {
      value = await reader(projectId);
    } catch (error) {
      // nothing true can be shown: its followers are ended (and may subscribe again) rather than left on a stale value
      if (this.served.get(key) === entry) this.served.delete(key);
      for (const follower of entry.followers) follower.fail(error);
      return;
    } finally {
      entry.reading = false;
    }
    if (this.served.get(key) !== entry) return;
    const json = JSON.stringify(value);
    if (json !== entry.json) {
      if (entry.json !== null) entry.rev++;
      entry.json = json;
      entry.value = value;
      for (const follower of entry.followers) follower.send(entry.rev, value);
    }
    if (entry.again) await this.read(key, name, projectId, entry);
  }
}

const keyOf = (name: string, projectId: string): string => `${name}\n${projectId}`;
