// What a project's preview is configured to run, as one typed value for every package: the surface it shows on, the
// adapters that run it, what each adapter can do, and the saved `PreviewConfig`. Kept apart from `preview.ts` (the
// adapter interface, which reads the RPC types) so the RPC schemas can import it without a cycle.
import { anyOf, array, boolean, branded, discriminated, literal, nullable, number, object, oneOf, optional, record, refine, string, type Infer } from './schema';

/** How a preview is shown: a framed web page, a console, or an embedded third-party page. */
export const PREVIEW_SURFACES = ['web', 'console', 'embed'] as const;
export type PreviewSurface = (typeof PREVIEW_SURFACES)[number];

/** The kinds of preview adapter, one per kind of product: a new kind adds an adapter, not a branch. */
export const PREVIEW_ADAPTER_KINDS = ['web-process', 'web-compose', 'console', 'external'] as const;
export type PreviewAdapterKind = (typeof PREVIEW_ADAPTER_KINDS)[number];

/** The brand icons a detected or chosen stack may carry, so a screen draws one from a closed set. */
export const STACK_ICON_KEYS = [
  'nodejs', 'express', 'nextjs', 'react', 'vite', 'vue', 'svelte', 'astro', 'angular',
  'typescript', 'python', 'fastapi', 'django', 'flask', 'go', 'rust', 'ruby', 'rails',
  'php', 'laravel', 'java', 'dotnet', 'docker', 'postgres', 'redis', 'mongodb', 'sqlite',
  'terminal', 'android', 'ios', 'flutter', 'expo', 'react-native', 'electron', 'tauri',
  'bun', 'deno', 'graphql', 'tailwind',
] as const;

/** What an adapter can do, so a screen and a tool offer only what the running kind supports. */
export interface PreviewCapabilities {
  /** Runs a branch/worktree other than the project's own checkout. */
  readonly worktrees: boolean;
  /** Runs several services at once. */
  readonly multiService: boolean;
  /** Takes text written to its standard input. */
  readonly stdin: boolean;
  /** Is a web page the server proxies. */
  readonly httpProxy: boolean;
  /** Runs a command inside one of its services. */
  readonly exec: boolean;
  /** Its page can be opened and read in a headless browser. */
  readonly browserInspect: boolean;
}

/** Each adapter kind's surface and capabilities: the one place they are stated. */
export const ADAPTER_CAPABILITIES: Readonly<Record<PreviewAdapterKind, { readonly surface: PreviewSurface; readonly capabilities: PreviewCapabilities }>> = {
  'web-process': { surface: 'web', capabilities: { worktrees: true, multiService: true, stdin: false, httpProxy: true, exec: false, browserInspect: true } },
  // the sidecar builds only the project's own checkout, never another branch or worktree
  'web-compose': { surface: 'web', capabilities: { worktrees: false, multiService: true, stdin: false, httpProxy: true, exec: true, browserInspect: true } },
  console: { surface: 'console', capabilities: { worktrees: true, multiService: false, stdin: true, httpProxy: false, exec: false, browserInspect: false } },
  external: { surface: 'embed', capabilities: { worktrees: false, multiService: false, stdin: false, httpProxy: false, exec: false, browserInspect: false } },
};

export const previewSurface = oneOf(PREVIEW_SURFACES);
export const previewAdapterKind = oneOf(PREVIEW_ADAPTER_KINDS);
export const previewCapabilities = object({
  worktrees: boolean(), multiService: boolean(), stdin: boolean(), httpProxy: boolean(), exec: boolean(), browserInspect: boolean(),
});

const text = string(1);
const SERVICES_MAX = 8;
const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const serviceName = branded('service name (letters, digits, "_", "." or "-", at most 64 characters)', (value: string): value is string => SERVICE_NAME.test(value));
const httpUrl = branded('http:// or https:// address', (value: string): value is string => /^https?:\/\/\S+$/i.test(value));
/** The port a service listens on: one the host picks (`'auto'`, handed to it as `$PORT`), or this one. */
const portSpec = anyOf(literal('auto'), number({ integer: true, min: 1, max: 65_535 }));

const webProcessService = object({
  name: serviceName,
  command: text,
  /** Relative to the checkout (default: its root). */
  cwd: optional(string()),
  port: optional(portSpec),
  env: optional(record(string())),
  /** The service the page is shown from; at most one, else the first. */
  entry: optional(boolean()),
});

/** Why `services` cannot run together, or null: names are unique, at most one is the entry and no two use the same port. */
function serviceProblem(services: readonly Infer<typeof webProcessService>[]): string | null {
  if (services.length === 0) return 'expected at least 1 service';
  if (services.length > SERVICES_MAX) return `expected at most ${SERVICES_MAX} services`;
  if (new Set(services.map((service) => service.name)).size !== services.length) return 'service names must be unique';
  if (services.filter((service) => service.entry === true).length > 1) return 'at most one service may be the entry';
  const ports = services.flatMap((service) => (typeof service.port === 'number' ? [service.port] : []));
  return new Set(ports).size === ports.length ? null : 'two services may not use the same port';
}

/** What a project's preview runs: each kind's own fields, told apart by the adapter `kind` that runs it. */
export const previewConfig = discriminated(
  'kind',
  object({ kind: literal('web-process'), services: refine(array(webProcessService), serviceProblem), devBridge: optional(boolean()) }),
  object({
    kind: literal('web-compose'),
    /** A Compose file inside the checkout. */
    composeFile: text,
    primaryService: optional(text),
    devBridge: optional(boolean()),
  }),
  object({ kind: literal('console'), name: text, command: text, args: optional(array(string())), cwd: optional(string()), env: optional(record(string())) }),
  object({
    kind: literal('external'),
    integrationKey: text,
    connectionId: optional(nullable(text)),
    url: optional(httpUrl),
    embedMode: optional(oneOf(['iframe', 'handoff'])),
  }),
);
export type PreviewConfig = Infer<typeof previewConfig>;

/** A run recipe that brings its product up with Docker Compose: a `docker compose` command or a Compose file. */
const COMPOSE_RECIPE = /\bdocker[- ]compose\b|(?:^|[\s/])compose\.ya?ml\b/i;
const COMPOSE_FLAG_FILE = /(?:^|\s)-f\s+(\S+)/;
const COMPOSE_FILE_ONLY = /^\S+\.ya?ml$/i;
const DEFAULT_COMPOSE_FILE = 'docker-compose.yml';

/**
 * The config a run recipe of before `PreviewConfig` meant: a Compose command or file runs as `web-compose`, any other
 * command as the one `web-process` service that serves on `$PORT`. Migration 020 backfills saved recipes the same way.
 */
export function legacyRecipeToConfig(recipe: string): PreviewConfig {
  const command = recipe.trim();
  if (COMPOSE_RECIPE.test(command)) {
    const composeFile = COMPOSE_FLAG_FILE.exec(command)?.[1] ?? (COMPOSE_FILE_ONLY.test(command) ? command : DEFAULT_COMPOSE_FILE);
    return { kind: 'web-compose', composeFile, devBridge: false };
  }
  return { kind: 'web-process', services: [{ name: 'web', command, port: 'auto', entry: true }], devBridge: false };
}
