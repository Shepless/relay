// The flows that bring Relay up for the user (`relay` / `relay start`, `relay service install`) with their side effects
// injected, so printing the URL, opening the browser and the health waits are provable without a real server.
import { resolve } from 'node:path';

const SERVICE_HEALTH_MS = 15_000;
// A foreground `serve` is a cold first boot, so it is given longer than restarting an already-installed service
const SERVE_HEALTH_MS = 30_000;
const UNHEALTHY = 'Relay did not become healthy within 15 s; see `relay service status`.';

interface LaunchDeps {
  readonly port: number;
  readonly out: (line: string) => void;
  readonly openBrowser: (url: string) => boolean;
  /** Polls `/api/health` until it answers ok or `ms` passes. */
  readonly waitHealthy: (ms: number) => Promise<boolean>;
}

interface StartDeps extends LaunchDeps {
  /** One `/api/health` probe. */
  readonly healthy: () => Promise<boolean>;
  readonly serviceInstalled: () => Promise<boolean>;
  readonly startService: () => Promise<void>;
  readonly serve: (extraEnv: Readonly<Record<string, string>>, onListening: () => void) => Promise<number>;
}

interface LaunchArgs {
  readonly path: string | undefined;
  readonly open: boolean;
}

/** Splits argv into the command and its arguments; a leading `--no-open` means the default `start` (`relay --no-open`). */
export function commandOf(argv: readonly string[]): { readonly command: string | undefined; readonly rest: readonly string[] } {
  const [first, ...rest] = argv;
  return first === '--no-open' ? { command: 'start', rest: argv } : { command: first, rest };
}

export function launchArgsOf(rest: readonly string[]): LaunchArgs {
  return { path: rest.find((arg) => !arg.startsWith('--')), open: !rest.includes('--no-open') };
}

function reveal(deps: LaunchDeps, open: boolean): void {
  const url = `http://127.0.0.1:${deps.port}`;
  deps.out(`Relay is running at ${url}`);
  if (open) deps.openBrowser(url);
}

/** `relay` / `relay start`: reveal a running Relay, else start the installed service, else serve in the foreground. */
export async function startRelay(deps: StartDeps, args: LaunchArgs): Promise<number> {
  if (await deps.healthy()) return reveal(deps, args.open), 0;
  if (await deps.serviceInstalled()) {
    await deps.startService();
    if (!(await deps.waitHealthy(SERVICE_HEALTH_MS))) return deps.out(UNHEALTHY), 1;
    return reveal(deps, args.open), 0;
  }
  const extra = args.path ? { RELAY_INITIAL_PROJECT_PATH: resolve(args.path) } : {};
  return deps.serve(extra, () => void deps.waitHealthy(SERVE_HEALTH_MS).then((ok) => ok && reveal(deps, args.open)));
}

/** `relay service install`: the service is installed either way, so a slow first boot warns rather than fails. */
export async function installRelayService(deps: LaunchDeps & { readonly install: () => Promise<string | null> }, open: boolean): Promise<number> {
  const warning = await deps.install();
  deps.out('Relay is installed as a user service and started.');
  if (warning) deps.out(warning);
  if (await deps.waitHealthy(SERVICE_HEALTH_MS)) reveal(deps, open);
  else deps.out(UNHEALTHY);
  return 0;
}
