// The server's `PreviewManager`: the one owner of `global.db` `previews` and the one caller of the preview adapters
// (and so of the sidecar). It runs any number of projects' previews at once, each on its own origin, with the adapter
// and branch/worktree each was started with, stops the idle ones unless pinned, and answers the engines' forwarded
// `preview_*` tool calls.
import type { EngineToServer, PreviewAdapter, PreviewAdapterKind, PreviewConfig, PreviewTarget, RpcInput, RpcOutput, ServerToEngine } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { json, type RouteContext } from '../http/router';
import { PreviewError } from './errors';
import { forward } from './proxy';

type Status = RpcOutput<'preview.status'>;
type Command = Extract<EngineToServer, { type: 'preview.command' }>;
type Reply = Extract<ServerToEngine, { type: 'preview.answer' | 'preview.error' }>;
type Answer = Extract<Reply, { type: 'preview.answer' }>['answer'];
type Control = RpcInput<'preview.control'>;
type StartOptions = Omit<Extract<Control, { action: 'start' }>, 'action'>;
/** How a start comes about: as asked, as a restart of what runs (stopped first), or a rebuild from scratch (also stopped first). */
type StartMode = 'start' | 'restart' | 'rebuild';

/** An adapter the proxy can reach: where the project's running preview answers, or null when it is not running. */
interface ServedAdapter extends PreviewAdapter {
  upstream(projectId: string): Promise<string | null>;
}

/** What a project's preview was last started with: the adapter that runs it and its branch/worktree (null: its own checkout). */
interface Shown {
  readonly adapter: ServedAdapter;
  readonly target: PreviewTarget | null;
}

interface PreviewManagerOptions {
  readonly store: GlobalStore;
  /** One adapter per kind, picked by the kind of the project's saved config. */
  readonly adapters: readonly ServedAdapter[];
  /** The branches/worktrees of a project's folder, its own checkout first. */
  readonly targets: (folder: string) => Promise<PreviewTarget[]>;
  /** The host's domain: previews are served on `<project>.preview.<domain>`. Null serves them only at `/preview/<project>/`. */
  readonly domain: string | null;
  /** How long a preview may go unvisited before it is stopped, unless pinned. */
  readonly idleMs: number;
  readonly now: () => number;
  /** Told once each time a starting or running preview turns `failed`, with why; not again while it stays failed. */
  readonly onUnhealthy?: (projectId: string, detail: string) => void;
}

/** A preview's activity is written at most this often (or twice per idle window), so a busy page does not write `global.db` per request. */
const TOUCH_EVERY_MS = 60_000;
/** A project ID usable as one DNS label; any other is served only at its path. */
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PATH_PREFIX = '/preview/';
/** The adapter kind a config runs on; with none saved yet, a plain local `web-process`, so such a project never asks the sidecar. */
const kindOf = (config: PreviewConfig | null): PreviewAdapterKind => config?.kind ?? 'web-process';

export class PreviewManager {
  private readonly hostSuffix: string | null;
  private readonly adapters = new Map<PreviewAdapterKind, ServedAdapter>();
  /** Each started preview's adapter and target. In memory: a server restart starts previews afresh with the defaults. */
  private readonly shown = new Map<string, Shown>();
  /** Each preview's latest visit, kept in memory between the throttled writes of `last_active_at`. */
  private readonly visited = new Map<string, number>();
  private readonly touchEveryMs: number;
  /** Projects whose adapter start is under way: their preview is `starting` until the adapter answers. */
  private readonly starting = new Set<string>();
  /** How many state writes each preview has had, so a status read begun before one never records over it. */
  private readonly stateWrites = new Map<string, number>();
  /** The idle sweep under way, so sweeps never overlap. */
  private sweeping: Promise<string[]> | null = null;
  /** The health check under way, so checks never overlap. */
  private checking: Promise<void> | null = null;

  constructor(private readonly options: PreviewManagerOptions) {
    this.hostSuffix = options.domain === null ? null : `.preview.${options.domain.toLowerCase()}`;
    this.touchEveryMs = Math.min(TOUCH_EVERY_MS, options.idleMs / 2);
    for (const adapter of options.adapters) {
      if (this.adapters.has(adapter.kind)) throw new Error(`Two preview adapters are registered as ${adapter.kind}`);
      this.adapters.set(adapter.kind, adapter);
    }
  }

  /**
   * The preview's state from its adapter, with its surface and capabilities, public URL, pin, adapter and
   * branch/worktree, the targets it can be started on and the config saved for it; a state the adapter changed is recorded. While a start is
   * under way the preview is `starting` whatever the adapter says, and a read that a start, stop or refresh overtook is
   * made again rather than recorded.
   */
  async status(projectId: string): Promise<Status> {
    this.row(projectId);
    const writes = this.stateWrites.get(projectId) ?? 0;
    const adapter = this.adapterOf(projectId);
    const [status, targets] = await Promise.all([adapter.status(projectId), this.options.targets(this.folderOf(projectId))]);
    if ((this.stateWrites.get(projectId) ?? 0) !== writes) return this.status(projectId);
    const { state, pinned, config } = this.settle(projectId, status);
    return {
      ...status,
      state,
      surface: adapter.surface,
      capabilities: adapter.capabilities,
      config,
      url: isActive(state) ? this.urlOf(projectId) : null,
      pinned,
      adapter: adapter.kind,
      target: this.shown.get(projectId)?.target ?? null,
      targets,
    };
  }

  /** The preview's state now (`starting` while a start is under way, else what the adapter read), recorded when it changed. */
  private settle(projectId: string, read: Pick<Status, 'state' | 'services'>): { state: Status['state']; pinned: boolean; config: PreviewConfig | null } {
    const row = this.options.store.previews.get(projectId);
    const state = this.starting.has(projectId) ? 'starting' : read.state;
    if ((row?.state ?? 'stopped') !== state) this.save(projectId, { state }, failureOf(read.services));
    return { state, pinned: row?.pinned ?? false, config: row?.config ?? null };
  }

  async control(projectId: string, input: Control): Promise<void> {
    this.row(projectId);
    switch (input.action) {
      case 'start':
      case 'restart':
      case 'rebuild':
        return this.start(projectId, input, input.action);
      case 'stop':
        return this.stop(projectId);
      case 'refresh':
        return this.record(projectId, await this.adapterOf(projectId).refresh(projectId));
      case 'pin':
        return this.save(projectId, { pinned: input.pinned });
      case 'restartService':
        return this.restartService(projectId, input.service);
      case 'stdin':
        return this.writeStdin(projectId, input.data);
      case 'clearLogs':
        return this.adapterOf(projectId).clearLogs?.(projectId);
    }
  }

  private async restartService(projectId: string, service: string): Promise<void> {
    const adapter = this.adapterOf(projectId);
    if (adapter.restartService === undefined) throw new PreviewError('invalid', 'A preview restarts as a whole, not one service at a time');
    this.record(projectId, await adapter.restartService(projectId, service));
  }

  private writeStdin(projectId: string, data: string): Promise<void> {
    const adapter = this.adapterOf(projectId);
    if (adapter.writeStdin === undefined) throw new PreviewError('invalid', `A ${adapter.kind} preview takes no input`);
    return adapter.writeStdin(projectId, data);
  }

  /** The latest lines of the preview's logs, from the adapter it runs with. */
  logs(projectId: string, query: RpcInput<'preview.logs'>): Promise<RpcOutput<'preview.logs'>> {
    this.row(projectId);
    return this.adapterOf(projectId).logs(projectId, query);
  }

  /** Saves what the preview runs, refused when no adapter of that kind is registered here. */
  configure(projectId: string, config: PreviewConfig): void {
    this.row(projectId);
    this.adapterOfKind(config.kind);
    this.save(projectId, { config });
  }

  /** Stops every unpinned preview nobody has visited for the idle window; resolves with the projects it stopped. */
  stopIdle(): Promise<string[]> {
    this.sweeping ??= this.sweep().finally(() => (this.sweeping = null));
    return this.sweeping;
  }

  /**
   * Reads the state of each preview this server started that is recorded as running, so one that crashed with no tab
   * on the Preview screen is recorded as `failed` (and reported to `onUnhealthy`) within a sweep.
   */
  checkActive(): Promise<void> {
    this.checking ??= this.check().finally(() => (this.checking = null));
    return this.checking;
  }

  private async check(): Promise<void> {
    for (const projectId of [...this.shown.keys()]) {
      if (this.options.store.previews.get(projectId)?.state !== 'running') continue;
      const writes = this.stateWrites.get(projectId) ?? 0;
      try {
        const read = await this.adapterOf(projectId).status(projectId);
        // a start, stop or refresh that overtook the read is newer than it
        if ((this.stateWrites.get(projectId) ?? 0) === writes) this.settle(projectId, read);
      } catch (error) {
        console.error(`relay-server: the preview of ${projectId} could not be checked:`, error);
      }
    }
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
    const adapter = this.adapterOf(projectId);
    switch (command.tool) {
      case 'status':
        return { tool: 'status', output: await this.status(projectId) };
      case 'logs':
        return { tool: 'logs', output: await this.logs(projectId, command.input) };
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

  /**
   * Starts what the saved config runs, on the target asked for, else the one last used (a preview moving to another
   * adapter starts on its own checkout). Everything is checked before the running preview is touched; it is stopped
   * first when restarted, rebuilt or moved to another adapter.
   */
  private async start(projectId: string, options: StartOptions, mode: StartMode = 'start'): Promise<void> {
    const config = this.startable(projectId, options);
    const { adapter, target } = await this.chosen(projectId, options, config);
    const previous = this.shown.get(projectId)?.adapter;
    if (mode !== 'start' || (previous !== undefined && previous !== adapter)) await this.stop(projectId, previous ?? adapter);
    this.shown.set(projectId, { adapter, target });
    this.starting.add(projectId);
    this.save(projectId, { state: 'starting', lastActiveAt: this.options.now() });
    let started: Pick<Status, 'state'>;
    try {
      started = await adapter.start(projectId, {
        config, folder: target?.path ?? this.folderOf(projectId), target,
        ...(options.args === undefined ? {} : { args: options.args }), ...(mode === 'rebuild' ? { rebuild: true } : {}),
      });
    } catch (error) {
      this.starting.delete(projectId);
      this.save(projectId, { state: 'failed' }, reasonOf(error));
      throw error;
    }
    this.starting.delete(projectId);
    this.record(projectId, started);
  }

  /** The config a start runs, refused when none is saved or `options` ask for what its kind does not take. */
  private startable(projectId: string, options: StartOptions): PreviewConfig {
    const config = this.row(projectId)?.config;
    if (!config) throw new PreviewError('invalid', 'Nothing is configured to run for this project');
    if (options.args !== undefined && config.kind !== 'console') throw new PreviewError('invalid', 'Only a console preview runs with arguments');
    return config;
  }

  /** The adapter `config` runs on and the target a start asks for, else the one last used there; refused when that adapter cannot run that target. */
  private async chosen(projectId: string, options: StartOptions, config: PreviewConfig): Promise<Shown> {
    const previous = this.shown.get(projectId);
    const adapter = this.adapterOfKind(config.kind);
    const moving = previous !== undefined && previous.adapter !== adapter;
    const target = options.target === undefined ? (moving ? null : (previous?.target ?? null)) : await this.targetOf(projectId, options.target);
    if (target !== null && !adapter.capabilities.worktrees) {
      throw new PreviewError('invalid', `A ${adapter.kind} preview runs the project's own checkout, not another branch or worktree`);
    }
    return { adapter, target };
  }

  /** Stops the preview on `adapter`, by default the one it runs on. */
  private async stop(projectId: string, adapter = this.adapterOf(projectId)): Promise<void> {
    this.record(projectId, await adapter.stop(projectId));
    this.visited.delete(projectId);
  }

  /**
   * The adapter the preview was last started with while it runs, else the one its saved config runs on, so a config
   * saved after a stop is never sent to the adapter of the one before.
   */
  private adapterOf(projectId: string): ServedAdapter {
    const shown = this.shown.get(projectId);
    const row = this.options.store.previews.get(projectId);
    if (shown && isActive(row?.state ?? 'stopped')) return shown.adapter;
    return this.adapterOfKind(kindOf(row?.config ?? null));
  }

  private adapterOfKind(kind: PreviewAdapterKind): ServedAdapter {
    const adapter = this.adapters.get(kind);
    if (!adapter) throw new PreviewError('invalid', `No ${kind} preview adapter is registered`);
    return adapter;
  }

  /** The asked-for target as one of the project's own worktrees (null: its own checkout); any other folder is refused. */
  private async targetOf(projectId: string, asked: PreviewTarget | null): Promise<PreviewTarget | null> {
    if (asked === null) return null;
    const targets = await this.options.targets(this.folderOf(projectId));
    const index = targets.findIndex((target) => target.path === asked.path);
    if (index === -1) throw new PreviewError('notFound', `${asked.path} is not a worktree of this project`);
    return index === 0 ? null : (targets[index] ?? null);
  }

  private folderOf(projectId: string): string {
    const project = this.options.store.projects.get(projectId);
    if (!project) throw new PreviewError('notFound', `No project ${projectId}`);
    return project.path;
  }

  /** Proxies to a started preview; one with no row (no such project) or not started is refused without asking the sidecar. */
  private async proxy(projectId: string, req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const row = this.options.store.previews.get(projectId);
    if (!row || !isActive(row.state)) return json(res, 503, { error: 'This preview is not running' });
    let upstream: string | null;
    try {
      upstream = await this.adapterOf(projectId).upstream(projectId);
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

  private record(projectId: string, status: Pick<Status, 'state'>): void {
    this.save(projectId, { state: status.state });
  }

  /** The project's preview row; a project that does not exist is refused. */
  private row(projectId: string) {
    this.folderOf(projectId);
    return this.options.store.previews.get(projectId);
  }

  /** Writes the change to the preview's row; `failure` is why, when the change turns a starting or running preview `failed`. */
  private save(
    projectId: string,
    change: { state?: Status['state']; pinned?: boolean; config?: PreviewConfig; lastActiveAt?: number },
    failure = 'The preview failed',
  ): void {
    const fresh = { state: 'stopped', pinned: false, config: null, lastActiveAt: null } as const;
    const before = this.options.store.previews.get(projectId);
    const next = { ...fresh, ...before, ...change };
    const running = isActive(next.state);
    // a started preview always has an activity time, or idle auto-stop could never match it
    const lastActiveAt = next.lastActiveAt ?? (running ? this.options.now() : null);
    if (change.state !== undefined) this.stateWrites.set(projectId, (this.stateWrites.get(projectId) ?? 0) + 1);
    this.options.store.previews.save({ ...next, projectId, lastActiveAt, url: running ? this.urlOf(projectId) : null });
    if (change.state === 'failed' && isActive(before?.state ?? 'stopped')) this.options.onUnhealthy?.(projectId, failure);
  }
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Why a preview is failed: the services the adapter read as failed, else a plain statement. */
const failureOf = (services: Status['services']): string => {
  const failed = services.filter((service) => service.state === 'failed').map((service) => service.name);
  return failed.length === 0 ? 'The preview failed' : `${failed.join(', ')} failed`;
};

const isActive = (state: Status['state']): boolean => state === 'starting' || state === 'running';
