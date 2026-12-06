import type { EngineToServer, ServerToEngine } from './ipc';

/** The input and output of one `preview_*` tool exactly as the server–engine IPC carries them, so the two never drift. */
type ToolCommand<T extends string> = Extract<Extract<EngineToServer, { type: 'preview.command' }>['command'], { tool: T }>;
type ToolAnswer<T extends string> = Extract<Extract<ServerToEngine, { type: 'preview.answer' }>['answer'], { tool: T }>;
type PreviewInput<T extends string> = ToolCommand<T>['input'];
type PreviewOutput<T extends string> = ToolAnswer<T>['output'];

/** The preview's state, URL and services: the same answer as `preview.status`. */
type PreviewStatus = PreviewOutput<'status'>;

/**
 * How a running product is previewed, behind one narrow interface: the preview manager drives any kind of product
 * (a web app, a server, a container) through these, and a new kind adds an adapter, not a branch. One adapter serves
 * every project of its kind, so each call names the project it is for.
 */
export interface PreviewAdapter {
  /** Starts the project's product with its saved run recipe. */
  start(projectId: string, recipe: string): Promise<PreviewStatus>;
  stop(projectId: string): Promise<PreviewStatus>;
  status(projectId: string): Promise<PreviewStatus>;
  logs(projectId: string, query: PreviewInput<'logs'>): Promise<PreviewOutput<'logs'>>;
  /** Reloads the product without restarting it. */
  refresh(projectId: string): Promise<PreviewStatus>;
  /** The page at `path` (relative to the preview's URL; omitted, its root) as text an agent can read. */
  snapshot(projectId: string, request: PreviewInput<'snapshot'>): Promise<PreviewOutput<'snapshot'>>;
  /** Runs a command inside one of the preview's services. */
  exec(projectId: string, request: PreviewInput<'exec'>): Promise<PreviewOutput<'exec'>>;
}
