import { INTEGRATION_CATALOG, type IntegrationConnection,
  type McpServer, type Subscription, type ViewPatch, type ViewSub } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { HostInbox } from '../control/host-inbox';
import { globalInbox } from '../control/inbox-head';
import { projectIconUrl } from '../control/project-icon';
import type { EngineState } from '../supervisor/lifecycle';

type ViewRef = ViewSub['view'];
type ViewValue = ViewPatch['view'];

/** The host-wide views the server serves itself from `global.db`, without waking an engine. */
const SERVED = ['projects', 'workflows', 'subscriptions', 'integrations', 'globalInbox'] as const;
export type SystemViewName = (typeof SERVED)[number];

/** Which served view a committed write to a `global.db` table changes. */
const VIEW_OF_TABLE: Readonly<Record<string, SystemViewName>> = {
  projects: 'projects',
  workflows: 'workflows',
  subscriptions: 'subscriptions',
  integration_connections: 'integrations',
  mcp_servers: 'integrations',
  mcp_server_secrets: 'integrations',
  mcp_oauth: 'integrations',
  project_mcp_servers: 'integrations',
  inbox_head: 'globalInbox',
  inbox_head_meta: 'globalInbox',
  host_inbox_state: 'globalInbox',
};

export const viewOfTable = (table: string): SystemViewName | undefined => VIEW_OF_TABLE[table];

export const isSystemView = (ref: ViewRef): ref is Extract<ViewRef, { name: SystemViewName }> =>
  (SERVED as readonly string[]).includes(ref.name) && !('projectId' in ref);

/** The integrations Relay knows beside the host's connections to them, as the view and `integrations.connections` answer them. */
export const integrationsListing = (connections: readonly IntegrationConnection[], mcpServers: readonly McpServer[]) => ({
  catalog: INTEGRATION_CATALOG,
  connections,
  mcpServers,
});

/** Reads one served view's whole value: one query per view, however many sockets follow it. */
export function systemViews(
  store: GlobalStore,
  engineState: (projectId: string) => EngineState,
  listSubscriptions: () => Subscription[] = () => store.subscriptions.list(),
  listMcpServers: () => McpServer[] = () => store.mcpServers.list(),
  now: () => number = Date.now,
  hostInbox: Pick<HostInbox, 'view'> = new HostInbox({ store, now }),
): (name: SystemViewName) => ViewValue {
  return (name) => {
    switch (name) {
      case 'projects':
        return {
          name,
          value: { projects: store.projects.list().map(({ id, path, summary, icon }) => ({ projectId: id, path, iconUrl: projectIconUrl(id, icon), engine: engineState(id), summary })) },
        };
      case 'workflows':
        return { name, value: { workflows: store.workflows.list() } };
      case 'subscriptions':
        return { name, value: { subscriptions: listSubscriptions() } };
      case 'integrations':
        return { name, value: integrationsListing(store.integrations.list(), listMcpServers()) };
      case 'globalInbox':
        return { name, value: globalInbox(store.inboxHead, now(), hostInbox.view()) };
    }
  };
}
