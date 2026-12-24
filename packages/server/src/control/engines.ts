import type { ServerToEngine, Subscription } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';

/** The model catalog `snapshot.workflows` carries for an engine's pre-dispatch preflight. */
export type Catalog = Extract<ServerToEngine, { type: 'snapshot.workflows' }>['catalog'];
/** Decrypted per-subscription environment secrets pushed to active engines over private IPC. */
export type SecretsSnapshot = Extract<ServerToEngine, { type: 'snapshot.secrets' }>['secrets'];

/**
 * The running engines, as the supervisor knows them: the control plane pushes the host's snapshots to these only, so
 * a hibernated project is never woken by a change it will read fresh when it next starts.
 */
export interface ActiveEngines {
  active(): readonly string[];
  send(projectId: string, message: ServerToEngine): void;
}

/** Sends `message(projectId)` to each active engine, or only to `projectId`'s when given (and it is active). */
export function pushTo(engines: ActiveEngines, projectId: string | undefined, message: (projectId: string) => ServerToEngine): void {
  const targets = engines.active().filter((active) => projectId === undefined || active === projectId);
  for (const target of targets) engines.send(target, message(target));
}

/** The host's settings and, where a governor sizes it, how many slices a project builds at once. */
export function configSnapshot(store: GlobalStore, maxParallelSlices: number | undefined): ServerToEngine {
  return { type: 'snapshot.config', config: { settings: store.settings.get() }, ...(maxParallelSlices === undefined ? {} : { maxParallelSlices }) };
}

/** Pushes each targeted engine its project's effective workflows: one read per active engine, none for a cold one. */
export function pushWorkflows(store: GlobalStore, engines: ActiveEngines, catalog: Catalog, projectId?: string): void {
  pushTo(engines, projectId, (target) => ({ type: 'snapshot.workflows', workflows: store.workflows.resolveEffective(target), catalog }));
}

/** Pushes each targeted active engine the host's decrypted subscription secrets. */
export function pushSecrets(secrets: SecretsSnapshot, engines: ActiveEngines, projectId?: string): void {
  pushTo(engines, projectId, () => ({ type: 'snapshot.secrets', secrets }));
}

/** Pushes every active engine the host's subscriptions and their usage; `subscriptions` is read only when an engine is active. */
export function pushQuota(subscriptions: () => Subscription[], engines: ActiveEngines): void {
  if (engines.active().length === 0) return;
  const quota = { subscriptions: subscriptions() };
  pushTo(engines, undefined, () => ({ type: 'snapshot.quota', quota }));
}

/** The command line a project's engine is started with: its data folder, and the git repository it works in. */
export function engineArgs(dataDir: string, repoDir: string): string[] {
  return ['--project-dir', dataDir, '--repo-dir', repoDir];
}

/** Pushes each targeted active engine the servers its project switched on and that can attach now: descriptors only, one read per active engine. */
export function pushMcp(store: GlobalStore, engines: ActiveEngines, projectId?: string): void {
  pushTo(engines, projectId, (target) => ({ type: 'snapshot.mcp', servers: store.mcpServers.enabledFor(target) }));
}
