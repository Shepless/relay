// Which Docker daemon this host's commands talk to. Docker Desktop names its socket in a CLI context, not necessarily at
// `/var/run/docker.sock`, and a private `DOCKER_CONFIG` (registry credentials) cannot see contexts. So the endpoint is
// resolved with the user's own config and carried as `DOCKER_HOST`: no other config or credential is copied. It is asked
// for when a command needs it, not at boot: Docker may be installed, or its context activated, while Relay runs.
import { commandRunner, type RunCommand } from '../updater/commands';

const INSPECT_KEYS = ['PATH', 'HOME', 'DOCKER_CONTEXT', 'DOCKER_CONFIG'] as const;
const INSPECT_MS = 3_000;
/** Long enough that one burst of commands asks once, short enough that a changed context is seen by the next action. */
const KEPT_MS = 2_000;

interface DockerEndpoint {
  /** `env` naming the resolved daemon; unchanged when there is none to pin (no Docker, or a remote context). */
  readonly env: NodeJS.ProcessEnv;
  /** The active context's daemon when it is not a local socket: it cannot be carried into a private `DOCKER_CONFIG`. */
  readonly remote: string | null;
}

/** Answers the daemon in use now. */
export type DockerEndpointSource = () => Promise<DockerEndpoint>;

function pinned(env: NodeJS.ProcessEnv, host: string): DockerEndpoint {
  const next: NodeJS.ProcessEnv = { ...env, DOCKER_HOST: host };
  delete next['DOCKER_CONTEXT'];
  return { env: next, remote: null };
}

/** The active context's endpoint, or null when Docker could not say. */
async function inspect(env: NodeJS.ProcessEnv, run?: RunCommand): Promise<DockerEndpoint | null> {
  const inspectEnv = Object.fromEntries(INSPECT_KEYS.flatMap((key) => (env[key] === undefined ? [] : [[key, env[key]]])));
  const { code, output } = await (run ?? commandRunner(inspectEnv))('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], INSPECT_MS);
  // warnings share the output, so the endpoint is the line that is a URL
  const host = code === 0 ? output.split('\n').map((line) => line.trim()).find((line) => /^[a-z]+:\/\/\S+$/.test(line)) : undefined;
  if (host === undefined) return null;
  return host.startsWith('unix://') ? pinned(env, host) : { env, remote: host };
}

/**
 * The source of `env`'s daemon. As the Docker CLI does, an explicit `DOCKER_HOST` wins; otherwise the active context's
 * local socket is pinned. Callers during a look-up share it, and only a successful answer is kept, for `KEPT_MS`.
 */
export function dockerEndpointOf(env: NodeJS.ProcessEnv, { run, now = Date.now }: { readonly run?: RunCommand; readonly now?: () => number } = {}): DockerEndpointSource {
  let kept: { readonly at: number; readonly endpoint: DockerEndpoint } | null = null;
  let pending: Promise<DockerEndpoint> | null = null;
  const lookUp = async (): Promise<DockerEndpoint> => {
    const endpoint = await inspect(env, run);
    kept = endpoint && { at: now(), endpoint };
    return endpoint ?? { env, remote: null };
  };
  return async () => {
    if (env['DOCKER_HOST']) return pinned(env, env['DOCKER_HOST']);
    if (kept && now() - kept.at < KEPT_MS) return kept.endpoint;
    pending ??= lookUp().finally(() => {
      pending = null;
    });
    return pending;
  };
}

/** Runs commands with `envOf` the current endpoint's environment, looked up for each `docker` command only. */
export function endpointRunner(endpoint: DockerEndpointSource, envOf: (env?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv): RunCommand {
  return async (cmd, ...rest) => commandRunner(envOf(cmd === 'docker' ? (await endpoint()).env : process.env))(cmd, ...rest);
}
