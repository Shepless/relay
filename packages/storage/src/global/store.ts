import { openConnection } from '../core/connection';
import { GLOBAL_MIGRATIONS } from '../migrations/global';
import { migrate, type SqlConnection } from '../migrations/runner';
import { Agents } from './agents';
import { IntegrationsStore } from './integrations';
import { Leases } from './leases';
import { Previews } from './previews';
import { Projects } from './projects';
import { PushSubscriptions } from './push-subscriptions';
import { SettingsStore } from './settings';
import { SubscriptionsStore } from './subscriptions';
import { Workflows } from './workflows';

/** `global.db`, the host-wide control plane `relay-server` alone owns: one typed part per table. */
export class GlobalStore {
  readonly projects: Projects;
  readonly previews: Previews;
  readonly agents: Agents;
  readonly subscriptions: SubscriptionsStore;
  readonly integrations: IntegrationsStore;
  readonly pushSubscriptions: PushSubscriptions;
  readonly settings: SettingsStore;
  readonly leases: Leases;
  readonly workflows: Workflows;

  /** `now` is the clock for stored times and lease expiry, in epoch milliseconds. */
  constructor(conn: SqlConnection, now: () => number = Date.now) {
    this.projects = new Projects(conn, now);
    this.previews = new Previews(conn);
    this.agents = new Agents(conn, now);
    this.subscriptions = new SubscriptionsStore(conn, now);
    this.integrations = new IntegrationsStore(conn, now);
    this.pushSubscriptions = new PushSubscriptions(conn, now);
    this.settings = new SettingsStore(conn);
    this.leases = new Leases(conn, now);
    this.workflows = new Workflows(conn, now);
  }
}

/**
 * Opens `global.db` at `path`, brings it up to the newest migration, adds any built-in agent it lacks and wraps it in a
 * {@link GlobalStore}.
 * Returns the connection beside the store: its owner listens on `conn.onChange`, runs `conn.maintain()` when idle and
 * closes `conn.db` on shutdown. A failed migration or seeding closes the file before it throws.
 */
export function openGlobalStore(path: string, now: () => number = Date.now): { conn: ReturnType<typeof openConnection>; store: GlobalStore } {
  const conn = openConnection(path);
  try {
    migrate(conn, GLOBAL_MIGRATIONS, now);
    const store = new GlobalStore(conn, now);
    store.agents.seedDefaults();
    return { conn, store };
  } catch (error) {
    conn.db.close();
    throw error;
  }
}
