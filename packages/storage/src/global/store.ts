import { openConnection } from '../core/connection';
import { openFromTemplate } from '../core/test-template';
import { EngineeringStandardsStore } from '../engineering';
import { GLOBAL_MIGRATIONS } from '../migrations/global';
import { migrate, type SqlConnection } from '../migrations/runner';
import { GithubPullsStore } from './github-pulls';
import { GithubWebhooksStore } from './github-webhooks';
import { HostAccessStore } from './host-access';
import { HostInboxState } from './host-inbox-state';
import { InboxHeadStore } from './inbox-head';
import { IntegrationsStore } from './integrations';
import { Leases } from './leases';
import { McpServersStore } from './mcp-servers';
import { PendingHandoffs } from './pending-handoffs';
import { Previews } from './previews';
import { Projects } from './projects';
import { PushSubscriptions } from './push-subscriptions';
import { RevokedSessions } from './revoked-sessions';
import { SettingsStore } from './settings';
import { SubscriptionsStore } from './subscriptions';
import { TokenUsageStore } from './token-usage';
import { TriggerHints } from './trigger-hints';
import { Workers } from './workers';
import { Workflows } from './workflows';

/** `global.db`, the host-wide control plane `relay-server` alone owns: one typed part per table. */
export class GlobalStore {
  readonly projects: Projects;
  readonly pendingHandoffs: PendingHandoffs;
  readonly previews: Previews;
  readonly subscriptions: SubscriptionsStore;
  readonly githubPulls: GithubPullsStore;
  readonly githubWebhooks: GithubWebhooksStore;
  readonly hostAccess: HostAccessStore;
  readonly hostInbox: HostInboxState;
  readonly inboxHead: InboxHeadStore;
  readonly integrations: IntegrationsStore;
  readonly mcpServers: McpServersStore;
  readonly pushSubscriptions: PushSubscriptions;
  readonly revokedSessions: RevokedSessions;
  readonly settings: SettingsStore;
  readonly standards: EngineeringStandardsStore;
  readonly leases: Leases;
  readonly triggerHints: TriggerHints;
  readonly tokenUsage: TokenUsageStore;
  readonly workers: Workers;
  readonly workflows: Workflows;

  /** `now` is the clock for stored times and lease expiry, in epoch milliseconds. */
  constructor(conn: SqlConnection, now: () => number = Date.now) {
    this.projects = new Projects(conn, now);
    this.pendingHandoffs = new PendingHandoffs(conn, now);
    this.previews = new Previews(conn);
    this.subscriptions = new SubscriptionsStore(conn, now);
    this.githubPulls = new GithubPullsStore(conn, now);
    this.githubWebhooks = new GithubWebhooksStore(conn, now);
    this.hostAccess = new HostAccessStore(conn, now);
    this.hostInbox = new HostInboxState(conn, now);
    this.inboxHead = new InboxHeadStore(conn);
    this.integrations = new IntegrationsStore(conn, now);
    this.mcpServers = new McpServersStore(conn, now);
    this.pushSubscriptions = new PushSubscriptions(conn, now);
    this.revokedSessions = new RevokedSessions(conn);
    this.settings = new SettingsStore(conn);
    this.standards = new EngineeringStandardsStore(conn, 'host');
    this.leases = new Leases(conn, now);
    this.triggerHints = new TriggerHints(conn);
    this.tokenUsage = new TokenUsageStore(conn, now);
    this.workers = new Workers(conn, now);
    this.workflows = new Workflows(conn, now);
  }
}

/**
 * Opens `global.db` at `path`, brings it up to the newest migration and wraps it in a
 * {@link GlobalStore}.
 * Returns the connection beside the store: its owner listens on `conn.onChange`, runs `conn.maintain()` when idle and
 * closes `conn.db` on shutdown. A failed migration closes the file before it throws.
 */
export function openGlobalStore(path: string, now: () => number = Date.now): { conn: ReturnType<typeof openConnection>; store: GlobalStore } {
  const conn = openFromTemplate(path, GLOBAL_MIGRATIONS, now) ?? openConnection(path);
  try {
    migrate(conn, GLOBAL_MIGRATIONS, now);
    return { conn, store: new GlobalStore(conn, now) };
  } catch (error) {
    conn.db.close();
    throw error;
  }
}
