import type { ServerToEngine } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';

/** The model catalog `snapshot.workflows` carries for an engine's pre-dispatch preflight. */
export type Catalog = Extract<ServerToEngine, { type: 'snapshot.workflows' }>['catalog'];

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

/** Pushes each targeted engine its project's effective workflows: one read per active engine, none for a cold one. */
export function pushWorkflows(store: GlobalStore, engines: ActiveEngines, catalog: Catalog, projectId?: string): void {
  pushTo(engines, projectId, (target) => ({ type: 'snapshot.workflows', workflows: store.workflows.resolveEffective(target), catalog }));
}

/** Pushes every active engine the host's subscriptions and their usage. */
export function pushQuota(store: GlobalStore, engines: ActiveEngines): void {
  if (engines.active().length === 0) return;
  const quota = { subscriptions: store.subscriptions.list() };
  pushTo(engines, undefined, () => ({ type: 'snapshot.quota', quota }));
}

/** Pushes every active engine the host's agent definitions, read once however many engines run. */
export function pushAgents(store: GlobalStore, engines: ActiveEngines): void {
  if (engines.active().length === 0) return;
  // TODO(storage): one `Agents.all()` query replaces list + read once the storage lane allows it
  const agents = store.agents.list().flatMap(({ name }) => {
    const agent = store.agents.read(name);
    return agent ? [{ name, role: agent.role, instructions: agent.instructions, readOnly: agent.readOnly, tools: agent.tools, knowledgePacks: agent.knowledgePacks }] : [];
  });
  pushTo(engines, undefined, () => ({ type: 'snapshot.agents', agents }));
}

/** The command line a project's engine is started with: its data folder, and the git repository it works in. */
export function engineArgs(dataDir: string, repoDir: string): string[] {
  return ['--project-dir', dataDir, '--repo-dir', repoDir];
}
