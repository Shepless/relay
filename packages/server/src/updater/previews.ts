// Compose previews, run for the Relay server (which has no Docker socket). Every preview is its own Compose project,
// `relay-preview-<id>`, and every container in it is labelled `relay.preview=true` and `relay.preview.project=<id>`;
// `exec` and `restartService` reach a container only after Docker confirms both labels name the calling project.
// Only `node:*` modules here.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { must, type RunCommand } from './commands';
import { recipeFaults, type ResolvedRecipe } from './recipe';
import { checkoutOf, insideCheckout, Refusal, worktreeOf, type ProjectPath, type WorktreesRoot } from './workspace';

type RunState = 'stopped' | 'starting' | 'running' | 'failed';

/** One container as the server's `WebComposeAdapter` reads it. */
interface PreviewContainer {
  readonly id: string;
  readonly service: string;
  readonly project: string;
  readonly preview: boolean;
  readonly state: RunState;
}

interface Preview {
  readonly state: RunState;
  readonly upstream: string | null;
  readonly containers: readonly PreviewContainer[];
}

export interface PreviewDeps {
  readonly run: RunCommand;
  readonly projectPath: ProjectPath;
  /** Where Relay creates a project's worktrees; a folder outside it is never a worktree, whatever git lists. */
  readonly worktreesRoot: WorktreesRoot;
  /** The host the previews' published ports answer on, as the Relay server reaches them. */
  readonly host: string;
}

const LABEL = 'relay.preview';
const PROJECT_LABEL = 'relay.preview.project';
/** The service whose published port the preview is shown from; set on every container so it outlives restarts. */
const PRIMARY_LABEL = 'relay.preview.primary';
const CONTAINER_ID = /^[a-f0-9]{12,64}$/;
const SERVICE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const UP_MS = 300_000;
const CMD_MS = 30_000;
const EXEC_MS = 120_000;
const MAX_LOG_LINES = 2_000;

const composeName = (projectId: string): string => `relay-preview-${projectId.toLowerCase().replace(/[^a-z0-9_-]/g, '-')}`;

/** One `docker ps` row, each label asked of Docker by name: a joined label string cannot be split safely. */
const PS_FORMAT = `{${[
  '"id":{{json .ID}}',
  '"state":{{json .State}}',
  '"status":{{json .Status}}',
  '"ports":{{json .Ports}}',
  '"service":{{json (.Label "com.docker.compose.service")}}',
  `"preview":{{json (.Label "${LABEL}")}}`,
  `"project":{{json (.Label "${PROJECT_LABEL}")}}`,
  `"primary":{{json (.Label "${PRIMARY_LABEL}")}}`,
].join(',')}}`;

type PsRow = Readonly<Record<'id' | 'state' | 'status' | 'ports' | 'service' | 'preview' | 'project' | 'primary', string | undefined>>;

function stateOf(state: string, status: string): RunState {
  if (state === 'running') return 'running';
  if (state === 'created' || state === 'restarting') return 'starting';
  const exit = /Exited \((\d+)\)/.exec(status);
  return state === 'dead' || (exit !== null && exit[1] !== '0') ? 'failed' : 'stopped';
}

function overall(containers: readonly PreviewContainer[]): RunState {
  if (containers.length === 0) return 'stopped';
  if (containers.some((c) => c.state === 'failed')) return 'failed';
  if (containers.every((c) => c.state === 'running')) return 'running';
  return containers.some((c) => c.state !== 'stopped') ? 'starting' : 'stopped';
}

function containerOf(row: PsRow): PreviewContainer {
  return {
    id: row.id ?? '',
    service: row.service ?? '',
    project: row.project ?? '',
    preview: row.preview === 'true',
    state: stateOf(row.state ?? '', row.status ?? ''),
  };
}

/** What `POST /previews/:id/start` asks: a Compose file, and optionally a worktree to run it in, the service to show and a forced rebuild. */
export interface StartRequest {
  readonly composeFile?: unknown;
  readonly primaryService?: unknown;
  readonly folder?: unknown;
  readonly rebuild?: unknown;
}

const optional = <T>(value: unknown, type: 'string' | 'boolean', what: string): T | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== type) throw new Refusal(400, `${what} must be a ${type}`);
  return value as T;
};

export class Previews {
  constructor(private readonly deps: PreviewDeps) {}

  /**
   * Starts a Compose recipe (a file inside the checkout, or inside `folder`, one of the project's git worktrees),
   * refused when it reaches past that root. What starts is the recipe as vetted, with every service labelled as this
   * project's preview, not the file read again. `rebuild` also recreates containers whose image did not change.
   */
  async start(projectId: string, request: StartRequest): Promise<Preview> {
    if (typeof request.composeFile !== 'string') throw new Refusal(400, 'A Compose file is required');
    const primary = optional<string>(request.primaryService, 'string', 'primaryService');
    const folder = optional<string>(request.folder, 'string', 'folder');
    const rebuild = optional<boolean>(request.rebuild, 'boolean', 'rebuild') === true;
    if (primary !== undefined && !SERVICE.test(primary)) throw new Refusal(400, 'Malformed service name');
    const checkout = folder === undefined ? checkoutOf(this.deps.projectPath, projectId) : await worktreeOf(this.deps.projectPath, this.deps.worktreesRoot, projectId, folder, this.deps.run);
    const compose = insideCheckout(checkout, request.composeFile);
    const name = composeName(projectId);
    const resolved = JSON.parse(await must(this.deps.run, 'docker', ['compose', '-p', name, '-f', compose, 'config', '--format', 'json'], CMD_MS)) as ResolvedRecipe;
    const faults = recipeFaults(resolved, checkout);
    if (faults.length > 0) throw new Refusal(403, `The recipe reaches outside the project: ${faults.join('; ')}`);
    if (primary !== undefined && !Object.hasOwn(resolved.services ?? {}, primary)) throw new Refusal(400, `The recipe has no service ${primary}`);
    // Always set, so a recipe's own primary label can never steer `upstream()`; '' reads as unset there
    const labels = { [LABEL]: 'true', [PROJECT_LABEL]: projectId, [PRIMARY_LABEL]: primary ?? '' };
    const services = Object.fromEntries(Object.entries(resolved.services ?? {}).map(([key, service]) => {
      const own = (service as { labels?: Record<string, string> }).labels;
      return [key, { ...service, labels: { ...own, ...labels } }];
    }));
    const dir = mkdtempSync(join(tmpdir(), 'relay-preview-'));
    try {
      // JSON is YAML, so the vetted recipe needs no YAML writer
      writeFileSync(join(dir, 'compose.json'), JSON.stringify({ ...resolved, services }));
      const up = ['compose', '-p', name, '-f', join(dir, 'compose.json'), 'up', '-d', '--build', ...(rebuild ? ['--force-recreate'] : [])];
      await must(this.deps.run, 'docker', up, UP_MS);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    return this.status(projectId);
  }

  async stop(projectId: string): Promise<Preview> {
    checkoutOf(this.deps.projectPath, projectId);
    await must(this.deps.run, 'docker', ['compose', '-p', composeName(projectId), 'down'], UP_MS);
    return this.status(projectId);
  }

  async refresh(projectId: string): Promise<Preview> {
    checkoutOf(this.deps.projectPath, projectId);
    await must(this.deps.run, 'docker', ['compose', '-p', composeName(projectId), 'restart'], UP_MS);
    return this.status(projectId);
  }

  /** Restarts one service, refused unless Docker's own labels prove every container of it is this project's preview. */
  async restartService(projectId: string, service: unknown): Promise<Preview> {
    checkoutOf(this.deps.projectPath, projectId);
    if (typeof service !== 'string' || !SERVICE.test(service)) throw new Refusal(400, 'Malformed service name');
    const rows = (await this.rows(projectId)).filter((row) => row.service === service);
    if (rows.length === 0) throw new Refusal(404, `The preview has no service ${service}`);
    if (rows.some((row) => row.preview !== 'true' || row.project !== projectId)) throw new Refusal(403, `${service} is not this project's preview service`);
    await must(this.deps.run, 'docker', ['compose', '-p', composeName(projectId), 'restart', service], UP_MS);
    return this.status(projectId);
  }

  async status(projectId: string): Promise<Preview> {
    checkoutOf(this.deps.projectPath, projectId);
    const rows = await this.rows(projectId);
    const containers = rows.map(containerOf);
    return { state: overall(containers), upstream: this.upstream(rows, containers), containers };
  }

  private async rows(projectId: string): Promise<PsRow[]> {
    const filter = `label=com.docker.compose.project=${composeName(projectId)}`;
    const listed = await must(this.deps.run, 'docker', ['ps', '-a', '--filter', filter, '--format', PS_FORMAT], CMD_MS);
    return listed.split('\n').filter(Boolean).map((line) => JSON.parse(line) as PsRow);
  }

  async logs(projectId: string, service: string | null, lines: number): Promise<{ lines: string[] }> {
    checkoutOf(this.deps.projectPath, projectId);
    if (service !== null && !SERVICE.test(service)) throw new Refusal(400, 'Malformed service name');
    const tail = String(Math.min(Math.max(1, Math.trunc(lines) || 200), MAX_LOG_LINES));
    const args = ['compose', '-p', composeName(projectId), 'logs', '--no-color', '--tail', tail, ...(service === null ? [] : [service])];
    return { lines: (await must(this.deps.run, 'docker', args, CMD_MS)).split('\n') };
  }

  /** Runs `command` in a container, refused unless Docker's own labels prove it is this project's preview. */
  async exec(projectId: string, containerId: unknown, command: unknown): Promise<{ exitCode: number; output: string }> {
    checkoutOf(this.deps.projectPath, projectId);
    if (typeof containerId !== 'string' || !CONTAINER_ID.test(containerId)) throw new Refusal(400, 'Malformed container id');
    if (typeof command !== 'string' || command.trim() === '') throw new Refusal(400, 'A command is required');
    const inspected = await this.deps.run('docker', ['inspect', '--type', 'container', '--format', '{{json .Config.Labels}}', containerId], CMD_MS);
    if (inspected.code !== 0) throw new Refusal(404, `No container ${containerId}`);
    const labels = (JSON.parse(inspected.output) ?? {}) as Record<string, unknown>;
    if (labels[LABEL] !== 'true' || labels[PROJECT_LABEL] !== projectId) throw new Refusal(403, `${containerId} is not this project's preview container`);
    const { code, output } = await this.deps.run('docker', ['exec', containerId, 'sh', '-c', command], EXEC_MS);
    return { exitCode: code, output };
  }

  /** Where the preview's web service answers: the primary service's published port, else `web`'s, else the first one published. */
  private upstream(rows: readonly PsRow[], containers: readonly PreviewContainer[]): string | null {
    const ports = rows.map((row, at) => ({ service: containers[at]?.service, port: /:(\d+)->/.exec(row.ports ?? '')?.[1] }));
    const published = ports.filter((entry) => entry.port !== undefined);
    const primary = rows.find((row) => (row.primary ?? '') !== '')?.primary;
    const chosen = published.find((entry) => entry.service === primary) ?? published.find((entry) => entry.service === 'web') ?? published[0];
    return chosen ? `http://${this.deps.host}:${chosen.port}` : null;
  }
}
