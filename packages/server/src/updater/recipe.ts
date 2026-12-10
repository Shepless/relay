// What a preview recipe may ask of Docker. The recipe is the agent's writing and Compose runs it with this sidecar's
// Docker socket, so it is read as Compose resolves it (`config --format json`) and refused when it reaches past its own
// checkout: a host path mounted, a namespace or device of the host, extra privileges. Only `node:*` modules here.
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';

/** One service of a resolved Compose file, as far as the vetting reads it. */
interface Service {
  readonly privileged?: unknown;
  readonly cap_add?: unknown;
  readonly devices?: unknown;
  readonly security_opt?: unknown;
  readonly volumes_from?: unknown;
  readonly pid?: unknown;
  readonly ipc?: unknown;
  readonly uts?: unknown;
  readonly userns_mode?: unknown;
  readonly network_mode?: unknown;
  readonly volumes?: readonly { readonly type?: unknown; readonly source?: unknown }[];
  readonly build?: { readonly context?: unknown };
  readonly env_file?: readonly (string | { readonly path?: unknown })[];
}

/** A resolved Compose file: `docker compose config --format json`. */
export interface ResolvedRecipe {
  readonly services?: Record<string, Service>;
  readonly volumes?: Record<string, { readonly driver_opts?: unknown; readonly external?: unknown } | null>;
  readonly secrets?: Record<string, { readonly file?: unknown } | null>;
  readonly configs?: Record<string, { readonly file?: unknown } | null>;
}

const SHARED_NAMESPACES = ['pid', 'ipc', 'uts', 'userns_mode', 'network_mode'] as const;
const GRANTS = ['cap_add', 'devices', 'security_opt', 'volumes_from'] as const;

/** `path` with every symlink in its existing part resolved, so a link inside the checkout cannot point out of it. */
function real(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(real(parent), basename(path));
}

function within(checkout: string, path: unknown): boolean {
  if (typeof path !== 'string' || !isAbsolute(path)) return false;
  const rel = relative(checkout, real(path));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

const nonEmpty = (value: unknown): boolean => (Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null && value !== false);

/** Privileges and host namespaces a service asks for. */
function grantFaults(name: string, service: Service): string[] {
  const faults = service.privileged === true ? [`${name}: privileged`] : [];
  for (const key of GRANTS) if (nonEmpty(service[key])) faults.push(`${name}: ${key}`);
  for (const key of SHARED_NAMESPACES) {
    const mode = service[key];
    if (mode === 'host' || (typeof mode === 'string' && mode.startsWith('container:'))) faults.push(`${name}: ${key} ${mode}`);
  }
  return faults;
}

/** Host files a service mounts, builds from or reads its environment from, outside the checkout. */
function fileFaults(name: string, service: Service, checkout: string): string[] {
  const faults: string[] = [];
  for (const volume of service.volumes ?? []) {
    const allowed = volume.type === 'volume' || volume.type === 'tmpfs' || (volume.type === 'bind' && within(checkout, volume.source));
    if (!allowed) faults.push(`${name}: mounts ${String(volume.source)}`);
  }
  if (service.build !== undefined && !within(checkout, service.build.context)) faults.push(`${name}: builds from ${String(service.build.context)}`);
  const envFiles = (service.env_file ?? []).map((file) => (typeof file === 'string' ? file : file.path));
  return [...faults, ...envFiles.filter((path) => !within(checkout, path)).map((path) => `${name}: reads ${String(path)}`)];
}

/** Named volumes bound to a host path or another stack, and secrets or configs read from outside the checkout. */
function topLevelFaults(recipe: ResolvedRecipe, checkout: string): string[] {
  const volumes = Object.entries(recipe.volumes ?? {})
    .filter(([, volume]) => nonEmpty(volume?.driver_opts) || nonEmpty(volume?.external))
    .map(([name]) => `volume ${name}: driver_opts or external`);
  const files = (['secrets', 'configs'] as const).flatMap((kind) =>
    Object.entries(recipe[kind] ?? {})
      .filter(([, entry]) => entry?.file !== undefined && !within(checkout, entry.file))
      .map(([name, entry]) => `${kind} ${name}: reads ${String(entry?.file)}`),
  );
  return [...volumes, ...files];
}

/** Every way `recipe` reaches past `checkout`; empty when it may be started. */
export function recipeFaults(recipe: ResolvedRecipe, checkout: string): string[] {
  const root = real(checkout);
  const services = Object.entries(recipe.services ?? {}).flatMap(([name, service]) => [...grantFaults(name, service), ...fileFaults(name, service, root)]);
  return [...services, ...topLevelFaults(recipe, root)];
}
