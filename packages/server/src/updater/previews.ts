// Compose previews, run for the Relay server (which has no Docker socket). A preview is named by its slot: a project id
// for the project's own preview, or `<project id>:<session id>` for one of its workspaces. Every slot is its own Compose
// project, `relay-preview-<slot>`, and every container in it is labelled `relay.preview=true` and
// `relay.preview.project=<slot>`; `exec` and `restartService` reach a container only after Docker confirms both labels
// name the calling slot. Checkouts and worktrees are always those of the project that owns the slot.
// Only `node:*` modules here.
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { must, type RunCommand } from './commands';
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

/** What follows the project id in a workspace's slot: `:` and a canonical session id. */
const WORKSPACE_SUFFIX = /:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** The project that owns a slot. Anything but a well-formed workspace suffix stays in the id, for `checkoutOf` to refuse. */
const ownerOf = (slot: string): string => slot.replace(WORKSPACE_SUFFIX, '');

function composeName(slot: string): string {
  const name = `relay-preview-${slot.toLowerCase().replace(/[^a-z0-9_-]/g, '-')}`;
  if (!slot.includes(':') || (name.length <= 63 && !name.includes('_'))) return name;
  return 'relay-workspace-' + createHash('sha256').update(slot).digest('hex').slice(0, 40);
}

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
   * Starts a Compose recipe (a file inside the checkout, or inside `folder`, one of the project's git worktrees)
   * with preview labels and, for workspaces, Docker-assigned host ports.
   * `rebuild` also recreates containers whose image did not change.
   */
  async start(slot: string, request: StartRequest): Promise<Preview> {
    if (typeof request.composeFile !== 'string') throw new Refusal(400, 'A Compose file is required');
    const primary = optional<string>(request.primaryService, 'string', 'primaryService');
    const folder = optional<string>(request.folder, 'string', 'folder');
    const rebuild = optional<boolean>(request.rebuild, 'boolean', 'rebuild') === true;
    if (primary !== undefined && !SERVICE.test(primary)) throw new Refusal(400, 'Malformed service name');
    const checkout = folder === undefined ? checkoutOf(this.deps.projectPath, ownerOf(slot)) : await worktreeOf(this.deps.projectPath, this.deps.worktreesRoot, ownerOf(slot), folder, this.deps.run);
    const compose = insideCheckout(checkout, request.composeFile);
    const name = composeName(slot);
    const config = ['compose', '-p', name, '-f', compose, 'config'];
    const labels = { [LABEL]: 'true', [PROJECT_LABEL]: slot, [PRIMARY_LABEL]: primary ?? '' };
    const dir = mkdtempSync(join(tmpdir(), 'relay-preview-'));
    try {
      const workspace = slot.includes(':');
      let serviceNames: string[];
      let override: string;
      if (workspace) {
        // Compose resolves variables, short syntax and port ranges. Keep stderr warnings out of the JSON.
        const file = join(dir, 'config.json');
        await must(this.deps.run, 'docker', [...config, '--format', 'json', '--output', file], CMD_MS);
        if (statSync(file).size > 4 * 1024 * 1024) throw new Refusal(400, 'The resolved Compose configuration exceeds 4 MiB');
        type Service = { ports?: Record<string, unknown>[] };
        const { services } = JSON.parse(readFileSync(file, 'utf8')) as { services: Record<string, Service> };
        serviceNames = Object.keys(services);
        // Ordinary Compose list merging keeps the original published port alongside the new one.
        const entries = Object.entries(services).map(([service, spec]) => {
          const ports = spec.ports?.map(({ published: _published, ...port }) => port);
          return `  ${JSON.stringify(service)}:\n    labels: ${JSON.stringify(labels)}` +
            (ports?.length ? `\n    ports: !override ${JSON.stringify(ports)}` : '');
        });
        override = join(dir, 'workspace.yml');
        writeFileSync(override, 'services:\n' + entries.join('\n'));
      } else {
        const listed = await must(this.deps.run, 'docker', [...config, '--services'], CMD_MS);
        serviceNames = listed.split('\n').map((line) => line.trim()).filter((line) => SERVICE.test(line));
        override = join(dir, 'labels.json');
        writeFileSync(override, JSON.stringify({ services: Object.fromEntries(serviceNames.map((service) => [service, { labels }])) }));
      }
      if (primary !== undefined && !serviceNames.includes(primary)) throw new Refusal(400, `The recipe has no service ${primary}`);
      const files = serviceNames.length > 0 ? ['-f', compose, '-f', override] : ['-f', compose];
      await must(this.deps.run, 'docker', ['compose', '-p', name, ...files, 'up', '-d', '--build', ...(rebuild ? ['--force-recreate'] : [])], UP_MS);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    return this.status(slot);
  }

  async stop(slot: string): Promise<Preview> {
    checkoutOf(this.deps.projectPath, ownerOf(slot));
    await must(this.deps.run, 'docker', ['compose', '-p', composeName(slot), 'down'], UP_MS);
    return this.status(slot);
  }

  async refresh(slot: string): Promise<Preview> {
    checkoutOf(this.deps.projectPath, ownerOf(slot));
    await must(this.deps.run, 'docker', ['compose', '-p', composeName(slot), 'restart'], UP_MS);
    return this.status(slot);
  }

  /** Restarts one service, refused unless Docker's own labels prove every container of it is this project's preview. */
  async restartService(slot: string, service: unknown): Promise<Preview> {
    checkoutOf(this.deps.projectPath, ownerOf(slot));
    if (typeof service !== 'string' || !SERVICE.test(service)) throw new Refusal(400, 'Malformed service name');
    const rows = (await this.rows(slot)).filter((row) => row.service === service);
    if (rows.length === 0) throw new Refusal(404, `The preview has no service ${service}`);
    if (rows.some((row) => row.preview !== 'true' || row.project !== slot)) throw new Refusal(403, `${service} is not this project's preview service`);
    await must(this.deps.run, 'docker', ['compose', '-p', composeName(slot), 'restart', service], UP_MS);
    return this.status(slot);
  }

  async status(slot: string): Promise<Preview> {
    checkoutOf(this.deps.projectPath, ownerOf(slot));
    const rows = await this.rows(slot);
    const containers = rows.map(containerOf);
    return { state: overall(containers), upstream: this.upstream(rows, containers), containers };
  }

  private async rows(slot: string): Promise<PsRow[]> {
    const filter = `label=com.docker.compose.project=${composeName(slot)}`;
    const listed = await must(this.deps.run, 'docker', ['ps', '-a', '--filter', filter, '--format', PS_FORMAT], CMD_MS);
    return listed.split('\n').filter(Boolean).map((line) => JSON.parse(line) as PsRow);
  }

  async logs(slot: string, service: string | null, lines: number): Promise<{ lines: string[] }> {
    checkoutOf(this.deps.projectPath, ownerOf(slot));
    if (service !== null && !SERVICE.test(service)) throw new Refusal(400, 'Malformed service name');
    const tail = String(Math.min(Math.max(1, Math.trunc(lines) || 200), MAX_LOG_LINES));
    const args = ['compose', '-p', composeName(slot), 'logs', '--no-color', '--tail', tail, ...(service === null ? [] : [service])];
    return { lines: (await must(this.deps.run, 'docker', args, CMD_MS)).split('\n') };
  }

  /** Runs `command` in a container, refused unless Docker's own labels prove it is this project's preview. */
  async exec(slot: string, containerId: unknown, command: unknown): Promise<{ exitCode: number; output: string }> {
    checkoutOf(this.deps.projectPath, ownerOf(slot));
    if (typeof containerId !== 'string' || !CONTAINER_ID.test(containerId)) throw new Refusal(400, 'Malformed container id');
    if (typeof command !== 'string' || command.trim() === '') throw new Refusal(400, 'A command is required');
    const inspected = await this.deps.run('docker', ['inspect', '--type', 'container', '--format', '{{json .Config.Labels}}', containerId], CMD_MS);
    if (inspected.code !== 0) throw new Refusal(404, `No container ${containerId}`);
    const labels = (JSON.parse(inspected.output) ?? {}) as Record<string, unknown>;
    if (labels[LABEL] !== 'true' || labels[PROJECT_LABEL] !== slot) throw new Refusal(403, `${containerId} is not this project's preview container`);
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
