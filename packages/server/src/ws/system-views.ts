import { INTEGRATION_CATALOG, type IntegrationConnection, type ViewPatch, type ViewSub } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import type { EngineState } from '../supervisor/lifecycle';

type ViewRef = ViewSub['view'];
type ViewValue = ViewPatch['view'];

/** The host-wide views the server serves itself from `global.db`, without waking an engine. */
const SERVED = ['projects', 'agents', 'workflows', 'subscriptions', 'integrations'] as const;
export type SystemViewName = (typeof SERVED)[number];

/** Which served view a committed write to a `global.db` table changes. */
const VIEW_OF_TABLE: Readonly<Record<string, SystemViewName>> = {
  projects: 'projects',
  agents: 'agents',
  workflows: 'workflows',
  subscriptions: 'subscriptions',
  integration_connections: 'integrations',
};

export const viewOfTable = (table: string): SystemViewName | undefined => VIEW_OF_TABLE[table];

export const isSystemView = (ref: ViewRef): ref is Extract<ViewRef, { name: SystemViewName }> =>
  (SERVED as readonly string[]).includes(ref.name) && !('projectId' in ref);

/** The integrations Relay knows beside the host's connections to them, as the view and `integrations.connections` answer them. */
export const integrationsListing = (connections: readonly IntegrationConnection[]) => ({ catalog: INTEGRATION_CATALOG, connections });

/** Reads one served view's whole value: one query per view, however many sockets follow it. */
export function systemViews(store: GlobalStore, engineState: (projectId: string) => EngineState): (name: SystemViewName) => ViewValue {
  return (name) => {
    switch (name) {
      case 'projects':
        return {
          name,
          value: { projects: store.projects.list().map(({ id, path, summary }) => ({ projectId: id, path, engine: engineState(id), summary })) },
        };
      case 'agents':
        return { name, value: { agents: store.agents.list() } };
      case 'workflows':
        return { name, value: { workflows: store.workflows.list() } };
      case 'subscriptions':
        return { name, value: { subscriptions: store.subscriptions.list() } };
      case 'integrations':
        return { name, value: integrationsListing(store.integrations.list()) };
    }
  };
}
