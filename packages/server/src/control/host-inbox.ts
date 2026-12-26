// The Inbox items no project engine owns: lapsed AI sign-ins, broken connections, sustained load, a Relay update and
// crashed previews. Each is read from whatever already records it; `host_inbox_state` keeps only what the owner did with
// one and whether it was sent. It also wakes the alerts of project items whose snooze ran out while nothing reported.
import { canDismiss, compareInboxItems, INBOX_TYPES, type GlobalInbox, type InboxItem, type RpcInput } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { createHash } from 'node:crypto';
import { CodedError } from '../ws/project-served';
import { inboxKey, shownItem, storeInboxHead } from './inbox-head';
import type { SustainedLoad } from './pressure';

type HostSection = NonNullable<GlobalInbox['host']>;
type Action = NonNullable<InboxItem['actions']>[number];

/** An item to send, and the project it belongs to (null for the host's own). */
export interface InboxAlert {
  readonly projectId: string | null;
  readonly item: InboxItem;
}

interface Entry {
  readonly projectId?: string;
  readonly item: InboxItem;
}

/** The `global.db` tables whose writes can change a host item, or what was done with one. */
export const HOST_INBOX_TABLES: ReadonlySet<string> = new Set([
  'host_inbox_state', 'subscriptions', 'mcp_servers', 'mcp_oauth', 'integration_connections', 'previews', 'projects', 'inbox_head',
]);

/** The furthest ahead an item may be snoozed. */
const MAX_SNOOZE_MS = 366 * 24 * 60 * 60_000;
const GONE = 'That alert is no longer there.';

interface HostInboxOptions {
  readonly store: GlobalStore;
  readonly now?: () => number;
  /** The Relay version ready to install, as last looked up; null when none is known. */
  readonly updateAvailable?: () => string | null;
  readonly sustainedLoad?: () => SustainedLoad | null;
}

interface ItemFacts {
  readonly kind: keyof typeof INBOX_TYPES | 'connection';
  readonly entityId: string;
  readonly occurrence: string;
  readonly title: string;
  readonly subtitle: string;
  readonly occurredAt: number;
  readonly actions: Action[];
}

/** A broken connection is an expired sign-in's equal: High, alerting with it, and never put away while it lasts. */
function itemOf({ kind, ...facts }: ItemFacts): InboxItem {
  const rule = kind === 'connection' ? { ...INBOX_TYPES.sign_in, badge: 'Connection broken' } : INBOX_TYPES[kind];
  const { priority, badge, blocker, alertKey } = rule;
  return { kind, ...facts, readAt: null, priority, badge, alertKey, canDismiss: !blocker, canSnooze: true };
}

const action = (verb: Action['verb'], label: string): Action => ({ verb, label });

/** The same failure keeps its identity however often it is retested. */
const failureOf = (status: string, error: string | null): string => createHash('sha256').update(`${status}\0${error ?? ''}`).digest('hex').slice(0, 16);

export class HostInbox {
  private readonly now: () => number;
  /** When each update was first seen, to order it by; lost on a restart, which only re-orders it. */
  private update: { readonly version: string; readonly seenAt: number } | null = null;

  constructor(private readonly options: HostInboxOptions) {
    this.now = options.now ?? Date.now;
  }

  /** The host's items as `globalInbox` lists them: open, snoozed (until when) and put away (when). */
  view(): HostSection {
    const states = this.states();
    const now = this.now();
    const items: Entry[] = [];
    const snoozed: HostSection['snoozed'][number][] = [];
    const done: HostSection['done'][number][] = [];
    for (const entry of this.entries()) {
      const state = states.get(inboxKey(entry.item));
      if (state?.dismissedAt != null) done.push({ ...entry, at: state.dismissedAt });
      else if (state?.snoozedUntil != null && state.snoozedUntil > now) snoozed.push({ ...entry, until: state.snoozedUntil });
      else items.push(entry);
    }
    items.sort((a, b) => compareInboxItems(ranked(a.item), ranked(b.item)));
    return { items, snoozed, done };
  }

  /** The owner's triage of one item, named as the view listed it: refused once it changed, or (Done) for a live blocker. */
  triage(input: RpcInput<'global.inbox.triage'>): void {
    const { hostInbox } = this.options.store;
    const entry = this.entries().find(({ item }) => inboxKey(item) === inboxKey(input));
    if (entry === undefined) throw new CodedError('conflict', GONE);
    const ref = { kind: input.kind, entityId: input.entityId, occurrence: input.occurrence, projectId: entry.projectId ?? null };
    if (input.op === 'archive') {
      if (!canDismiss(entry.item)) throw new CodedError('conflict', 'This still stops work: snooze it, or fix it.');
      hostInbox.dismiss(ref);
    } else if (input.op === 'snooze') {
      const now = this.now();
      if (input.until <= now || input.until > now + MAX_SNOOZE_MS) throw new CodedError('invalid', 'Snooze until a time within the next year.');
      hostInbox.snooze(ref, input.until);
    } else if (input.op === 'unsnooze') hostInbox.unsnooze(ref);
    else hostInbox.restore(ref);
  }

  /** The soonest host or project snooze still ahead, for the server's one timer. */
  earliestSnooze(now: number): number | null {
    const { inboxHead, hostInbox } = this.options.store;
    const times = [inboxHead.earliestSnooze(now), ...hostInbox.list().map((state) => state.snoozedUntil)];
    const ahead = times.filter((time): time is number => time !== null && time > now);
    return ahead.length === 0 ? null : Math.min(...ahead);
  }

  /** Stores a reported head, answering what now alerts: what came due before it, then what is new with it. */
  receiveHead(projectId: string, head: Parameters<typeof storeInboxHead>[2]): InboxAlert[] {
    // first, or a head reporting a woken item would leave nothing saying it was ever due
    const due = this.sweep();
    const fresh = storeInboxHead(this.options.store.inboxHead, projectId, head, this.now());
    return [...due, ...fresh.map((item) => ({ projectId, item }))];
  }

  /**
   * Answers every item due an alert (a new host one, or any whose snooze ran out) and records it as sent before it is,
   * so no restart sends it twice; forgets what was remembered of alerts that have cleared.
   */
  sweep(): InboxAlert[] {
    const { hostInbox, inboxHead } = this.options.store;
    const now = this.now();
    const states = this.states();
    const host = this.entries().map((entry) => ({
      ref: { ...refOf(entry.item), projectId: entry.projectId ?? null },
      alert: { projectId: entry.projectId ?? null, item: entry.item },
      snoozedUntil: states.get(inboxKey(entry.item))?.snoozedUntil ?? null,
    }));
    // a project's woken snooze is remembered here too: its head keeps the old time until its engine reports again
    const woken = inboxHead.dueItems(now).map((row) => ({
      ref: { kind: `head:${row.kind}`, entityId: `${row.projectId}/${row.entityId}`, occurrence: row.occurrence, projectId: row.projectId },
      alert: { projectId: row.projectId, item: shownItem(row) },
      snoozedUntil: row.snoozedUntil,
    }));
    // an update not looked up yet (just restarted, or unreachable) is not a cleared one
    const updates = [...states.values()].filter((state) => state.kind === 'host_update');
    hostInbox.retain([...host.map(({ ref }) => ref), ...woken.map(({ ref }) => ref), ...updates]);
    const alerts: InboxAlert[] = [];
    for (const { ref, alert, snoozedUntil } of [...host, ...woken]) {
      const state = states.get(inboxKey(ref));
      if (state?.dismissedAt != null || (snoozedUntil !== null && snoozedUntil > now)) continue;
      const sent = state?.alertedAt ?? null;
      if (sent !== null && (snoozedUntil === null || sent >= snoozedUntil)) continue;
      hostInbox.markAlerted(ref);
      if (alert.item.alertKey !== undefined) alerts.push(alert);
    }
    return alerts;
  }

  private states() {
    return new Map(this.options.store.hostInbox.list().map((state) => [inboxKey(state), state]));
  }

  private entries(): Entry[] {
    return [...this.signIns(), ...this.connections(), ...this.previews(), ...this.host()];
  }

  private signIns(): Entry[] {
    return this.options.store.subscriptions.authLosses().map(({ id, label, lostAt }) => ({
      item: itemOf({
        kind: 'sign_in', entityId: id, occurrence: String(lostAt), title: `${label} sign-in expired`,
        subtitle: 'Sign in again to keep work running', occurredAt: lostAt, actions: [action('sign_in', 'Sign in')],
      }),
    }));
  }

  private connections(): Entry[] {
    const { mcpServers, integrations } = this.options.store;
    const broken = [
      ...mcpServers.list()
        .filter((server) => server.status === 'error' || server.oauth?.status === 'error')
        .map((server) => ({ ...server, entityId: `mcp:${server.id}`, label: server.name, what: 'Tool server', error: server.lastError ?? server.oauth?.lastError ?? null })),
      ...integrations.list()
        .filter((connection) => connection.status === 'error' || connection.status === 'needs_secret')
        .map((connection) => ({ ...connection, entityId: `registry:${connection.id}`, what: 'Container registry', error: connection.lastError })),
    ];
    return broken.map(({ entityId, label, what, status, error, lastTestedAt, updatedAt }) => ({
      item: itemOf({
        kind: 'connection', entityId, occurrence: failureOf(status, error), title: `${label} is not connected`,
        subtitle: `${what} needs attention in Connections`, occurredAt: lastTestedAt ?? updatedAt, actions: [action('open', 'Open connections')],
      }),
    }));
  }

  private previews(): Entry[] {
    return this.options.store.previews.failed().map(({ projectId, lastActiveAt }) => ({
      projectId,
      item: itemOf({
        kind: 'preview_down', entityId: projectId, occurrence: String(lastActiveAt ?? 0), title: 'Preview stopped working',
        subtitle: 'Restart it, or open it to see why', occurredAt: lastActiveAt ?? 0,
        actions: [action('restart_preview', 'Restart'), action('open', 'Open preview')],
      }),
    }));
  }

  /** The update to install and the load the host is under, which only the running server knows. */
  private host(): Entry[] {
    const entries: Entry[] = [];
    const version = this.options.updateAvailable?.() ?? null;
    if (version !== null) {
      if (this.update?.version !== version) this.update = { version, seenAt: this.now() };
      entries.push({
        item: itemOf({
          kind: 'host_update', entityId: 'relay', occurrence: version, title: 'Relay update available',
          subtitle: `${version} is ready to install`, occurredAt: this.update.seenAt, actions: [action('update', 'Update')],
        }),
      });
    }
    const load = this.options.sustainedLoad?.() ?? null;
    if (load !== null) {
      entries.push({
        item: itemOf({
          kind: 'high_load', entityId: 'host', occurrence: `${load.level}:${load.since}`, title: load.title,
          subtitle: load.body, occurredAt: load.since, actions: [action('open', 'Open resources')],
        }),
      });
    }
    return entries;
  }
}

const refOf = ({ kind, entityId, occurrence }: InboxItem) => ({ kind, entityId, occurrence });

/** Every host item declares a priority. */
const ranked = (item: InboxItem) => ({ ...item, priority: item.priority! });
