// The server's `PreviewManager`: the one owner of `global.db` `previews` and the one caller of the preview adapters
// (and so of the sidecar). It runs any number of projects' previews at once, each on its own origin, with the adapter
// and branch/worktree each was started with, stops the idle ones unless pinned, and answers the engines' forwarded
// `preview_*` tool calls.
import { ADAPTER_CAPABILITIES, isDnsLabel, PREVIEW_HOST_PREFIX, previewHostUrl, parsePreviewHostLabel, previewSlotKey, workspacePreviewHostUrl, isId, type SessionId, withDetails, type EngineToServer, type PreviewAdapter, type PreviewAdapterKind, type PreviewConfig, type PreviewStart, type PreviewTarget, type RpcInput, type RpcOutput, type ServerToEngine } from '@relay-v3/contract';
import { findListedPath, type GlobalStore } from '@relay-v3/storage';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { json, type RouteContext } from '../http/router';
import { detectProjectStack } from './detect';
import { AnnotateLimiter, serveAnnotate, type Annotate, type Enrich } from './annotate';
import type { PreviewBrowserManager } from './browser';
import { annotationWithCapture } from './browser-session';
import { BRIDGE_ANNOTATE_PATH } from './dev-bridge';
import { CodedError, replyErrorOf } from '../ws/project-served';
import { PreviewError } from './errors';
import { externalAvailable } from './external';
import { placeholderPage, wantsHtml } from './placeholder';
import { LoopbackProxyPool, localRelayOrigins } from './loopback-proxy';
import { forward, forwardUpgrade, refuseUpgrade, relayOriginsOf } from './proxy';

type Status = RpcOutput<'preview.status'>;
type Activity = Pick<Status, 'state' | 'url' | 'pinned'> & { lastActiveAt: number | null };

// Project IDs never contain a colon. Only the full validated session ID identifies a workspace.
function slotOf(key: string): { projectId: string; sessionId?: SessionId } {
  const split = key.indexOf(':');
  if (split < 0) return { projectId: key };
  const sessionId = key.slice(split + 1);
  if (!isId('session', sessionId)) throw new PreviewError('invalid', 'Invalid workspace session');
  return { projectId: key.slice(0, split), sessionId };
}

const hostIndexKey = (projectId: string, sessionId: string): string => previewSlotKey(projectId, sessionId.slice(0, 8));

type AdapterStatus = Awaited<ReturnType<PreviewAdapter['status']>>;
type Command = Extract<EngineToServer, { type: 'preview.command' }>;
type Reply = Extract<ServerToEngine, { type: 'preview.answer' | 'preview.error' }>;
type Answer = Extract<Reply, { type: 'preview.answer' }>['answer'];
type Control = RpcInput<'preview.control'>;
type StartOptions = Omit<Extract<Control, { action: 'start' }>, 'action'>;
/** How a start comes about: as asked, as a restart of what runs (stopped first), or a rebuild from scratch (also stopped first). */
type StartMode = 'start' | 'restart' | 'rebuild';

/** The previews' share of a WebSocket upgrade: which upgrades are for a preview, and the proxying of those. */
export interface PreviewUpgrade {
  /** Whether the request is for a preview: its host is a preview's, or its path is under `/preview/<project>/`. */
  match(req: IncomingMessage): boolean;
  /** Proxies a matched upgrade to its preview; one that is not running is refused. The caller has signed the request in. */
  handle(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void>;
}

/** An adapter the proxy can reach: where the project's running preview answers, or null when it is not running. */
interface ServedAdapter extends PreviewAdapter {
  upstream(projectId: string): Promise<string | null>;
  /** Refuses a config this adapter could never start, before it is saved; none when any well-formed one can be. */
  validate?(config: PreviewConfig): void;
}

/** What a project's preview was last started with: the adapter that runs it, its branch/worktree (null: its own checkout), and when that start began. */
interface Shown {
  readonly adapter: ServedAdapter;
  readonly target: PreviewTarget | null;
  /** Whether that start may have left something running: false once it is stopped or its start failed. */
  readonly live: boolean;
  /** Monotonic start timestamp so adapters without their own `startedAt` (Compose, external) still identify each run. */
  readonly startedAt: number;
  /** The checkout's `HEAD` when that start began; null when the folder is not a git checkout. */
  readonly startedCommit: string | null;
}

/** Reopening an active workspace keeps the same run when Git resolves both paths to the same checkout. */
function effectiveStartMode(
  mode: StartMode, slot: Activity | undefined, options: StartOptions, shown: Shown | undefined,
  { adapter, target }: Pick<Shown, 'adapter' | 'target'>,
): StartMode | null {
  if (!slot || mode !== 'start' || !options.target || !isActive(slot.state)) return mode;
  return shown?.adapter === adapter && shown.target?.path === target?.path ? null : 'restart';
}

/** Restarts and rebuilds always stop first. A normal start only replaces a live preview on another adapter. */
function adapterToStop(previous: Shown | undefined, adapter: ServedAdapter, mode: StartMode): ServedAdapter | undefined {
  if (mode !== 'start') return previous?.adapter ?? adapter;
  return previous?.live && previous.adapter !== adapter ? previous.adapter : undefined;
}

/** A preview as it stood before a start began, to put back when the start is refused. */
interface Before {
  readonly shown: Shown | undefined;
  readonly lastActiveAt: number | null;
  readonly state: Status['state'];
  readonly url: string | null;
}

/** How previews are reached: which transport serves them follows from the host's listen mode and preview domain. */
interface PreviewNetworkConfig {
  readonly listenMode: 'local' | 'network';
  readonly previewDomain: string | null;
  /** The port Relay itself listens on: not given to a preview proxy, and part of the origins that may frame one. */
  readonly relayPort: number;
  /** The address Relay is bound to; `::1` also admits `http://[::1]:<relayPort>` as Relay's origin. */
  readonly bindHost?: string;
}

interface PreviewManagerOptions {
  readonly store: GlobalStore;
  /** One adapter per kind, picked by the kind of the project's saved config. */
  readonly adapters: readonly ServedAdapter[];
  /** The branches/worktrees of a project's folder, its own checkout first. */
  readonly targets: (folder: string) => Promise<PreviewTarget[]>;
  /** The `HEAD` commit of a checkout folder, null when it is not a git checkout. */
  readonly headCommit: (folder: string) => Promise<string | null>;
  /** The host's domain: previews are served on `preview-<project>.<domain>`, one label under it so a wildcard certificate covers them. Null serves them only at `/preview/<project>/`. */
  readonly domain: string | null;
  /** Whether this host listens on loopback only (`local`) or beyond it; with no domain, `local` serves each web preview on a loopback port of its own. Defaults to `network`. */
  readonly listenMode?: PreviewNetworkConfig['listenMode'];
  /** The port Relay listens on; defaults to 4170. */
  readonly relayPort?: number;
  readonly bindHost?: string;
  /** How long a preview may go unvisited before it is stopped, unless pinned. */
  readonly idleMs: number;
  readonly now: () => number;
  readonly onUnhealthy?: (projectId: string, detail: string) => void;
  /** Sends the owner's annotation, made in a preview opened in a tab of its own, to the project's engine; without it that endpoint is not served. */
  readonly annotate?: Annotate;
  /** The host's Preview Browser, when it can have one: opened on a running web preview, closed with it, and the source of an annotation's screenshot. */
  readonly browser?: PreviewBrowserManager;
  /** Invalidates a slot's view for changes without a database event, including source and workspace changes. */
  readonly onSourceChanged?: (slotKey: string) => void;
  readonly onConfigChanged?: (projectId: string) => void;
  /** Told when `previewDomain` or `relayHost` changes. */
  readonly onHostsChanged?: () => void;
}

/** A preview's activity is written at most this often (or twice per idle window), so a busy page does not write `global.db` per request. */
const TOUCH_EVERY_MS = 60_000;
const PATH_PREFIX = '/preview/';
/** At most this many hostnames are kept as Relay's own (the domain itself and the sibling hosts it is reached at). */
const MAX_RELAY_HOSTS = 8;
const DEFAULT_RELAY_PORT = 4170;
/** How many previews a health check reads at once, so one slow adapter does not hold up the other projects'. */
const CHECK_CONCURRENCY = 4;
/** How often, and at most how many times (10 minutes), a preview left `starting` by its adapter is read again; the sweep's health check covers it after that. */
const READY_POLL_MS = 2_000;
const READY_POLLS_MAX = 300;
/** The adapter kind a config runs on; with none saved yet, a plain local `web-process`, so such a project never asks the sidecar. */
const kindOf = (config: PreviewConfig | null): PreviewAdapterKind => config?.kind ?? 'web-process';

export class PreviewManager {
  private hostSuffix: string | null = null;
  private network: PreviewNetworkConfig;
  /** The loopback proxy ports, one per running web preview while previews are served on them. */
  private readonly loopback: LoopbackProxyPool;
  private readonly adapters = new Map<PreviewAdapterKind, ServedAdapter>();
  /** The main slot's activity lives in global.db. Workspace activity lasts only for this server session. */
  private readonly workspaces = new Map<string, Activity>();
  /** Index only live slots by the short session on their wildcard host. A collision disables that host. */
  private readonly byHost = new Map<string, Set<string>>();
  /** Each started preview's adapter and target. */
  private readonly shown = new Map<string, Shown>();
  /** Each preview's latest visit, kept in memory between the throttled writes of `last_active_at`. */
  private readonly visited = new Map<string, number>();
  private readonly touchEveryMs: number;
  /** Projects whose adapter start is under way, each with the number of that start: their preview is `starting` until the adapter answers. */
  private readonly starting = new Map<string, number>();
  private startCount = 0;
  /** Latest synthesized start timestamp per project so consecutive starts in the same millisecond still advance `startedAt`. */
  private readonly lastStartedAt = new Map<string, number>();
  /** How many starts and stops each preview has had, so an action they overtook never records over them. */
  private readonly turns = new Map<string, number>();
  /** How many state writes each preview has had, so a status read begun before one never records over it. */
  private readonly stateWrites = new Map<string, number>();
  /** The next readiness read of each preview its adapter left `starting`. */
  private readonly readyPolls = new Map<string, NodeJS.Timeout>();
  /** The idle sweep under way, so sweeps never overlap. */
  private sweeping: Promise<string[]> | null = null;
  /** The health check under way, so checks never overlap. */
  private checking: Promise<void> | null = null;
  /** Each preview's `sourceUpdated` as the health check last told `onSourceChanged`, so it is told only on a change. */
  private readonly sourceNoticed = new Map<string, boolean>();
  /**
   * The hostnames Relay's own pages are served at under the domain (the domain itself, and each sibling host such as
   * `relay.<domain>` a signed-in request reached it at), so only they may frame a preview on its own host. In memory:
   * Relay's own page is always loaded, and so noted, before it frames a preview.
   */
  private readonly relayHosts = new Set<string>();
  /** Whether a request reached Relay at the bare domain: `relayHosts` holds that name from the start, which is no proof Relay is served there. */
  private servedAtDomain = false;
  private readonly annotations: AnnotateLimiter;

  /** Previews are served under `domain` (null: none); hosts noted under the old domain are forgotten. */
  private applyDomain(domain: string | null): void {
    this.hostSuffix = domain === null ? null : `.${domain.toLowerCase()}`;
    this.relayHosts.clear();
    this.servedAtDomain = false;
    if (domain !== null) this.relayHosts.add(domain.toLowerCase());
  }

  constructor(private readonly options: PreviewManagerOptions) {
    this.network = {
      listenMode: options.listenMode ?? 'network',
      previewDomain: options.domain,
      relayPort: options.relayPort ?? DEFAULT_RELAY_PORT,
      ...(options.bindHost === undefined ? {} : { bindHost: options.bindHost }),
    };
    this.applyDomain(options.domain);
    this.annotations = new AnnotateLimiter(options.now);
    this.loopback = new LoopbackProxyPool({
      onRequest: (projectId, req, res) => this.proxy(projectId, req, res, req.url ?? '/', '', this.localOrigins()),
      onUpgrade: (projectId, req, socket, head) => this.upgradeTo(projectId, req, socket, head, req.url ?? '/'),
    });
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
  async status(project: string, sessionId?: SessionId): Promise<Status> {
    const projectId = previewSlotKey(project, sessionId);
    this.row(projectId);
    const writes = this.stateWrites.get(projectId) ?? 0;
    const adapter = this.adapterOf(projectId);
    const [status, targets] = await Promise.all([adapter.status(projectId), this.options.targets(this.folderOf(projectId))]);
    if ((this.stateWrites.get(projectId) ?? 0) !== writes) return this.status(projectId);
    const { state, pinned, config } = this.settle(projectId, status);
    await this.syncLoopback(projectId, adapter, state);
    // `settle` may have recorded the path address before the port was bound
    this.refreshUrl(projectId);
    const shown = this.shown.get(projectId);
    const startedAt = startedAtOf(status, shown, adapter, state);
    const sourceUpdated = state === 'running' && (await this.sourceMoved(projectId, shown, adapter));
    return {
      ...status,
      state,
      surface: adapter.surface,
      capabilities: adapter.capabilities,
      config,
      url: isActive(state) ? this.addressOf(adapter, projectId, status.url) : null,
      publicUrl: this.publicUrlOf(adapter, projectId, config, status.url),
      pinned,
      adapter: adapter.kind,
      target: shown?.adapter === adapter ? shown.target : null,
      targets,
      ...(startedAt === undefined ? {} : { startedAt }),
      externalAvailable: externalAvailable(this.options.store),
      ...(sourceUpdated ? { sourceUpdated } : {}),
      ...this.browserOf(projectId, adapter),
    };
  }

  /** Where the preview is shown once running: an external one at its configured address, one with no page of its own at what it reports. */
  private publicUrlOf(adapter: ServedAdapter, projectId: string, config: PreviewConfig | null, reported: string | null | undefined): string | null {
    if (config?.kind === 'external' && adapter.kind === 'external') return config.url ?? null;
    return this.addressOf(adapter, projectId, reported);
  }

  /** The preview domain, and the hostname Relay itself was seen served at: a sibling such as `relay.<domain>`, else the domain. Left out until a request shows one. */
  hostNames(): { previewDomain?: string; relayHost?: string } {
    const domain = this.network.previewDomain?.toLowerCase();
    if (domain === undefined) return {};
    const relayHost = [...this.relayHosts].find((host) => host !== domain && host !== `preview.${domain}`) ?? (this.servedAtDomain ? domain : undefined);
    return { previewDomain: domain, ...(relayHost === undefined ? {} : { relayHost }) };
  }

  /** The Preview Browser's state, only for a web preview the proxy serves (the one a browser can open) on a host given one. */
  private browserOf(projectId: string, adapter: PreviewAdapter): Pick<Status, 'browser'> {
    const { browser } = this.options;
    return browser !== undefined && adapter.surface === 'web' && adapter.capabilities.httpProxy ? { browser: browser.status(projectId) } : {};
  }

  /** Whether the checkout the live preview on `adapter` was started on has a `HEAD` other than the one it started at. */
  private async sourceMoved(projectId: string, shown: Shown | undefined, adapter: ServedAdapter): Promise<boolean> {
    if (shown?.adapter !== adapter || !shown.live || shown.startedCommit === null) return false;
    const head = await this.options.headCommit(this.checkoutOf(projectId, shown.target));
    return head !== null && head !== shown.startedCommit;
  }

  /** The preview's state now (`starting` while a start is under way, else what the adapter read), recorded when it changed. */
  private settle(projectId: string, read: AdapterStatus): { state: Status['state']; pinned: boolean; config: PreviewConfig | null } {
    const row = this.activity(projectId);
    const state = this.starting.has(projectId) ? 'starting' : read.state;
    if ((row?.state ?? 'stopped') !== state) this.save(projectId, { state, url: read.url ?? null }, failureOf(read));
    return { state, pinned: row?.pinned ?? false, config: row?.config ?? null };
  }

  async control(projectId: string, input: Control): Promise<void> {
    this.row(projectId);
    const key = previewSlotKey(projectId, input.sessionId);
    if (input.sessionId === undefined || input.action === 'pin' || this.workspaces.has(key)) return this.controlSlot(key, input);
    if (input.action === 'stop') return;
    if (input.action !== 'start' && input.action !== 'restart' && input.action !== 'rebuild') {
      throw new PreviewError('invalid', 'This workspace preview is not running');
    }
    const slot: Activity = { state: 'stopped', url: null, pinned: false, lastActiveAt: null };
    this.workspaces.set(key, slot);
    try {
      await this.controlSlot(key, input);
    } finally {
      if (this.workspaces.get(key) === slot && !this.shown.has(key)) this.forget(key);
    }
  }

  private async controlSlot(projectId: string, input: Control): Promise<void> {
    if (input.action === 'openBrowser') return this.openBrowser(projectId);
    if (input.action === 'closeBrowser') return this.options.browser?.close(projectId);
    return this.controlPreview(projectId, input);
  }

  private async controlPreview(projectId: string, input: Exclude<Control, { action: 'openBrowser' | 'closeBrowser' }>): Promise<void> {
    switch (input.action) {
      case 'start':
      case 'restart':
      case 'rebuild':
        return this.start(projectId, input, input.action);
      case 'stop':
        return this.stopUnlessElsewhere(projectId, input.onlyOn);
      case 'refresh':
        return this.refresh(projectId);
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

  /** Stops the preview, or with `onlyOn` only when it shows that worktree, so previews of other checkouts keep running. */
  private async stopUnlessElsewhere(projectId: string, onlyOn: string | undefined): Promise<void> {
    if (onlyOn === undefined || this.shown.get(projectId)?.target?.path === onlyOn) await this.stop(projectId);
  }

  /** Opens the running web preview in the host's Preview Browser (or brings its tab forward). */
  private async openBrowser(projectId: string): Promise<void> {
    const { browser } = this.options;
    if (browser === undefined) throw new PreviewError('invalid', 'Preview Browser is not available on this host');
    const status = await this.status(projectId);
    if (status.surface !== 'web' || !status.capabilities.httpProxy || status.state !== 'running' || status.url === null) {
      throw new PreviewError('invalid', 'The Preview Browser opens a running web preview');
    }
    await browser.open(projectId, this.browserUrlOf(projectId));
  }

  /** Closes the project's Preview Browser; a failure is logged, never in the way of what closed it. */
  private async closeBrowser(projectId: string): Promise<void> {
    try {
      await this.options.browser?.close(projectId);
    } catch (error) {
      console.error(`relay-server: the Preview Browser of ${projectId} could not be closed:`, error);
    }
  }

  /** Reloads the running preview from its checkout, which then counts as started at the `HEAD` read before the reload. */
  private async refresh(projectId: string): Promise<void> {
    const adapter = this.adapterOf(projectId);
    const shown = this.shown.get(projectId);
    const turn = this.turns.get(projectId) ?? 0;
    const commit = shown?.adapter === adapter ? await this.commitOf(projectId, adapter, shown.target) : null;
    await this.act(
      projectId,
      async () => {
        const done = await adapter.refresh(projectId);
        // a start or stop that overtook the reload bumped the turn or replaced `shown`, and its own commit is the one to keep
        if (shown && (this.turns.get(projectId) ?? 0) === turn && this.shown.get(projectId) === shown) {
          this.shown.set(projectId, { ...shown, startedCommit: commit });
          this.sourceNoticed.delete(projectId);
        }
        return done;
      },
      adapter,
    );
  }

  /** The `HEAD` a preview on `adapter` runs from; none for an external preview, which shows a hosted page rather than the local checkout. */
  private commitOf(projectId: string, adapter: ServedAdapter, target: PreviewTarget | null): Promise<string | null> {
    return adapter.kind === 'external' ? Promise.resolve(null) : this.options.headCommit(this.checkoutOf(projectId, target));
  }

  private restartService(projectId: string, service: string): Promise<void> {
    const adapter = this.adapterOf(projectId);
    const restart = adapter.restartService?.bind(adapter);
    if (restart === undefined) throw new PreviewError('invalid', 'A preview restarts as a whole, not one service at a time');
    // the other services keep running when one crashes on restart
    return this.act(projectId, () => restart(projectId, service), null);
  }

  /**
   * Runs an action on the running preview and records what it left, unless a start or stop overtook it meanwhile. A
   * refusal leaves the preview as it was; one that crashed is recorded `failed` so tabs learn of it now, and when it
   * leaves nothing running on `halting` (a whole restart), the preview is no longer taken to run there.
   */
  private async act(projectId: string, work: () => Promise<AdapterStatus>, halting: ServedAdapter | null): Promise<void> {
    const turn = this.turns.get(projectId) ?? 0;
    const current = (): boolean => (this.turns.get(projectId) ?? 0) === turn;
    let done: AdapterStatus;
    try {
      done = await work();
    } catch (error) {
      if (current() && (!(error instanceof PreviewError) || error.code === 'failed')) {
        const shown = this.shown.get(projectId);
        if (shown && shown.adapter === halting) this.shown.set(projectId, { ...shown, live: false });
        this.loopback.release(projectId);
        this.save(projectId, { state: 'failed' }, reasonOf(error));
      }
      throw error;
    }
    if (current()) this.record(projectId, done);
  }

  /** Writes to the console's input: typing into it counts as a visit, as it never goes through the proxy. */
  private async writeStdin(projectId: string, data: string): Promise<void> {
    const adapter = this.adapterOf(projectId);
    if (adapter.writeStdin === undefined) throw new PreviewError('invalid', `A ${adapter.kind} preview takes no input`);
    await adapter.writeStdin(projectId, data);
    this.touch(projectId, this.activity(projectId)?.lastActiveAt ?? null);
  }

  private nextTurn(projectId: string): void {
    this.turns.set(projectId, (this.turns.get(projectId) ?? 0) + 1);
  }

  private nextStartedAt(projectId: string, now: number): number {
    const previous = this.lastStartedAt.get(projectId);
    const next = previous !== undefined && now <= previous ? previous + 1 : now;
    this.lastStartedAt.set(projectId, next);
    return next;
  }

  /** The latest lines of the preview's logs, from the adapter it runs with. */
  logs(project: string, query: RpcInput<'preview.logs'>): Promise<RpcOutput<'preview.logs'>> {
    const projectId = previewSlotKey(project, query.sessionId);
    this.row(projectId);
    return this.adapterOf(projectId).logs(projectId, query);
  }

  /**
   * Saves what the preview runs, refused when no adapter of that kind is registered here or
   * that adapter could never start it. A failed or stopped start on
   * another adapter is let go of: its adapter may still hold the failed run to read, which a later move back would
   * otherwise read as this preview's state.
   */
  configure(projectId: string, config: PreviewConfig): void {
    this.row(projectId);
    this.adapterOfKind(config.kind).validate?.(config);
    const shown = this.shown.get(projectId);
    if (shown && !shown.live && shown.adapter.kind !== config.kind) {
      this.shown.delete(projectId);
      shown.adapter.stop(projectId).catch((error: unknown) => console.error(`relay-server: the old preview of ${projectId} could not be cleared:`, error));
    }
    this.save(projectId, { config });
    this.options.onConfigChanged?.(projectId);
  }

  /** What the project's checkout runs and the config that would run it, read from its manifests; nothing is saved. */
  detect(projectId: string): Promise<RpcOutput<'preview.detect'>> {
    return detectProjectStack(this.folderOf(projectId), this.options.now);
  }

  /** Stops every unpinned preview nobody has visited for the idle window; resolves with the projects it stopped. */
  stopIdle(): Promise<string[]> {
    this.sweeping ??= this.sweep().finally(() => (this.sweeping = null));
    return this.sweeping;
  }

  /**
   * Reads the state of each preview this server started that is recorded as starting or running, so one that came up or
   * crashed with no tab on the Preview screen is recorded within a sweep.
   */
  checkActive(): Promise<void> {
    this.checking ??= this.check().finally(() => (this.checking = null));
    return this.checking;
  }

  private async check(): Promise<void> {
    const queue = [...this.shown.keys()];
    const worker = async (): Promise<void> => {
      for (let projectId = queue.shift(); projectId !== undefined; projectId = queue.shift()) await this.checkOne(projectId);
    };
    await Promise.all(Array.from({ length: Math.min(CHECK_CONCURRENCY, queue.length) }, worker));
  }

  private async checkOne(projectId: string): Promise<void> {
    if (!isActive(this.activity(projectId)?.state ?? 'stopped')) return;
    const writes = this.stateWrites.get(projectId) ?? 0;
    try {
      const adapter = this.adapterOf(projectId);
      const read = await adapter.status(projectId);
      // a start, stop or refresh that overtook the read is newer than it
      if ((this.stateWrites.get(projectId) ?? 0) === writes) {
        await this.syncLoopback(projectId, adapter, this.settle(projectId, read).state);
        this.refreshUrl(projectId);
      }
      await this.noticeSource(projectId);
    } catch (error) {
      console.error(`relay-server: the preview of ${projectId} could not be checked:`, error);
    }
  }

  /** Reads a `starting` preview again until it settles, telling `onSourceChanged` when it does. */
  private awaitReady(projectId: string, left = READY_POLLS_MAX): void {
    this.cancelReadyPoll(projectId);
    const poll = async (): Promise<void> => {
      await this.checkOne(projectId);
      // a stop, a newer start or shutdown cancelled this poll while it read
      if (this.readyPolls.get(projectId) !== timer) return;
      this.readyPolls.delete(projectId);
      if (this.activity(projectId)?.state !== 'starting') this.options.onSourceChanged?.(projectId);
      else if (left > 1) this.awaitReady(projectId, left - 1);
    };
    const timer = setTimeout(() => void poll(), READY_POLL_MS).unref();
    this.readyPolls.set(projectId, timer);
  }

  private cancelReadyPoll(projectId: string): void {
    clearTimeout(this.readyPolls.get(projectId));
    this.readyPolls.delete(projectId);
  }

  /** Tells `onSourceChanged` when the running preview's `sourceUpdated` differs from what it was last told. */
  private async noticeSource(projectId: string): Promise<void> {
    const shown = this.shown.get(projectId);
    const running = this.activity(projectId)?.state === 'running';
    const moved = shown !== undefined && running && (await this.sourceMoved(projectId, shown, shown.adapter));
    if (moved === (this.sourceNoticed.get(projectId) ?? false)) return;
    this.sourceNoticed.set(projectId, moved);
    this.options.onSourceChanged?.(projectId);
  }

  private async sweep(): Promise<string[]> {
    const idle = this.options.store.previews.idle(this.options.now() - this.options.idleMs);
    for (const [key, activity] of this.workspaces) {
      if (activity.pinned) continue;
      if (activity.state !== 'stopped' || this.shown.get(key)?.live) idle.push(key);
      else if ((activity.lastActiveAt ?? 0) < this.options.now() - this.options.idleMs) {
        // Keep stopped targets available for a quick restart, then retire their in-memory state.
        this.forget(key);
        this.options.onSourceChanged?.(key);
      }
    }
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
    const workspace = this.workspaces.get(projectId);
    const row = workspace ?? this.options.store.previews.get(projectId);
    if (!row || row.pinned || (!workspace && !isActive(row.state))) return false;
    const lastActive = Math.max(row.lastActiveAt ?? -Infinity, this.visited.get(projectId) ?? -Infinity);
    return lastActive < this.options.now() - this.options.idleMs;
  }

  /** Answers an engine's forwarded `preview_*` call: always for the engine's own project, never another. */
  async answer(projectId: string, { callId, command }: Command): Promise<Reply> {
    try {
      return { type: 'preview.answer', callId, answer: await this.run(projectId, command) };
    } catch (error) {
      return { type: 'preview.error', callId, error: replyErrorOf(error) };
    }
  }

  /** The server's request handler with previews in front: a `preview-<project>.<domain>` host is proxied, any other goes to `next`. */
  serve(next: (req: IncomingMessage, res: ServerResponse) => Promise<void>) {
    return (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const slotKey = this.slotOfHost(req.headers.host);
      if (slotKey !== null) return this.proxy(slotKey, req, res, req.url ?? '/', '', relayOriginsOf(req, this.relayHosts));
      this.noteRelayHost(req.headers.host);
      return next(req, res);
    };
  }

  /** Whether `host` is a `preview-<label>.<domain>` host, whose every path belongs to the (private) preview app. */
  isPreviewHost(host: string | undefined): boolean {
    return this.slotOfHost(host) !== null;
  }

  /** The `/preview/:id/*` route: the path fallback for a host without a preview domain. */
  readonly pathRoute = async (ctx: RouteContext): Promise<void> => {
    const route = pathRouteOf(ctx.req.url ?? '/');
    if (!route || slotOf(route.slotKey).projectId !== ctx.id) return json(ctx.res, 404, { error: 'Preview not found' });
    return this.proxy(route.slotKey, ctx.req, ctx.res, route.path, mountOf(route.slotKey), relayOriginsOf(ctx.req, null));
  };

  readonly upgrades: PreviewUpgrade = {
    match: (req) => this.upgradeOf(req) !== null,
    handle: async (req, socket, head) => {
      const route = this.upgradeOf(req);
      if (route === null) return refuseUpgrade(socket, 404);
      return this.upgradeTo(route.slotKey, req, socket, head, route.path);
    },
  };

  /** Proxies an upgrade to the project's preview at `path`; one that is not running is refused. */
  private async upgradeTo(projectId: string, req: IncomingMessage, socket: Duplex, head: Buffer, path: string): Promise<void> {
    const reached = await this.reach(projectId);
    if ('status' in reached) return refuseUpgrade(socket, reached.status);
    if (socket.destroyed) return;
    forwardUpgrade(req, socket, head, reached.upstream, path);
  }

  /**
   * Serves previews as `config` says from now on: under the domain, else (for a local-only host) each on a loopback port
   * of its own, else at `/preview/<project>/`. Ports of a mode left are closed with their open sockets, those of one
   * entered are bound for the previews running now, and each running row's address is brought up to date.
   */
  async setNetwork(config: PreviewNetworkConfig): Promise<void> {
    await this.moving(() => this.applyNetwork(config));
  }

  /**
   * Applies a project's `rename` and moves each running preview to its new address: a shared name's suffix can change
   * another project's too. Answers the renamed project's preview address, null when none runs.
   */
  async renameProject(projectId: string, rename: () => void): Promise<string | null> {
    await this.moving(async () => {
      rename();
      this.refreshUrls();
      // a stopped preview writes no `previews` row, so open tabs are told its address moved
      this.options.onSourceChanged?.(projectId);
    });
    return this.activity(projectId)?.url ?? null;
  }

  /** Runs `move`, which may change where previews are: a Preview Browser keeps the origin it was opened on (its proxy port, its host), so one that moved is closed, to be reopened where the preview now is. */
  private async moving(move: () => Promise<void>): Promise<void> {
    const browsers = this.browserOrigins();
    await move();
    await Promise.all([...browsers].filter(([projectId, origin]) => origin !== originOf(this.browserUrlOf(projectId))).map(([projectId]) => this.closeBrowser(projectId)));
  }

  private async applyNetwork(config: PreviewNetworkConfig): Promise<void> {
    const domainChanged = config.previewDomain !== this.network.previewDomain;
    this.network = config;
    if (domainChanged) {
      this.applyDomain(config.previewDomain);
      this.options.onHostsChanged?.();
    }
    if (this.loopbackMode) await this.bindRunning();
    else await this.loopback.closeAll();
    this.refreshUrls();
  }

  /** Releases the proxy port `port` if a preview holds it, for Relay to bind it, once its listener has closed; whether one did. */
  async vacatePort(port: number): Promise<boolean> {
    const projectId = await this.loopback.vacatePort(port);
    if (projectId === null) return false;
    // its Preview Browser was opened on the vacated port: closed now, as a later setNetwork() no longer sees that port to tell it moved
    await this.closeBrowser(projectId);
    return true;
  }

  /** The origin each project's open (or opening) Preview Browser was pointed at, as the current network says. */
  private browserOrigins(): Map<string, string> {
    const { browser } = this.options;
    const open = browser === undefined ? [] : this.activeSlots().filter((projectId) => ['open', 'launching'].includes(browser.status(projectId).state));
    return new Map(open.map((projectId) => [projectId, originOf(this.browserUrlOf(projectId))]));
  }

  /** Stops a removed project's preview, if any, and forgets everything held for it. */
  async removeProject(projectId: string): Promise<void> {
    for (const key of this.workspaces.keys()) {
      if (slotOf(key).projectId === projectId) await this.removeSlot(key);
    }
    await this.removeSlot(projectId);
  }

  private async removeSlot(projectId: string): Promise<void> {
    const row = this.activity(projectId);
    if (this.shown.get(projectId)?.live === true || (row !== undefined && isActive(row.state))) {
      await this.stop(projectId).catch((error: unknown) => console.error(`relay-server: the preview of removed project ${projectId} could not be stopped:`, error));
    }
    this.loopback.release(projectId);
    await this.closeBrowser(projectId);
    this.forget(projectId);
  }

  private forget(projectId: string): void {
    this.cancelReadyPoll(projectId);
    this.indexWorkspace(projectId, false);
    for (const held of [this.workspaces, this.shown, this.visited, this.starting, this.lastStartedAt, this.turns, this.stateWrites, this.sourceNoticed]) held.delete(projectId);
  }

  /** Detached workspace stacks have no persisted activity for the next server to sweep. */
  async closeAll(): Promise<void> {
    for (const projectId of [...this.readyPolls.keys()]) this.cancelReadyPoll(projectId);
    for (const [key, activity] of this.workspaces) {
      const shown = this.shown.get(key);
      if (!shown?.live && activity.state === 'stopped') continue;
      const adapter = shown?.adapter ?? this.adapterOf(key);
      if (adapter.kind !== 'web-compose') continue;
      await this.stop(key, adapter).catch((error: unknown) => console.error(`relay-server: could not stop workspace preview ${key}:`, error));
    }
    await Promise.all([this.loopback.closeAll(), this.options.browser?.closeAll()]);
  }

  /** Whether previews are served on loopback ports: a local-only host with no preview domain. */
  private get loopbackMode(): boolean {
    return this.network.previewDomain === null && this.network.listenMode === 'local';
  }

  private localOrigins(): readonly string[] {
    return localRelayOrigins(this.network.relayPort, this.network.bindHost);
  }

  /**
   * Binds the project's proxy port when previews are served on them and `adapter` serves a web page. Never fails: a
   * port that cannot be had leaves the preview at its path.
   */
  private async bindLoopback(projectId: string, adapter: PreviewAdapter): Promise<void> {
    if (!this.loopbackMode || !adapter.capabilities.httpProxy) return;
    // a service that pins a port keeps it, as does Relay itself
    const reserved = new Set([this.network.relayPort, ...pinnedPorts(this.activity(projectId)?.config ?? null)]);
    try {
      await this.loopback.ensure(projectId, reserved);
    } catch (error) {
      console.error(`relay-server: the preview of ${projectId} has no proxy port of its own:`, error);
    }
  }

  /** Holds the project's proxy port while its preview is `state` active, and gives it up once it is not. */
  private async syncLoopback(projectId: string, adapter: PreviewAdapter, state: Status['state']): Promise<void> {
    if (isActive(state)) await this.bindLoopback(projectId, adapter);
    else this.loopback.release(projectId);
  }

  /** Gives every preview this server started (and that still runs) its proxy port, after the host moved to serving them there. */
  private async bindRunning(): Promise<void> {
    await this.loopback.vacatePort(this.network.relayPort);
    await Promise.all(this.activeSlots().map((projectId) => this.syncLoopback(projectId, this.adapterOf(projectId), 'running')));
  }

  /** The previews recorded as running: those this server started and those that outlived a restart of it (Compose). */
  private activeSlots(): string[] {
    const active = this.options.store.projects.list().map((project) => project.id)
      .filter((id) => isActive(this.options.store.previews.get(id)?.state ?? 'stopped'));
    for (const [key, activity] of this.workspaces) if (isActive(activity.state)) active.push(key);
    return active;
  }

  /** Writes the new address of each running preview whose address changed, so open tabs reload it there. */
  private refreshUrls(): void {
    for (const projectId of this.activeSlots()) this.refreshUrl(projectId);
  }

  /** Writes the running preview's address when it is no longer the one recorded. */
  private refreshUrl(projectId: string): void {
    const row = this.activity(projectId);
    if (row === undefined || !isActive(row.state)) return;
    const url = this.rowUrl(projectId, row, row.url);
    if (url !== row.url) this.save(projectId, { url });
  }

  private missingWorkspaceAnswer(project: string, tool: Command['command']['tool']): Answer {
    if (tool !== 'upstream') throw new PreviewError('invalid', 'This workspace preview is not running');
    const { surface } = ADAPTER_CAPABILITIES[kindOf(this.row(project)?.config ?? null)];
    return { tool: 'upstream', output: { upstream: null, url: null, surface, target: null } };
  }

  private async run(projectId: string, command: Command['command']): Promise<Answer> {
    const key = previewSlotKey(projectId, command.input.sessionId);
    if (command.input.sessionId !== undefined && !this.workspaces.has(key) && ['snapshot', 'upstream', 'exec'].includes(command.tool)) {
      return this.missingWorkspaceAnswer(projectId, command.tool);
    }
    switch (command.tool) {
      case 'status':
        return { tool: 'status', output: await this.status(key) };
      case 'logs':
        return { tool: 'logs', output: await this.logs(projectId, command.input) };
      case 'snapshot': {
        this.folderOf(key);
        const page = await this.adapterOf(key).snapshot(key, command.input);
        return { tool: 'snapshot', output: { ...page, url: this.urlOf(key).replace(/\/$/, '') + page.url } };
      }
      case 'upstream': {
        const status = await this.status(key);
        const upstream = status.state === 'running' ? await this.adapterOf(key).upstream(key) : null;
        return { tool: 'upstream', output: { upstream, url: upstream === null ? null : status.url, surface: status.surface, target: status.target } };
      }
      case 'exec':
        this.folderOf(key);
        return { tool: 'exec', output: await this.adapterOf(key).exec(key, command.input) };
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
  private async start(projectId: string, options: StartOptions, requested: StartMode = 'start'): Promise<void> {
    const slot = this.workspaces.get(projectId);
    const config = this.startable(projectId, options);
    const chosen = await this.chosen(projectId, options, config);
    if (slot !== this.workspaces.get(projectId)) return;
    const shown = this.shown.get(projectId);
    const mode = effectiveStartMode(requested, slot, options, shown, chosen);
    if (mode === null) return;
    const { adapter, target } = chosen;
    const previous = adapterToStop(shown, adapter, mode);
    if (previous) await this.stop(projectId, previous, adapter);
    const startedCommit = await this.commitOf(projectId, adapter, target);
    await this.bindLoopback(projectId, adapter);
    // Hand-off can remove the workspace while its checkout or proxy port is being prepared.
    if (slot !== this.workspaces.get(projectId)) {
      if (!this.workspaces.has(projectId)) this.loopback.release(projectId);
      return;
    }
    const before = this.beforeStart(projectId);
    this.cancelReadyPoll(projectId);
    this.nextTurn(projectId);
    const number = ++this.startCount;
    const now = this.options.now();
    this.shown.set(projectId, { adapter, target, live: true, startedAt: this.nextStartedAt(projectId, now), startedCommit });
    this.sourceNoticed.delete(projectId);
    this.starting.set(projectId, number);
    this.save(projectId, { state: 'starting', url: null, lastActiveAt: now });
    let started: AdapterStatus;
    try {
      started = await adapter.start(projectId, this.requestOf(projectId, config, target, options, mode));
    } catch (error) {
      if (this.ownsStart(projectId, number)) this.startFailed(projectId, error, before);
      throw error;
    }
    if (this.ownsStart(projectId, number)) this.record(projectId, started);
  }

  /** What `config` is run with: in the target's folder (else the project's own), with the arguments and rebuild a start asked for. */
  private requestOf(projectId: string, config: PreviewConfig, target: PreviewTarget | null, options: StartOptions, mode: StartMode): PreviewStart {
    return {
      config, folder: this.checkoutOf(projectId, target), target,
      ...(options.args === undefined ? {} : { args: options.args }), ...(mode === 'rebuild' ? { rebuild: true } : {}),
    };
  }

  /** What a refused start puts back: the preview as it stands now, once anything the start replaces is stopped. */
  private beforeStart(projectId: string): Before {
    const row = this.activity(projectId);
    return { shown: this.shown.get(projectId), lastActiveAt: row?.lastActiveAt ?? null, state: row?.state ?? 'stopped', url: row?.url ?? null };
  }

  /**
   * Ends the start `number` under way and answers whether it still owns the preview's state: a stop or a newer start
   * that overtook it has taken it over, and the older start then records nothing.
   */
  private ownsStart(projectId: string, number: number): boolean {
    if (this.starting.get(projectId) !== number) return false;
    this.starting.delete(projectId);
    return true;
  }

  /**
   * Records a start that threw. One the adapter refused (an invalid config, a missing worktree, a busy preview) ran
   * nothing, so the preview goes back to `before` untouched and nobody is told it is unhealthy; only a start that ran
   * and failed is recorded `failed`.
   */
  private startFailed(projectId: string, error: unknown, before: Before): void {
    if (error instanceof PreviewError && error.code !== 'failed') {
      if (before.shown) this.shown.set(projectId, before.shown);
      else this.shown.delete(projectId);
      if (!isActive(before.state)) this.loopback.release(projectId);
      this.save(projectId, { state: before.state, url: before.url, lastActiveAt: before.lastActiveAt }, null);
      if (before.state === 'starting') this.awaitReady(projectId);
      return;
    }
    this.loopback.release(projectId);
    const shown = this.shown.get(projectId);
    if (shown) this.shown.set(projectId, { ...shown, live: false });
    this.save(projectId, { state: 'failed' }, reasonOf(error));
  }

  /** The config a start runs, refused when none is saved or `options` ask for what its kind does not take. */
  private startable(projectId: string, options: StartOptions): PreviewConfig {
    const config = this.row(projectId)?.config;
    if (!config) throw new PreviewError('invalid', 'Nothing is configured to run for this project');
    if (options.args !== undefined && config.kind !== 'console') throw new PreviewError('invalid', 'Only a console preview runs with arguments');
    // A numeric port is reserved for the main checkout. Workspace services receive their own $PORT.
    if (options.sessionId && config.kind === 'web-process') {
      return { ...config, services: config.services.map((service) => ({ ...service, port: 'auto' as const })) };
    }
    return config;
  }

  /** The adapter `config` runs on and the target a start asks for, else the one last used there; refused when that adapter cannot run that target. */
  private async chosen(projectId: string, options: StartOptions, config: PreviewConfig): Promise<Pick<Shown, 'adapter' | 'target'>> {
    const previous = this.shown.get(projectId);
    const adapter = this.adapterOfKind(config.kind);
    const moving = previous !== undefined && previous.adapter !== adapter;
    const target = options.target === undefined ? (moving ? null : await this.lastTarget(projectId, previous?.target ?? null)) : await this.targetOf(projectId, options.target);
    if (options.sessionId && options.target && target === null) throw new PreviewError('invalid', 'Choose a worktree other than the main checkout');
    if (target !== null && !adapter.capabilities.worktrees) {
      throw new PreviewError('invalid', `A ${adapter.kind} preview runs the project's own checkout, not another branch or worktree`);
    }
    return { adapter, target };
  }

  /** Stops the preview on `adapter`, by default the one it runs on; `restarting` keeps its proxy port, which the start that follows reuses. */
  private async stop(projectId: string, adapter = this.adapterOf(projectId), replacement?: ServedAdapter): Promise<void> {
    const restarting = replacement?.capabilities.httpProxy === true;
    const shown = this.shown.get(projectId);
    // a start under way is stopped with it: its own outcome is no longer recorded
    this.starting.delete(projectId);
    this.cancelReadyPoll(projectId);
    this.nextTurn(projectId);
    // a restart keeps the browser: it reopens on the same origin, and the owner stays logged in
    const closing = restarting ? undefined : this.closeBrowser(projectId);
    const stopped = await adapter.stop(projectId);
    await closing;
    // a start begun while the adapter stopped is newer than this stop, and its state is the one to keep
    if (this.shown.get(projectId) !== shown) return;
    this.record(projectId, stopped, restarting);
    if (shown) this.shown.set(projectId, { ...shown, live: false });
    this.sourceNoticed.delete(projectId);
    this.visited.delete(projectId);
    if (!replacement && this.workspaces.has(projectId)) this.forget(projectId);
  }

  /**
   * The adapter the preview was last started with while it may have something running (also once part of it failed:
   * the rest still runs), else the one its saved config runs on, so a config saved after a stop is never sent to the
   * adapter of the one before.
   */
  private adapterOf(projectId: string): ServedAdapter {
    const shown = this.shown.get(projectId);
    const row = this.activity(projectId);
    if (shown?.live && (row?.state ?? 'stopped') !== 'stopped') return shown.adapter;
    return this.adapterOfKind(kindOf(row?.config ?? null));
  }

  private adapterOfKind(kind: PreviewAdapterKind): ServedAdapter {
    const adapter = this.adapters.get(kind);
    if (!adapter) throw new PreviewError('invalid', `No ${kind} preview adapter is registered`);
    return adapter;
  }

  /** The target last previewed, or null (the project's own checkout) once its worktree is gone, so a plain start never fails on a stale folder. */
  private async lastTarget(projectId: string, last: PreviewTarget | null): Promise<PreviewTarget | null> {
    if (last === null) return null;
    return (await findListedPath(await this.options.targets(this.folderOf(projectId)), last.path)) === undefined ? null : last;
  }

  /** The asked-for target as one of the project's own worktrees (null: its own checkout); any other folder is refused. */
  private async targetOf(projectId: string, asked: PreviewTarget | null): Promise<PreviewTarget | null> {
    if (asked === null) return null;
    const targets = await this.options.targets(this.folderOf(projectId));
    const found = await findListedPath(targets, asked.path);
    if (found === undefined) throw new PreviewError('notFound', `${asked.path} is not a worktree of this project`);
    return found === targets[0] ? null : found;
  }

  /** The folder a preview on `target` runs in: the worktree's, else the project's own checkout. */
  private checkoutOf(projectId: string, target: PreviewTarget | null): string {
    return target?.path ?? this.folderOf(projectId);
  }

  private folderOf(projectId: string): string {
    const project = this.options.store.projects.get(slotOf(projectId).projectId);
    if (!project) throw new PreviewError('notFound', `No project ${projectId}`);
    return project.path;
  }

  /** Proxies to a started preview; one with no row (no such project) or not started is refused without asking the sidecar. */
  private async proxy(projectId: string, req: IncomingMessage, res: ServerResponse, path: string, mount: string, relayOrigins: readonly string[]): Promise<void> {
    const reached = await this.reach(projectId);
    if ('status' in reached) return this.refuse(projectId, req, res, reached);
    if (req.method === 'POST' && path.split('?')[0] === BRIDGE_ANNOTATE_PATH) return this.annotated(projectId, req, res, reached.devBridge);
    const unreachable = (error: string): void => this.refuse(projectId, req, res, { status: 502, error, state: 'failed' });
    await forward(req, res, reached.upstream, path, { devBridge: reached.devBridge, mount, relayOrigins, unreachable });
  }

  /** Answers the Dev Bridge's own annotate POST, which only a preview with the bridge on (and a manager given a sink for it) serves. */
  private annotated(projectId: string, req: IncomingMessage, res: ServerResponse, devBridge: boolean): Promise<void> {
    const { annotate } = this.options;
    if (!devBridge || annotate === undefined) return Promise.resolve(json(res, 404, { error: 'Not found' }));
    const slot = slotOf(projectId);
    return serveAnnotate(slot.projectId, req, res, (_, input) => {
      const { sessionId: _ignored, ...annotation } = input;
      return annotate(slot.projectId, slot.sessionId ? { ...annotation, sessionId: slot.sessionId } : annotation);
    }, this.annotations, this.enricher(projectId));
  }

  /** What an annotation gains from the Preview Browser: the tab that sent it, by its nonce, adds its screenshot and errors; none without a browser. */
  private enricher(slotKey: string): Enrich | undefined {
    const { browser } = this.options;
    if (browser === undefined) return undefined;
    return async (_, input, nonce) => {
      const capture = nonce === undefined ? null : await browser.captureForAnnotation(slotKey, nonce);
      return capture === null ? input : annotationWithCapture(input, capture);
    };
  }

  /** Answers a preview that cannot be shown: a browser's page request gets the placeholder page, anything else the JSON error. */
  private refuse(projectId: string, req: IncomingMessage, res: ServerResponse, { status, error, state }: { status: number; error: string; state: Status['state'] }): void {
    if (!wantsHtml(req.method, req.headers.accept)) return json(res, status, { error });
    const page = placeholderPage({ name: this.options.store.projects.get(slotOf(projectId).projectId)?.name ?? null, state, message: error });
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(page);
  }

  /** Where a started preview answers, and whether it opted into the Dev Bridge, counting this as a visit; else why it cannot be reached. */
  private async reach(projectId: string): Promise<{ upstream: string; devBridge: boolean } | { status: number; error: string; state: Status['state'] }> {
    const row = this.activity(projectId);
    if (!row || !isActive(row.state)) return notRunning(row?.state ?? 'stopped');
    let upstream: string | null;
    try {
      upstream = await this.adapterOf(projectId).upstream(projectId);
      if (upstream !== null) this.touch(projectId, row.lastActiveAt);
    } catch (error) {
      return { status: 502, error: `The preview could not be reached: ${replyErrorOf(error).message}`, state: 'failed' };
    }
    if (upstream === null) return notRunning(row.state);
    const { config } = row;
    return { upstream, devBridge: (config?.kind === 'web-process' || config?.kind === 'web-compose') && config.devBridge === true };
  }

  /** Marks the preview visited: always in memory, in `global.db` once its last write is `touchEveryMs` old. */
  private touch(projectId: string, written: number | null): void {
    const now = this.options.now();
    this.visited.set(projectId, now);
    if (now - (written ?? -Infinity) >= this.touchEveryMs) this.save(projectId, { lastActiveAt: now });
  }

  /** The project a `preview-<label>.<domain>` host is for: the one whose slug is the label, else the one the label names by ID (also one not registered, so it is told it is not running). */
  private slotOfHost(host: string | undefined): string | null {
    if (this.hostSuffix === null || host === undefined) return null;
    const name = host.toLowerCase().replace(/:\d+$/, '');
    if (!name.endsWith(this.hostSuffix)) return null;
    const label = name.slice(0, -this.hostSuffix.length);
    const slug = label.slice(PREVIEW_HOST_PREFIX.length);
    if (!label.startsWith(PREVIEW_HOST_PREFIX) || slug === '' || !isDnsLabel(label)) return null;
    const match = parsePreviewHostLabel(label, this.options.store.projects.list());
    if (!match) return slug;
    if (!match.shortSession) return match.projectId;
    const matches = this.byHost.get(previewSlotKey(match.projectId, match.shortSession));
    return matches?.size === 1 ? matches.values().next().value! : slug;
  }

  /** Notes `host` as one Relay's own pages are served at when it is the domain or one label under it, never a preview's. */
  private noteRelayHost(host: string | undefined): void {
    if (this.hostSuffix === null || host === undefined) return;
    const name = host.toLowerCase().replace(/:\d+$/, '');
    const before = this.hostNames().relayHost;
    if (`.${name}` === this.hostSuffix) this.servedAtDomain = true;
    else if (this.isSiblingHost(name, this.hostSuffix) && this.relayHosts.size < MAX_RELAY_HOSTS) this.relayHosts.add(name);
    if (this.hostNames().relayHost !== before) this.options.onHostsChanged?.();
  }

  /** Whether `name` is one label under the domain that is not a preview's. */
  private isSiblingHost(name: string, suffix: string): boolean {
    const label = name.slice(0, -suffix.length);
    return name.endsWith(suffix) && !label.startsWith(PREVIEW_HOST_PREFIX) && isDnsLabel(label);
  }

  private indexWorkspace(key: string, active: boolean): void {
    const { projectId, sessionId } = slotOf(key);
    if (!sessionId) return;
    const prefix = hostIndexKey(projectId, sessionId);
    const slots = this.byHost.get(prefix) ?? new Set<string>();
    if (active === slots.has(key)) return;
    if (active) slots.add(key);
    else slots.delete(key);
    if (slots.size) this.byHost.set(prefix, slots);
    else this.byHost.delete(prefix);
    // Other slots' advertised URLs change when a collision appears or clears.
    if (slots.size === (active ? 2 : 1)) {
      for (const other of slots) if (other !== key) this.options.onSourceChanged?.(other);
    }
  }

  /** The project and path an upgrade is for: its preview host's, else the one named in a `/preview/<project>/…` path. */
  private upgradeOf(req: IncomingMessage): { slotKey: string; path: string } | null {
    const url = req.url ?? '/';
    const slotKey = this.slotOfHost(req.headers.host);
    if (slotKey !== null) return { slotKey, path: url };
    return pathRouteOf(url);
  }

  /**
   * The preview's own origin: a host under the domain when its project's slug (else its ID) makes a DNS label there,
   * else (with no domain) its loopback proxy port when it holds one, else its path on this server.
   */
  private urlOf(projectId: string): string {
    if (this.hostSuffix !== null) {
      const slot = slotOf(projectId);
      const projects = this.options.store.projects.list();
      const domain = this.hostSuffix.slice(1);
      const hosted = slot.sessionId
        ? workspacePreviewHostUrl(projects, slot.projectId, slot.sessionId, domain)
        : previewHostUrl(projects, slot.projectId, domain);
      if (slot.sessionId) {
        const matches = this.byHost.get(hostIndexKey(slot.projectId, slot.sessionId));
        if (matches && (matches.size > 1 || !matches.has(projectId))) return mountOf(projectId) + '/';
      }
      if (hosted !== null) return hosted;
    } else {
      const port = this.loopback.portOf(projectId);
      if (port !== null) return `http://127.0.0.1:${port}/`;
    }
    return `${mountOf(projectId)}/`;
  }

  /** Where the Preview Browser (on this machine) opens the preview: its loopback proxy port, else its path on Relay's own loopback address, else its host under the domain. */
  private browserUrlOf(projectId: string): string {
    const port = this.loopback.portOf(projectId);
    if (port !== null) return `http://127.0.0.1:${port}/`;
    // a project whose label is no DNS name has only a path (relative) under the domain, which the browser cannot open
    const hosted = this.network.previewDomain === null ? null : this.urlOf(projectId);
    if (hosted !== null && /^https?:\/\//.test(hosted)) return hosted;
    const host = this.network.bindHost === '::1' ? '[::1]' : '127.0.0.1';
    return `http://${host}:${this.network.relayPort}${mountOf(projectId)}/`;
  }

  /** Where the preview is shown: its own origin when the adapter's page is proxied, else the address the adapter reports (if any). */
  private addressOf(adapter: PreviewAdapter | undefined, projectId: string, reported: string | null | undefined): string | null {
    return adapter?.capabilities.httpProxy === false ? (reported ?? null) : this.urlOf(projectId);
  }

  /** Records what an adapter left; a preview no longer running gives up its proxy port, unless `keepPort` (a restart reuses it). */
  private record(projectId: string, status: AdapterStatus, keepPort = false): void {
    if (!isActive(status.state) && !keepPort) this.loopback.release(projectId);
    this.save(projectId, { state: status.state, url: status.url ?? null }, failureOf(status));
    if (status.state === 'starting') this.awaitReady(projectId);
  }

  // Only the main preview persists activity. All slots use the project's current saved recipe.
  private activity(key: string) {
    const { projectId, sessionId } = slotOf(key);
    const main = this.options.store.previews.get(projectId);
    if (!sessionId) return main;
    const activity = this.workspaces.get(key) ?? { state: 'stopped' as const, pinned: false, lastActiveAt: null, url: null };
    return { ...activity, config: main?.config ?? null };
  }

  /** The project's preview row; a project that does not exist is refused. */
  private row(projectId: string) {
    this.folderOf(projectId);
    return this.activity(projectId);
  }

  private countWrite(projectId: string): void {
    this.stateWrites.set(projectId, (this.stateWrites.get(projectId) ?? 0) + 1);
  }

  /** The address recorded for a preview: none unless it runs, else that of the adapter it was started with (or its config's). */
  private rowUrl(projectId: string, next: { state: Status['state']; config: PreviewConfig | null }, reported: string | null | undefined): string | null {
    if (!isActive(next.state)) return null;
    return this.addressOf(this.shown.get(projectId)?.adapter ?? this.adapters.get(kindOf(next.config)), projectId, reported);
  }

  private saveWorkspace(key: string, activity: Activity, change: Partial<Activity>): void {
    const before = this.workspaces.get(key);
    if (!isActive(activity.state)) activity.lastActiveAt = this.options.now();
    const urlChanged = before?.url !== activity.url;
    if (before) Object.assign(before, activity);
    else this.workspaces.set(key, activity);
    if (change.state !== undefined || change.pinned !== undefined || urlChanged) this.options.onSourceChanged?.(key);
  }

  /** Writes the change to the preview's row; `failure` is why, when the change turns a starting or running preview `failed`. */
  private save(
    projectId: string,
    change: { state?: Status['state']; pinned?: boolean; config?: PreviewConfig; lastActiveAt?: number | null; url?: string | null },
    failure: string | null = 'The preview failed',
  ): void {
    const fresh = { state: 'stopped', pinned: false, config: null, lastActiveAt: null } as const;
    const before = this.activity(projectId);
    const next = { ...fresh, ...before, ...change };
    const running = isActive(next.state);
    // a started preview always has an activity time, or idle auto-stop could never match it
    const lastActiveAt = next.lastActiveAt ?? (running ? this.options.now() : null);
    if (change.state !== undefined) {
      this.countWrite(projectId);
      this.indexWorkspace(projectId, running);
    }
    const url = this.rowUrl(projectId, next, change.url === undefined ? before?.url : change.url);
    if (slotOf(projectId).sessionId) {
      this.saveWorkspace(projectId, { state: next.state, pinned: next.pinned, lastActiveAt, url }, change);
      return;
    }
    const detail = this.options.store.previews.save({ ...next, projectId, lastActiveAt, url },
      change.state === 'failed' && failure !== null ? { occurredAt: this.options.now(), detail: failure } : null);
    if (detail !== undefined) this.options.onUnhealthy?.(projectId, detail);
  }
}

/** The ports a web-process config's services name, which a preview proxy never takes. */
const pinnedPorts = (config: PreviewConfig | null): number[] =>
  config?.kind === 'web-process' ? config.services.flatMap((service) => (typeof service.port === 'number' ? [service.port] : [])) : [];

/** What is kept of a failure: its sentence, followed by the raw text behind it when it has one. */
const reasonOf = (error: unknown): string =>
  error instanceof Error ? withDetails(error.message, error instanceof CodedError ? error.problem?.detail : undefined) : String(error);

/** A preview with no upstream to forward to yet: one still starting says so, so its placeholder can reload until it answers. */
const notRunning = (state: Status['state']): { status: number; error: string; state: Status['state'] } =>
  ({ status: 503, error: state === 'starting' ? 'This preview is starting' : 'This preview is not running', state });

/** Why a preview is failed: what the adapter said, else the services it read as failed, else a plain statement. */
const failureOf = ({ lastError, services }: AdapterStatus): string => {
  if (lastError) return lastError;
  const failed = services.filter((service) => service.state === 'failed').map((service) => service.name);
  return failed.length === 0 ? 'The preview failed' : `${failed.join(', ')} failed`;
};

/** The origin of `url`; the text itself when it is not an absolute address. */
const originOf = (url: string): string => (URL.canParse(url) ? new URL(url).origin : url);

const isActive = (state: Status['state']): boolean => state === 'starting' || state === 'running';

/** When this live run started: the adapter's own timestamp when it tracks runs, else the manager's start timestamp once no longer starting. */
function startedAtOf(status: AdapterStatus, shown: Shown | undefined, adapter: ServedAdapter, state: Status['state']): number | undefined {
  if (status.startedAt != null) return status.startedAt;
  return shown?.adapter === adapter && shown.live && state !== 'stopped' && state !== 'starting' ? shown.startedAt : undefined;
}

function mountOf(key: string): string {
  const { projectId, sessionId } = slotOf(key);
  return PATH_PREFIX + encodeURIComponent(projectId) + (sessionId ? '/w/' + sessionId : '');
}

/**
 * The project named in a `/preview/<project>/<path>` URL and the path inside it, or null for a URL outside the prefix
 * or with a malformed name. Only the pathname is searched for the name's end, so a `/` in the query is never taken for it.
 */
function pathRouteOf(url: string): { slotKey: string; path: string } | null {
  if (!url.startsWith(PATH_PREFIX)) return null;
  const query = url.indexOf('?');
  const pathname = query === -1 ? url : url.slice(0, query);
  const rest = pathname.indexOf('/', PATH_PREFIX.length);
  if (rest === -1) return null;
  try {
    const projectId = decodeURIComponent(url.slice(PATH_PREFIX.length, rest));
    if (!projectId || projectId.includes(':')) return null;
    const suffix = pathname.slice(rest);
    if (!suffix.startsWith('/w/')) return { slotKey: projectId, path: url.slice(rest) };
    const end = suffix.indexOf('/', 3);
    const sessionId = suffix.slice(3, end < 0 ? undefined : end);
    if (!isId('session', sessionId)) return { slotKey: projectId, path: url.slice(rest) };
    return { slotKey: previewSlotKey(projectId, sessionId), path: end < 0 ? '/' + url.slice(pathname.length) : url.slice(rest + end) };
  } catch {
    return null;
  }
}
