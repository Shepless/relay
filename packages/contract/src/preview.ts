import type { EngineToServer, ServerToEngine } from './ipc';
import type { PreviewAdapterKind, PreviewCapabilities, PreviewConfig, PreviewSurface } from './preview-config';
import type { RpcOutput } from './rpc/catalog';

/** The input and output of one `preview_*` tool exactly as the server–engine IPC carries them, so the two never drift. */
type ToolCommand<T extends string> = Extract<Extract<EngineToServer, { type: 'preview.command' }>['command'], { tool: T }>;
type ToolAnswer<T extends string> = Extract<Extract<ServerToEngine, { type: 'preview.answer' }>['answer'], { tool: T }>;
type PreviewInput<T extends string> = ToolCommand<T>['input'];
type PreviewOutput<T extends string> = ToolAnswer<T>['output'];

type PreviewStatus = RpcOutput<'preview.status'>;
/** A branch checked out in one of the project's worktree folders. */
export type PreviewTarget = PreviewStatus['targets'][number];
/**
 * What an adapter knows of its preview: its state, services and how it ran. The manager adds the pin, adapter and target,
 * and the URL of a page it proxies (an adapter with no proxy reports the address it shows, if any).
 */
type AdapterStatus = Pick<PreviewStatus, 'state' | 'services'> & Partial<Pick<PreviewStatus, 'url' | 'startedAt' | 'lastExitCode' | 'lastError' | 'steps'>>;

/** What a preview starts: the saved `config`, in `folder`, the checkout of `target` (null: the project's own checkout). */
export interface PreviewStart {
  readonly config: PreviewConfig;
  readonly folder: string;
  readonly target: PreviewTarget | null;
  /** Arguments to run a console preview's command with, this once. */
  readonly args?: readonly string[];
  /** Build afresh rather than reuse what was built before. */
  readonly rebuild?: boolean;
}

/**
 * How a running product is previewed, behind one narrow interface: the preview manager drives any kind of product
 * (a web app, a server, a container) through these, and a new kind adds an adapter, not a branch. One adapter serves
 * every project of its kind, so each call names the project it is for.
 */
export interface PreviewAdapter {
  /** The kind it is registered under. */
  readonly kind: PreviewAdapterKind;
  /** How its product is shown. */
  readonly surface: PreviewSurface;
  /** What it can do: a call it cannot serve is not offered, or refused. */
  readonly capabilities: PreviewCapabilities;
  start(projectId: string, request: PreviewStart): Promise<AdapterStatus>;
  stop(projectId: string): Promise<AdapterStatus>;
  status(projectId: string): Promise<AdapterStatus>;
  logs(projectId: string, query: PreviewInput<'logs'>): Promise<PreviewOutput<'logs'>>;
  /** Reloads the product without restarting it. */
  refresh(projectId: string): Promise<AdapterStatus>;
  /** Restarts one service of a multi-service preview. */
  restartService?(projectId: string, service: string): Promise<AdapterStatus>;
  /** Writes `data` to the product's standard input (`capabilities.stdin`). */
  writeStdin?(projectId: string, data: string): Promise<void>;
  /** Empties the logs shown. */
  clearLogs?(projectId: string): Promise<void>;
  /** The page at `path` (relative to the preview's URL; omitted, its root) as text an agent can read. */
  snapshot(projectId: string, request: PreviewInput<'snapshot'>): Promise<PreviewOutput<'snapshot'>>;
  /** Runs a command inside one of the preview's services. */
  exec(projectId: string, request: PreviewInput<'exec'>): Promise<PreviewOutput<'exec'>>;
}
