// What this host has installed, found without blocking the server: the three AI CLIs, git, gh and Docker are asked
// together, each by a bounded child process in a minimal environment. One scan is shared by every caller and kept for a
// minute (the First-Run wizard, Server & Updates, the pipeline's missing-tool hints and Lead's `relay_health` all read it).
import type { RpcOutput } from '@relay-v3/contract';
import { LAUNCHD_LABEL, SERVICE_UNIT, type InstallMode } from '../cli/runtime';
import { serviceStatus, type ServiceContext } from '../cli/service';
import type { RunCommand } from '../updater/commands';
import type { SubscriptionService } from './subscriptions';

type Environment = RpcOutput<'global.host.environment'>;
type Capabilities = Environment['capabilities'];
type ToolStatus = Capabilities['git'];
type DockerStatus = Capabilities['docker'];
export type ServiceState = Environment['service'];

const AI_CLIS = ['claude', 'codex', 'agy', 'copilot'] as const;
type AiCli = (typeof AI_CLIS)[number];
const CACHE_MS = 60_000;
const QUICK_MS = 3_000;
// a cold macOS AI CLI (Gatekeeper scan, first node start) can take several seconds to answer `--version`
const AI_CLI_MS = 10_000;
const PROBE_ENV_KEYS = ['PATH', 'HOME', 'USER', 'TMPDIR', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'XDG_RUNTIME_DIR'] as const;
const DAEMON_DOWN = "Docker is installed, but the daemon isn't running. Start Docker Desktop or the docker service.";
const SLOW_MS = 5_000;
const MAX_DETAIL = 200;

interface Found {
  readonly installed: boolean;
  readonly version: string | null;
}

interface Scan {
  readonly at: number;
  readonly aiClis: Readonly<Record<AiCli, Found>>;
  readonly git: Found;
  readonly gh: ToolStatus;
  readonly docker: DockerStatus;
  readonly service: ServiceState;
}

export interface HostProbeDeps {
  /** Runs a command with a minimal environment, never through a shell; a command that cannot start fails (non-zero). */
  readonly run: RunCommand;
  readonly subscriptions: Pick<SubscriptionService, 'list' | 'add' | 'probe' | 'remove'>;
  /** The built-in label a new subscription of `providerKey` carries. */
  readonly labelOf: (providerKey: string) => string | undefined;
  /** Whether a `relay-docker` sidecar is configured: Docker then needs nothing of this host. */
  readonly sidecarConfigured: boolean;
  readonly service: () => Promise<ServiceState>;
  readonly now: () => number;
}

/** The environment probed tools see: `env` less everything but {@link PROBE_ENV_KEYS}, so `RELAY_*` secrets never reach them. */
export function probeEnvOf(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = {};
  for (const key of PROBE_ENV_KEYS) if (env[key] !== undefined) safe[key] = env[key];
  return safe;
}

const firstLine = (output: string): string | null => output.trim().split('\n')[0]?.trim().slice(0, MAX_DETAIL) || null;

/** The user service Relay runs as (systemd or launchd), or not installed for any other way of running. */
export async function serviceStateOf(mode: InstallMode, ctx: ServiceContext): Promise<ServiceState> {
  const none = { mode, installed: false, enabled: false, running: false, unitName: null };
  if (mode !== 'native-systemd' && mode !== 'native-launchd') return none;
  try {
    const { installed, enabled, active } = await serviceStatus(ctx);
    return { mode, installed, enabled, running: active, unitName: mode === 'native-systemd' ? SERVICE_UNIT : LAUNCHD_LABEL };
  } catch {
    return none;
  }
}

export class HostProbe {
  private cached: Scan | null = null;
  private pending: Promise<Scan> | null = null;
  private adding: Promise<ReadonlySet<AiCli>> | null = null;

  constructor(private readonly deps: HostProbeDeps) {}

  /**
   * The host's tools: the last scan while it is under a minute old, else a new one (callers during a scan share it;
   * `refresh` starts one even when the last is fresh). `autoAdd` signs up each installed, signed-in AI CLI that has no
   * subscription yet, so a repeated call adds nothing twice.
   */
  async probe({ refresh = false, autoAdd = false }: { readonly refresh?: boolean; readonly autoAdd?: boolean } = {}): Promise<Pick<Environment, 'probedAt' | 'capabilities' | 'service'>> {
    const scan = await this.scanned(refresh);
    const added = autoAdd ? await this.addSignedIn(scan) : new Set<AiCli>();
    return { probedAt: scan.at, capabilities: this.capabilities(scan, added), service: scan.service };
  }

  private scanned(refresh: boolean): Promise<Scan> {
    if (!refresh && this.cached && this.deps.now() - this.cached.at < CACHE_MS) return Promise.resolve(this.cached);
    this.pending ??= this.scan()
      .then((scan) => (this.cached = scan))
      .finally(() => {
        this.pending = null;
      });
    return this.pending;
  }

  private async scan(): Promise<Scan> {
    const [claude, codex, agy, copilot, git, gh, docker, service] = await Promise.all([
      this.version('claude', AI_CLI_MS), this.version('codex', AI_CLI_MS), this.version('agy', AI_CLI_MS), this.version('copilot', AI_CLI_MS), this.version('git'), this.gh(), this.docker(), this.deps.service(),
    ]);
    return { at: this.deps.now(), aiClis: { claude, codex, agy, copilot }, git, gh, docker, service };
  }

  private async version(command: string, timeoutMs = QUICK_MS): Promise<Found> {
    const { code, output } = await this.deps.run(command, ['--version'], timeoutMs);
    return code === 0 ? { installed: true, version: firstLine(output) } : { installed: false, version: null };
  }

  private async gh(): Promise<ToolStatus> {
    const found = await this.version('gh');
    if (!found.installed) return { ...found, state: 'missing', detail: null };
    const auth = await this.deps.run('gh', ['auth', 'status'], SLOW_MS);
    return auth.code === 0 ? { ...found, state: 'ready', detail: null } : { ...found, state: 'needs_auth', detail: firstLine(auth.output) };
  }

  private async docker(): Promise<DockerStatus> {
    if (this.deps.sidecarConfigured) return { installed: true, state: 'ready', version: null, daemonRunning: true, composeAvailable: true, viaSidecar: true, detail: null };
    const found = await this.version('docker');
    const absent = { installed: false, state: 'missing', version: null, daemonRunning: false, composeAvailable: false, viaSidecar: false, detail: null } as const;
    if (!found.installed) return absent;
    const [info, compose] = await Promise.all([
      this.deps.run('docker', ['info', '--format', '{{.ServerVersion}}'], QUICK_MS),
      this.deps.run('docker', ['compose', 'version', '--short'], SLOW_MS),
    ]);
    const [daemonRunning, composeAvailable] = [info.code === 0, compose.code === 0];
    const state = !daemonRunning ? 'not_running' : composeAvailable ? 'ready' : 'missing';
    const detail = !daemonRunning ? DAEMON_DOWN : composeAvailable ? null : 'Docker Compose is not available';
    return { installed: true, state, version: found.version, daemonRunning, composeAvailable, viaSidecar: false, detail };
  }

  /** An AI CLI is ready once a subscription of its provider is signed in; installed but not, it needs signing in. */
  private capabilities(scan: Scan, added: ReadonlySet<AiCli>): Capabilities {
    const subscriptions = this.deps.subscriptions.list();
    const aiCli = (cli: AiCli): ToolStatus => {
      const { installed, version } = scan.aiClis[cli];
      if (!installed) return { installed, state: 'missing', version, detail: null };
      const signedIn = subscriptions.some((subscription) => subscription.providerKey === cli && subscription.auth.signedIn);
      return { installed, state: signedIn ? 'ready' : 'needs_auth', version, detail: null, ...(added.has(cli) ? { autoAdded: true } : {}) };
    };
    const { git } = scan;
    return {
      claude: aiCli('claude'), codex: aiCli('codex'), agy: aiCli('agy'), copilot: aiCli('copilot'),
      git: { ...git, state: git.installed ? 'ready' : 'missing', detail: null },
      gh: scan.gh,
      docker: scan.docker,
    };
  }

  private addSignedIn(scan: Scan): Promise<ReadonlySet<AiCli>> {
    this.adding ??= this.signUp(scan).finally(() => {
      this.adding = null;
    });
    return this.adding;
  }

  private async signUp(scan: Scan): Promise<ReadonlySet<AiCli>> {
    const have = new Set(this.deps.subscriptions.list().map((subscription) => subscription.providerKey));
    const fresh = AI_CLIS.filter((cli) => scan.aiClis[cli].installed && !have.has(cli));
    const added = await Promise.all(fresh.map((cli) => this.addIfSignedIn(cli)));
    return new Set(fresh.filter((_cli, index) => added[index]));
  }

  /** Adds `cli`'s built-in subscription and asks the tool; one that is not signed in (or cannot be asked) is taken out again. */
  private async addIfSignedIn(cli: AiCli): Promise<boolean> {
    const { subscriptions, labelOf } = this.deps;
    subscriptions.add({ op: 'add', label: labelOf(cli) ?? cli, providerKey: cli });
    const id = subscriptions.list().find((subscription) => subscription.providerKey === cli)?.id;
    if (id === undefined) return false;
    const signedIn = await subscriptions.probe(id, true).then(({ subscriptions: probed }) => probed.some((subscription) => subscription.id === id && subscription.auth.signedIn), () => false);
    if (!signedIn) subscriptions.remove(id);
    return signedIn;
  }
}
