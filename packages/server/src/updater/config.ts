// What `relay-updater` is started with, read once from its environment. Only `node:*` modules may be imported here.
import { join } from 'node:path';

export interface UpdaterConfig {
  readonly host: string;
  readonly port: number;
  /** The shared `X-Updater-Token`; the sidecar refuses to start without one. */
  readonly token: string;
  /** `<registry>/<image>:<tag>`, the image `/status` compares the running Relay container with. */
  readonly registry: string;
  readonly image: string;
  readonly tag: string;
  readonly composeFile: string;
  /** An `env_file` the stack names, mounted at the same path wherever Compose runs; empty means Compose reads `.env` beside `composeFile`. */
  readonly envFile: string;
  /** The Compose service (and container) that runs Relay. */
  readonly service: string;
  readonly healthUrl: string;
  readonly soak: SoakConfig;
  /** Relay's home: `global.db` and `projects/<id>/{project.db,blobs,records}`. */
  readonly relayHome: string;
  readonly backupDir: string;
  readonly backupKeep: number;
  /** How often a backup is taken and restored into a scratch folder to prove it, in ms; 0 turns the drill off. */
  readonly drillEveryMs: number;
  /** The host the preview containers' published ports answer on, as the Relay server reaches them. */
  readonly previewHost: string;
  /** The Compose service this sidecar runs as, recreated on the new image after a healthy update. */
  readonly selfService: string;
}

/** The dual health soak: `needed` consecutive healthy answers, `soakMs` apart, within `timeoutMs`. */
export interface SoakConfig {
  readonly timeoutMs: number;
  readonly soakMs: number;
  readonly pollMs: number;
  readonly needed: number;
}

/**
 * The variables `docker-compose.yml` interpolates. Compose runs inside this sidecar on every update, so each one is
 * handed to it with the value the stack was first started with; one missing would quietly fall back to its default.
 */
export const COMPOSE_VARS = [
  'DOCKER_GID',
  'PORT',
  'RELAY_BACKUP_DIR',
  'RELAY_COMPOSE_DIR',
  'RELAY_DATA_DIR',
  'RELAY_DOCKER_TOKEN',
  'RELAY_HOME_DIR',
  'RELAY_PORT',
  'RELAY_PROJECTS_DIR',
  'RELAY_PROJECTS_ROOT',
  'RELAY_REGISTRY',
  'RELAY_UPDATER_TOKEN',
] as const;

type Env = Readonly<Record<string, string | undefined>>;

/** The first non-blank value among `keys` (the `RELAY_DOCKER_*` name, then its legacy names), else `fallback`. */
const text = (env: Env, keys: readonly string[], fallback: string): string => {
  for (const key of keys) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  return fallback;
};

/** A whole number of at least `min` from the first of `keys` that is set, else `fallback`; unset or blank is `fallback`, never 0. */
function count(env: Env, keys: readonly string[], fallback: number, min: number): number {
  const raw = text(env, keys, '');
  const value = raw === '' ? Number.NaN : Number(raw);
  return Number.isInteger(value) && value >= min ? value : fallback;
}

/** `RELAY_DOCKER_<name>` first, then the legacy `UPDATER_<name>`. */
const vars = (name: string): readonly string[] => [`RELAY_DOCKER_${name}`, `UPDATER_${name}`];

export function updaterConfig(env: Env): UpdaterConfig {
  const relayHome = text(env, vars('RELAY_HOME'), '/home/relay/.relay-v3');
  return {
    host: text(env, vars('HOST'), '127.0.0.1'),
    port: count(env, vars('PORT'), 4179, 0),
    token: text(env, [...vars('TOKEN'), 'RELAY_UPDATER_TOKEN'], ''),
    registry: text(env, [...vars('REGISTRY'), 'RELAY_REGISTRY'], 'docker.io').replace(/^https?:\/\//i, '').replace(/\/+$/, ''),
    image: text(env, vars('IMAGE'), 'shepless/relay'),
    tag: text(env, vars('TAG'), 'latest'),
    composeFile: text(env, vars('COMPOSE_FILE'), '/opt/relay/docker-compose.yml'),
    envFile: text(env, vars('ENV_FILE'), ''),
    service: text(env, vars('SERVICE'), 'relay'),
    healthUrl: text(env, vars('HEALTH_URL'), 'http://127.0.0.1:8080/api/health'),
    soak: {
      timeoutMs: count(env, vars('HEALTH_TIMEOUT_MS'), 30_000, 1),
      soakMs: count(env, vars('HEALTH_SOAK_MS'), 2_000, 0),
      pollMs: count(env, vars('HEALTH_POLL_MS'), 500, 1),
      needed: 2,
    },
    relayHome,
    backupDir: text(env, vars('BACKUP_DIR'), join(relayHome, 'backups')),
    backupKeep: count(env, vars('BACKUP_KEEP'), 10, 1),
    drillEveryMs: count(env, vars('DRILL_HOURS'), 24, 0) * 3_600_000,
    previewHost: text(env, vars('PREVIEW_HOST'), '127.0.0.1'),
    selfService: text(env, vars('SELF_SERVICE'), 'relay-docker'),
  };
}
