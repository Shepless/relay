// The server's `PreviewManager`: the one owner of `global.db` `previews` and the one caller of the preview adapter
// (and so of the sidecar). It runs any number of projects' previews at once, each on its own origin, stops the idle
// ones unless pinned, and answers the engines' forwarded `preview_*` tool calls.
import type { EngineToServer, PreviewAdapter, RpcInput, RpcOutput, ServerToEngine } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { json, type RouteContext } from '../http/router';
import { PreviewError } from './errors';
import { forward } from './proxy';

type Status = RpcOutput<'preview.status'>;
type Command = Extract<EngineToServer, { type: 'preview.command' }>;
type Reply = Extract<ServerToEngine, { type: 'preview.answer' | 'preview.error' }>;
type Answer = Extract<Reply, { type: 'preview.answer' }>['answer'];

/** An adapter the proxy can reach: where the project's running preview answers, or null when it is not running. */
interface ServedAdapter extends PreviewAdapter {
  upstream(projectId: string): Promise<string | null>;
}

interface PreviewManagerOptions {
  readonly store: GlobalStore;
  readonly adapter: ServedAdapter;
  /** The host's domain: previews are served on `<project>.preview.<domain>`. Null serves them only at `/preview/<project>/`. */
  readonly domain: string | null;
  /** How long a preview may go unvisited before it is stopped, unless pinned. */
  readonly idleMs: number;
  readonly now: () => number;
}

/** A preview's activity is written at most this often (or twice per idle window), so a busy page does not write `global.db` per request. */
const TOUCH_EVERY_MS = 60_000;
/** A project ID usable as one DNS label; any other is served only at its path. */
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PATH_PREFIX = '/preview/';

export class PreviewManager {
  private readonly hostSuffix: string | null;
  /** Each preview's latest visit, kept in memory between the throttled writes of `last_active_at`. */
  private readonly visited = new Map<string, number>();
  private readonly touchEveryMs: number;
  /** The idle sweep under way, so sweeps never overlap. */
  private sweeping: Promise<string[]> | null = null;

  constructor(private readonly options: PreviewManagerOptions) {
    this.hostSuffix = options.domain === null ? null : `.preview.${options.domain.toLowerCase()}`;
    this.touchEveryMs = Math.min(TOUCH_EVERY_MS, options.idleMs / 2);
  }

  /** The preview's state from its adapter, with its public URL and pin; a state the sidecar changed is recorded. */
  async status(projectId: string): Promise<Status> {
    const row = this.row(projectId);
    const status = await this.options.adapter.status(projectId);
    if ((row?.state ?? 'stopped') !== status.state) this.save(projectId, { state: status.state });
    const running = isActive(status.state);
    return { ...status, url: running ? this.urlOf(projectId) : null, pinned: row?.pinned ?? false };
  }

  async control(projectId: string, input: RpcInput<'preview.control'>): Promise<void> {
    this.row(projectId);
    if (input.action === 'start') await this.start(projectId);
    else if (input.action === 'stop') await this.stop(projectId);
    else if (input.action === 'restart') {
      await this.stop(projectId);
      await this.start(projectId);
    } else if (input.action === 'refresh') this.record(projectId, await this.options.adapter.refresh(projectId));
    else throw new PreviewError('invalid', 'A Web/Compose preview restarts as a whole, not one service at a time');
  }

  /** Saves the run recipe the preview starts with. */
  saveRecipe(projectId: string, recipe: string): void {
    this.row(projectId);
    this.save(projectId, { recipe });
  }

  /** "Keep running": a pinned preview is never stopped for being idle. */
  pin(projectId: string, pinned: boolean): void {
    this.row(projectId);
    this.save(projectId, { pinned });
  }

  /** Stops every unpinned preview nobody has visited for the idle window; resolves with the projects it stopped. */
  stopIdle(): Promise<string[]> {
    this.sweeping ??= this.sweep().finally(() => (this.sweeping = null));
    return this.sweeping;
  }

  private async sweep(): Promise<string[]> {
    const idle = this.options.store.previews.idle(this.options.now() - this.options.idleMs);
    const stopped: string[] = [];
    for (const projectId of idle) {
      // an earlier stop took time: this one may have been pinned or visited since the query
      if (!this.isIdle(projectId)) continue;
      try {
        await this.stop(projectId);
        stopped.push(projectId);
      } catch (error) {
        console.error(`relay-server: the idle preview of ${projectId} could not be stopped:`, error);
      }
    }
    return stopped;
  }

  /** Whether the preview is running, unpinned and unvisited for the idle window, counting visits not yet written. */
  private isIdle(projectId: string): boolean {
    const row = this.options.store.previews.get(projectId);
    if (!row || row.pinned || !isActive(row.state)) return false;
    const lastActive = Math.max(row.lastActiveAt ?? -Infinity, this.visited.get(projectId) ?? -Infinity);
    return lastActive < this.options.now() - this.options.idleMs;
  }

  /** Answers an engine's forwarded `preview_*` call: always for the engine's own project, never another. */
  async answer(projectId: string, { callId, command }: Command): Promise<Reply> {
    try {
      return { type: 'preview.answer', callId, answer: await this.run(projectId, command) };
    } catch (error) {
      const code = error instanceof PreviewError ? error.code : 'failed';
      return { type: 'preview.error', callId, error: { code, message: error instanceof Error ? error.message : String(error) } };
    }
  }

  /** The server's request handler with previews in front: a `<project>.preview.<domain>` host is proxied, any other goes to `next`. */
  serve(next: (req: IncomingMessage, res: ServerResponse) => Promise<void>) {
    return (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const projectId = this.projectOfHost(req.headers.host);
      return projectId === null ? next(req, res) : this.proxy(projectId, req, res, req.url ?? '/');
    };
  }

  /** The `/preview/:id/*` route: the path fallback for a host without a preview domain. */
  readonly pathRoute = (ctx: RouteContext): Promise<void> => {
    const url = ctx.req.url ?? '/';
    const rest = url.indexOf('/', PATH_PREFIX.length);
    return this.proxy(ctx.id, ctx.req, ctx.res, rest === -1 ? '/' : url.slice(rest));
  };

  private async run(projectId: string, command: Command['command']): Promise<Answer> {
    const { adapter } = this.options;
    switch (command.tool) {
      case 'status':
        return { tool: 'status', output: await this.status(projectId) };
      case 'logs':
        return { tool: 'logs', output: await adapter.logs(projectId, command.input) };
      case 'snapshot': {
        const page = await adapter.snapshot(projectId, command.input);
        return { tool: 'snapshot', output: { ...page, url: this.urlOf(projectId).replace(/\/$/, '') + page.url } };
      }
      case 'exec':
        return { tool: 'exec', output: await adapter.exec(projectId, command.input) };
      case 'control':
        await this.control(projectId, command.input);
        return { tool: 'control', output: { ok: true } };
    }
  }

  private async start(projectId: string): Promise<void> {
    const recipe = this.row(projectId)?.recipe;
    if (!recipe) throw new PreviewError('invalid', 'No run recipe is saved for this project');
    this.save(projectId, { state: 'starting', lastActiveAt: this.options.now() });
    try {
      this.record(projectId, await this.options.adapter.start(projectId, recipe));
    } catch (error) {
      this.save(projectId, { state: 'failed' });
      throw error;
    }
  }

  private async stop(projectId: string): Promise<void> {
    this.record(projectId, await this.options.adapter.stop(projectId));
    this.visited.delete(projectId);
  }

  /** Proxies to a started preview; one with no row (no such project) or not started is refused without asking the sidecar. */
  private async proxy(projectId: string, req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const row = this.options.store.previews.get(projectId);
    if (!row || !isActive(row.state)) return json(res, 503, { error: 'This preview is not running' });
    let upstream: string | null;
    try {
      upstream = await this.options.adapter.upstream(projectId);
      if (upstream !== null) this.touch(projectId, row.lastActiveAt);
    } catch (error) {
      return json(res, 502, { error: `The preview could not be reached: ${error instanceof Error ? error.message : String(error)}` });
    }
    if (upstream === null) return json(res, 503, { error: 'This preview is not running' });
    await forward(req, res, upstream, path);
  }

  /** Marks the preview visited: always in memory, in `global.db` once its last write is `touchEveryMs` old. */
  private touch(projectId: string, written: number | null): void {
    const now = this.options.now();
    this.visited.set(projectId, now);
    if (now - (written ?? -Infinity) >= this.touchEveryMs) this.save(projectId, { lastActiveAt: now });
  }

  private projectOfHost(host: string | undefined): string | null {
    if (this.hostSuffix === null || host === undefined) return null;
    const name = host.toLowerCase().replace(/:\d+$/, '');
    if (!name.endsWith(this.hostSuffix)) return null;
    const label = name.slice(0, -this.hostSuffix.length);
    return DNS_LABEL.test(label) ? label : null;
  }

  /** The preview's own origin when its project ID is a DNS label and a domain is set, else its path on this server. */
  private urlOf(projectId: string): string {
    if (this.hostSuffix !== null && DNS_LABEL.test(projectId)) return `https://${projectId}${this.hostSuffix}/`;
    return `${PATH_PREFIX}${encodeURIComponent(projectId)}/`;
  }

  private record(projectId: string, status: Status): void {
    this.save(projectId, { state: status.state });
  }

  /** The project's preview row; a project that does not exist is refused. */
  private row(projectId: string) {
    if (!this.options.store.projects.get(projectId)) throw new PreviewError('notFound', `No project ${projectId}`);
    return this.options.store.previews.get(projectId);
  }

  private save(projectId: string, change: { state?: Status['state']; pinned?: boolean; recipe?: string; lastActiveAt?: number }): void {
    const fresh = { state: 'stopped', pinned: false, recipe: null, lastActiveAt: null } as const;
    const next = { ...fresh, ...this.options.store.previews.get(projectId), ...change };
    const running = isActive(next.state);
    // a started preview always has an activity time, or idle auto-stop could never match it
    const lastActiveAt = next.lastActiveAt ?? (running ? this.options.now() : null);
    this.options.store.previews.save({ ...next, projectId, lastActiveAt, url: running ? this.urlOf(projectId) : null });
  }
}

const isActive = (state: Status['state']): boolean => state === 'starting' || state === 'running';
