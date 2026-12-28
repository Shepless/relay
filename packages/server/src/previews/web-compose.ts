// The v3.0 Web/Compose preview adapter, in one of two modes. Sidecar mode asks every Compose and `preview` `exec`
// operation of the `relay-docker` sidecar (the only holder of the Docker socket) over its token-authenticated HTTP API;
// local mode, for native installs with Docker, runs them directly through `LocalComposeBackend`, which reuses the
// sidecar's own vetting. Either way every container reported is checked to be this project's own preview container
// before it is shown or used.
import { ADAPTER_CAPABILITIES, type PreviewAdapter, type PreviewStart, type RpcOutput } from '@relay-v3/contract';
import { problemArgs } from '../ws/project-served';
import { dockerProblemArgs, refusalCodeOf } from './docker-problem';
import { PreviewError } from './errors';
import type { LocalComposeBackend } from './local-compose';
import { snapshotPage } from './snapshot';

type Adapter = PreviewAdapter;
type Status = Awaited<ReturnType<Adapter['status']>>;
type RunState = RpcOutput<'preview.status'>['state'];
type ExecRequest = Parameters<Adapter['exec']>[1];
type LogsQuery = Parameters<Adapter['logs']>[1];
type SnapshotRequest = Parameters<Adapter['snapshot']>[1];

/** One container as the sidecar lists it, with the labels it was started under. */
interface SidecarContainer {
  readonly id: string;
  readonly service: string;
  /** The `relay.preview.project` label: which project's preview started it. */
  readonly project: string;
  /** Whether it carries the `relay.preview` label at all: a container outside the previews is never shown or reached. */
  readonly preview: boolean;
  readonly state: RunState;
}

/** The sidecar's view of one project's preview: its state, the address its web service answers on, and its containers. */
interface SidecarPreview {
  readonly state: RunState;
  readonly upstream: string | null;
  readonly containers: readonly SidecarContainer[];
}

const RUN_STATES: readonly string[] = ['stopped', 'starting', 'running', 'failed'];
const CONTAINER_ID = /^[a-f0-9]{12,64}$/;
// Each timeout sits above `relay-docker`'s own Docker command limit (`CMD_MS`, `EXEC_MS`, `UP_MS`) so normal sidecar
// errors surface cleanly while a wedged sidecar or Docker daemon never hangs the server forever.
const READ_TIMEOUT_MS = 45_000;
const EXEC_TIMEOUT_MS = 135_000;
const LIFECYCLE_TIMEOUT_MS = 315_000;

/** The sidecar's base URL (e.g. `http://127.0.0.1:4179`) and the `X-Docker-Token` it requires. */
export interface SidecarOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly timeouts?: {
    readonly readMs?: number;
    readonly execMs?: number;
    readonly lifecycleMs?: number;
  };
}

/** Runs Compose directly on this host (no sidecar) through a `LocalComposeBackend`. */
export interface LocalOptions {
  readonly mode: 'local';
  readonly backend: LocalComposeBackend;
}

/** The sidecar's call timeouts, each defaulting to its limit above `relay-docker`'s own (unused in local mode). */
function resolveTimeouts(timeouts: SidecarOptions['timeouts']): { readonly readMs: number; readonly execMs: number; readonly lifecycleMs: number } {
  return {
    readMs: timeouts?.readMs ?? READ_TIMEOUT_MS,
    execMs: timeouts?.execMs ?? EXEC_TIMEOUT_MS,
    lifecycleMs: timeouts?.lifecycleMs ?? LIFECYCLE_TIMEOUT_MS,
  };
}

/**
 * A Web/Compose preview of each project, run by the sidecar or, in local mode, directly by Docker on this host. It remembers each running preview's upstream so the
 * proxy reaches it without a sidecar call per request; any answer from the sidecar refreshes it.
 */
export class WebComposeAdapter implements PreviewAdapter {
  readonly kind = 'web-compose';
  readonly surface = ADAPTER_CAPABILITIES['web-compose'].surface;
  readonly capabilities: PreviewAdapter['capabilities'] = ADAPTER_CAPABILITIES['web-compose'].capabilities;
  private readonly upstreams = new Map<string, string>();

  private readonly baseUrl: string;
  private readonly timeouts: { readonly readMs: number; readonly execMs: number; readonly lifecycleMs: number };
  private readonly sidecar: SidecarOptions | null;
  private readonly local: LocalComposeBackend | null;

  constructor(options: SidecarOptions | LocalOptions) {
    this.local = 'mode' in options ? options.backend : null;
    this.sidecar = 'mode' in options ? null : options;
    this.baseUrl = this.sidecar?.baseUrl.replace(/\/+$/, '') ?? '';
    this.timeouts = resolveTimeouts(this.sidecar?.timeouts);
  }

  /** Where the project's running preview answers, or null when it is not running. */
  async upstream(projectId: string): Promise<string | null> {
    if (this.upstreams.has(projectId)) return this.upstreams.get(projectId) ?? null;
    await this.status(projectId);
    return this.upstreams.get(projectId) ?? null;
  }

  /**
   * Asks the sidecar to start the config's Compose file, which it alone reads and vets inside the project's checkout, or
   * inside the worktree `folder` when a branch other than the project's own is shown (the sidecar checks it is one).
   */
  async start(projectId: string, { config, folder, target, rebuild }: PreviewStart): Promise<Status> {
    if (config.kind !== 'web-compose') throw new PreviewError('invalid', `A web-compose preview cannot run a ${config.kind} config`);
    const body = { composeFile: config.composeFile, primaryService: config.primaryService, ...(target === null ? {} : { folder }), rebuild: rebuild === true };
    return this.shown(projectId, await (this.local ? this.local.start(projectId, body) : this.call('POST', projectId, '/start', this.timeouts.lifecycleMs, body)));
  }

  /** Restarts one service, only once that service is proved to be this project's preview container. */
  async restartService(projectId: string, service: string): Promise<Status> {
    const found = await this.container(projectId, service);
    const answer = this.local ? await this.local.restartService(projectId, found.service) : await this.call('POST', projectId, '/restart-service', this.timeouts.lifecycleMs, { service: found.service });
    return this.shown(projectId, answer);
  }

  async stop(projectId: string): Promise<Status> {
    return this.shown(projectId, await (this.local ? this.local.stop(projectId) : this.call('POST', projectId, '/stop', this.timeouts.lifecycleMs)));
  }

  /**
   * The preview as the sidecar reports it. A sidecar with no preview routes (v2's `relay-updater` answers them 404) has
   * no preview of this project running: it is `stopped`, with no services.
   */
  async status(projectId: string): Promise<Status> {
    try {
      return this.shown(projectId, await this.read(projectId));
    } catch (error) {
      if (!(error instanceof PreviewError && error.code === 'notFound')) throw error;
      this.upstreams.delete(projectId);
      return { state: 'stopped', services: [] };
    }
  }

  async refresh(projectId: string): Promise<Status> {
    return this.shown(projectId, await (this.local ? this.local.refresh(projectId) : this.call('POST', projectId, '/refresh', this.timeouts.lifecycleMs)));
  }

  async logs(projectId: string, query: LogsQuery): Promise<{ lines: string[] }> {
    const service = query.service === undefined ? undefined : (await this.container(projectId, query.service)).service;
    if (this.local) return this.local.logs(projectId, service ?? null, query.lines ?? 200);
    const params = new URLSearchParams();
    if (service !== undefined) params.set('service', service);
    if (query.lines !== undefined) params.set('lines', String(query.lines));
    const answer = await this.call('GET', projectId, `/logs?${params}`, this.timeouts.readMs);
    const lines = (answer as { lines?: unknown } | null)?.lines;
    if (!Array.isArray(lines) || !lines.every((line) => typeof line === 'string')) throw sidecarBroke('logs');
    return { lines };
  }

  async snapshot(projectId: string, request: SnapshotRequest): Promise<{ url: string; snapshot: string }> {
    return snapshotPage(await this.upstream(projectId), request.path);
  }

  /** Runs `command` in the service's container, only once that container is proved to be this project's preview. */
  async exec(projectId: string, request: ExecRequest): Promise<{ exitCode: number; output: string }> {
    const container = await this.container(projectId, request.service);
    const answer = (await (this.local ? this.local.exec(projectId, container.id, request.command) : this.call('POST', projectId, '/exec', this.timeouts.execMs, { containerId: container.id, command: request.command }))) as { exitCode?: unknown; output?: unknown } | null;
    if (!Number.isInteger(answer?.exitCode) || typeof answer?.output !== 'string') throw sidecarBroke('exec');
    return { exitCode: answer.exitCode as number, output: answer.output };
  }

  /** The service's container, refused unless it is a preview container of this very project. */
  private async container(projectId: string, service: string): Promise<SidecarContainer> {
    const preview = parsePreview(await this.read(projectId));
    const found = preview.containers.find((container) => container.service === service);
    if (!found) throw new PreviewError('notFound', `The preview has no service ${service}`);
    if (!found.preview) throw new PreviewError('invalid', `${service} is not a preview container`);
    if (found.project !== projectId) throw new PreviewError('invalid', `${service} belongs to another project's preview`);
    return found;
  }

  private read(projectId: string): Promise<unknown> {
    return this.local ? this.local.status(projectId) : this.call('GET', projectId, '', this.timeouts.readMs);
  }

  /** The sidecar's answer as the preview's status, with only this project's own preview containers as its services. */
  private shown(projectId: string, answer: unknown): Status {
    const preview = parsePreview(answer);
    if (preview.state === 'running' && preview.upstream !== null) this.upstreams.set(projectId, preview.upstream);
    else this.upstreams.delete(projectId);
    const services = preview.containers
      .filter((container) => container.preview && container.project === projectId)
      .map((container) => ({ name: container.service, state: container.state }));
    return { state: preview.state, services };
  }

  private async call(method: 'GET' | 'POST', projectId: string, path: string, timeoutMs: number, body?: object): Promise<unknown> {
    const url = `${this.baseUrl}/previews/${encodeURIComponent(projectId)}${path}`;
    const headers: Record<string, string> = { 'x-docker-token': this.sidecar?.token ?? '' };
    if (body) headers['content-type'] = 'application/json';
    let answer: Response;
    let text: string;
    try {
      answer = await fetch(url, { method, headers, ...(body && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(timeoutMs) });
      text = await answer.text();
    } catch (error) {
      throw new PreviewError('failed', ...problemArgs('docker_helper_unresponsive', undefined, message(error)));
    }
    if (!answer.ok) throw refused(answer.status, text);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw sidecarBroke(path || 'status');
    }
  }
}

function parsePreview(value: unknown): SidecarPreview {
  const preview = value as Partial<SidecarPreview> | null;
  const upstream = preview?.upstream;
  if (!preview || !isState(preview.state) || (upstream !== null && typeof upstream !== 'string') || !Array.isArray(preview.containers)) {
    throw sidecarBroke('status');
  }
  if (!preview.containers.every(isContainer)) throw sidecarBroke('status');
  return { state: preview.state, upstream: upstream ?? null, containers: preview.containers };
}

function isContainer(value: unknown): value is SidecarContainer {
  const container = value as Partial<SidecarContainer> | null;
  return (
    typeof container?.id === 'string' &&
    CONTAINER_ID.test(container.id) &&
    typeof container.service === 'string' &&
    typeof container.project === 'string' &&
    typeof container.preview === 'boolean' &&
    isState(container.state)
  );
}

const isState = (value: unknown): value is RunState => typeof value === 'string' && RUN_STATES.includes(value);

const sidecarBroke = (what: string): PreviewError =>
  new PreviewError('failed', ...problemArgs('docker_helper_failed', undefined, `relay-docker answered ${what} outside its contract`));

/** The sidecar's refusal: what it refuses on purpose in its own words, a rejected token, or what Docker said about the Compose project. */
function refused(status: number, body: string): PreviewError {
  const raw = `relay-docker refused: ${status} ${body}`;
  const code = refusalCodeOf(status);
  const said = saidIn(body);
  if (code !== 'failed' && said !== null) return new PreviewError(code, said);
  if (status === 401) return new PreviewError(code, ...problemArgs('docker_helper_not_set_up', undefined, raw));
  return new PreviewError(code, ...dockerProblemArgs(new Error(raw), 'preview_compose_failed'));
}

/** The `message` of a sidecar's JSON answer, or null when it carries none. */
function saidIn(body: string): string | null {
  try {
    const said = (JSON.parse(body) as { message?: unknown } | null)?.message;
    return typeof said === 'string' && said !== '' ? said : null;
  } catch {
    return null;
  }
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
