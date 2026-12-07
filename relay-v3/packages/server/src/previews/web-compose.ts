// The v3.0 Web/Compose preview adapter. The server never touches Docker: every Compose and `preview_exec` operation is
// asked of the `relay-updater` sidecar (the only holder of the Docker socket) over its token-authenticated HTTP API,
// and every container it reports is checked to be this project's own preview container before it is shown or used.
import type { PreviewAdapter, RpcOutput } from '@relay-v3/contract';
import { PreviewError } from './errors';

type Status = RpcOutput<'preview.status'>;
type RunState = Status['state'];
type Adapter = PreviewAdapter;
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
/** The most page text a snapshot hands an agent. */
const SNAPSHOT_CHARS = 32_000;

/** The sidecar's base URL (e.g. `http://127.0.0.1:4179`) and the `X-Updater-Token` it requires. */
export interface SidecarOptions {
  readonly baseUrl: string;
  readonly token: string;
}

/**
 * A Web/Compose preview of each project, run by the sidecar. It remembers each running preview's upstream so the
 * proxy reaches it without a sidecar call per request; any answer from the sidecar refreshes it.
 */
export class WebComposeAdapter implements PreviewAdapter {
  private readonly upstreams = new Map<string, string>();

  private readonly baseUrl: string;

  constructor(private readonly sidecar: SidecarOptions) {
    this.baseUrl = sidecar.baseUrl.replace(/\/+$/, '');
  }

  /** Where the project's running preview answers, or null when it is not running. */
  async upstream(projectId: string): Promise<string | null> {
    if (this.upstreams.has(projectId)) return this.upstreams.get(projectId) ?? null;
    await this.status(projectId);
    return this.upstreams.get(projectId) ?? null;
  }

  async start(projectId: string, recipe: string): Promise<Status> {
    return this.shown(projectId, await this.call('POST', projectId, '/start', { recipe }));
  }

  async stop(projectId: string): Promise<Status> {
    return this.shown(projectId, await this.call('POST', projectId, '/stop'));
  }

  async status(projectId: string): Promise<Status> {
    return this.shown(projectId, await this.call('GET', projectId, ''));
  }

  async refresh(projectId: string): Promise<Status> {
    return this.shown(projectId, await this.call('POST', projectId, '/refresh'));
  }

  async logs(projectId: string, query: LogsQuery): Promise<{ lines: string[] }> {
    const params = new URLSearchParams();
    if (query.service !== undefined) params.set('service', (await this.container(projectId, query.service)).service);
    if (query.lines !== undefined) params.set('lines', String(query.lines));
    const answer = await this.call('GET', projectId, `/logs?${params}`);
    const lines = (answer as { lines?: unknown } | null)?.lines;
    if (!Array.isArray(lines) || !lines.every((line) => typeof line === 'string')) throw sidecarBroke('logs');
    return { lines };
  }

  async snapshot(projectId: string, request: SnapshotRequest): Promise<{ url: string; snapshot: string }> {
    const upstream = await this.upstream(projectId);
    if (upstream === null) throw new PreviewError('conflict', 'The preview is not running');
    const url = new URL(request.path ?? '/', upstream);
    if (url.origin !== new URL(upstream).origin) throw new PreviewError('invalid', 'The path must stay inside the preview');
    // a redirect is never followed: it could lead the server to another internal host
    const page = await fetch(url, { redirect: 'manual' }).catch((error: unknown) => {
      throw new PreviewError('failed', `The preview did not answer: ${message(error)}`);
    });
    if (page.status >= 300 && page.status < 400) {
      await page.body?.cancel();
      throw new PreviewError('invalid', `The page redirects to ${page.headers.get('location') ?? 'another address'}; snapshot that path instead`);
    }
    return { url: url.pathname + url.search, snapshot: pageText(await page.text()) };
  }

  /** Runs `command` in the service's container, only once that container is proved to be this project's preview. */
  async exec(projectId: string, request: ExecRequest): Promise<{ exitCode: number; output: string }> {
    const container = await this.container(projectId, request.service);
    const answer = (await this.call('POST', projectId, '/exec', { containerId: container.id, command: request.command })) as { exitCode?: unknown; output?: unknown } | null;
    if (!Number.isInteger(answer?.exitCode) || typeof answer?.output !== 'string') throw sidecarBroke('exec');
    return { exitCode: answer.exitCode as number, output: answer.output };
  }

  /** The service's container, refused unless it is a preview container of this very project. */
  private async container(projectId: string, service: string): Promise<SidecarContainer> {
    const preview = parsePreview(await this.call('GET', projectId, ''));
    const found = preview.containers.find((container) => container.service === service);
    if (!found) throw new PreviewError('notFound', `The preview has no service ${service}`);
    if (!found.preview) throw new PreviewError('invalid', `${service} is not a preview container`);
    if (found.project !== projectId) throw new PreviewError('invalid', `${service} belongs to another project's preview`);
    return found;
  }

  /** The sidecar's answer as the preview's status, with only this project's own preview containers as its services. */
  private shown(projectId: string, answer: unknown): Status {
    const preview = parsePreview(answer);
    if (preview.state === 'running' && preview.upstream !== null) this.upstreams.set(projectId, preview.upstream);
    else this.upstreams.delete(projectId);
    const services = preview.containers
      .filter((container) => container.preview && container.project === projectId)
      .map((container) => ({ name: container.service, state: container.state }));
    return { state: preview.state, url: null, pinned: false, services };
  }

  private async call(method: 'GET' | 'POST', projectId: string, path: string, body?: object): Promise<unknown> {
    const url = `${this.baseUrl}/previews/${encodeURIComponent(projectId)}${path}`;
    const headers: Record<string, string> = { 'x-updater-token': this.sidecar.token };
    if (body) headers['content-type'] = 'application/json';
    let answer: Response;
    try {
      answer = await fetch(url, { method, headers, ...(body && { body: JSON.stringify(body) }) });
    } catch (error) {
      throw new PreviewError('failed', `relay-updater could not be reached: ${message(error)}`);
    }
    const text = await answer.text();
    if (!answer.ok) throw new PreviewError(answer.status === 404 ? 'notFound' : 'failed', `relay-updater refused: ${answer.status} ${text}`);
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

const sidecarBroke = (what: string): PreviewError => new PreviewError('failed', `relay-updater answered ${what} outside its contract`);

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A page's readable text: scripts, styles and tags dropped, whitespace collapsed, cut to a size an agent can take. */
function pageText(html: string): string {
  return html
    .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SNAPSHOT_CHARS);
}
