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
  /** The `env_file` the stack names, mounted at the same path wherever Compose runs. */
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
  /** The `relay-agent` UID and its group, which the drill checks Relay's home against. */
  readonly agent: { readonly uid: number; readonly gid: number };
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
export const COMPOSE_VARS = ['RELAY_REGISTRY', 'RELAY_PROJECTS_ROOT', 'DOCKER_GID', 'RELAY_UPDATER_TOKEN'] as const;

type Env = Readonly<Record<string, string | undefined>>;

const text = (env: Env, key: string, fallback: string): string => env[key]?.trim() || fallback;

/** A whole number of at least `min` from `env[key]`, else `fallback`; unset or blank is `fallback`, never 0. */
function count(env: Env, key: string, fallback: number, min: number): number {
  const raw = env[key]?.trim() ?? '';
  const value = raw === '' ? Number.NaN : Number(raw);
  return Number.isInteger(value) && value >= min ? value : fallback;
}

export function updaterConfig(env: Env): UpdaterConfig {
  const relayHome = text(env, 'UPDATER_RELAY_HOME', '/home/relay/.relay-v3');
  return {
    host: text(env, 'UPDATER_HOST', '127.0.0.1'),
    port: count(env, 'UPDATER_PORT', 4179, 0),
    token: text(env, 'UPDATER_TOKEN', ''),
    registry: text(env, 'UPDATER_REGISTRY', '10.99.0.1:5000').replace(/^https?:\/\//i, '').replace(/\/+$/, ''),
    image: text(env, 'UPDATER_IMAGE', 'shepless/relay-v3'),
    tag: text(env, 'UPDATER_TAG', 'latest'),
    composeFile: text(env, 'UPDATER_COMPOSE_FILE', '/opt/relay/docker-compose.yml'),
    envFile: text(env, 'UPDATER_ENV_FILE', '/etc/relay/server.env'),
    service: text(env, 'UPDATER_SERVICE', 'relay'),
    healthUrl: text(env, 'UPDATER_HEALTH_URL', 'http://127.0.0.1:8080/api/health'),
    soak: {
      timeoutMs: count(env, 'UPDATER_HEALTH_TIMEOUT_MS', 30_000, 1),
      soakMs: count(env, 'UPDATER_HEALTH_SOAK_MS', 2_000, 0),
      pollMs: count(env, 'UPDATER_HEALTH_POLL_MS', 500, 1),
      needed: 2,
    },
    relayHome,
    backupDir: text(env, 'UPDATER_BACKUP_DIR', join(relayHome, 'backups')),
    backupKeep: count(env, 'UPDATER_BACKUP_KEEP', 10, 1),
    drillEveryMs: count(env, 'UPDATER_DRILL_HOURS', 24, 0) * 3_600_000,
    previewHost: text(env, 'UPDATER_PREVIEW_HOST', '127.0.0.1'),
    // root (0) is never the agent: Option B checks made as root would pass anything
    agent: { uid: count(env, 'UPDATER_AGENT_UID', 1001, 1), gid: count(env, 'UPDATER_AGENT_GID', 1001, 1) },
    selfService: text(env, 'UPDATER_SELF_SERVICE', 'relay-updater'),
  };
}
