// The Inbox items no project engine owns: lapsed AI sign-ins, crashed previews and machines asking to join as workers. Each
// is read from whatever already records it; `host_inbox_state` keeps only what the owner did with one and whether it was
// sent. It also wakes the alerts of project items whose snooze ran out while nothing reported.
import { canDismiss, compareInboxItems, INBOX_HEAD_CAP, INBOX_TYPES, viewPatch, type GlobalInbox, type InboxItem, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { CodedError } from '../ws/project-served';
import { inboxKey, shownItem, storeInboxHead } from './inbox-head';

type HostSection = NonNullable<GlobalInbox['host']>;
type Action = NonNullable<InboxItem['actions']>[number];

/** An item to send, and the project it belongs to (null for the host's own). */
export interface InboxAlert {
  readonly projectId: string | null;
  readonly item: InboxItem;
}

type Position = Pick<InboxItem, 'priority' | 'occurredAt' | 'kind' | 'entityId' | 'occurrence'>;
type Snoozed = Entry & { until: number };
type SnoozePosition = Position & { until: number };
interface PageOptions {
  readonly limit?: number;
  readonly after?: Position;
  readonly snoozedAfter?: SnoozePosition;
}

function position({ priority, occurredAt, kind, entityId, occurrence }: InboxItem): Position {
  return { priority, occurredAt, kind, entityId, occurrence };
}

type Entry = HostSection['items'][number];

/** The `global.db` tables whose every write can change a host item, or what was done with one; removing a project does too. */
export const HOST_INBOX_TABLES: ReadonlySet<string> = new Set([
  'host_inbox_state', 'subscriptions', 'previews', 'inbox_head', 'github_pulls',
]);

/** The furthest ahead an item may be snoozed. */
const MAX_SNOOZE_MS = 366 * 24 * 60 * 60_000;
const GONE = 'That alert is no longer there.';

interface HostInboxOptions {
  readonly store: GlobalStore;
  readonly now?: () => number;
  /** The machines asking to join, as `global.workers` lists them. */
  readonly joinRequests?: () => RpcOutput<'global.workers'>['requests'];
}

interface ItemFacts {
  readonly kind: keyof typeof INBOX_TYPES | 'worker_join';
  readonly entityId: string;
  readonly occurrence: string;
  readonly title: string;
  readonly subtitle: string;
  readonly occurredAt: number;
  readonly actions: Action[];
}

function itemOf({ kind, ...facts }: ItemFacts): InboxItem {
  // a waiting machine is an approval of the host's own
  const rule = kind === 'worker_join' ? { ...INBOX_TYPES.approval, badge: 'Worker request' } : INBOX_TYPES[kind];
  const { priority, badge, blocker, snoozable, alertKey } = rule;
  return { kind, ...facts, readAt: null, priority, badge, alertKey, canDismiss: !blocker, canSnooze: snoozable };
}

/** A GitHub alert is one pull request's: `<project>#<number>`, so the owner's dismissal can name it without the view. */
const pullEntity = (projectId: string, prNumber: number) => `${projectId}#${prNumber}`;
const GITHUB_KIND_OF = { ci: 'github_ci', review: 'github_review', conflict: 'github_conflict' } as const;
const PULL_KIND_OF: Readonly<Record<string, 'ci' | 'review' | 'conflict'>> = { github_ci: 'ci', github_review: 'review', github_conflict: 'conflict' };

type PullSummary = {
  v?: unknown;
  prUrl?: unknown;
  conflictCertain?: unknown;
  checksPartial?: unknown;
  activityPartial?: unknown;
  detail?: Record<string, unknown> | null;
};

function summaryOf(json: string): PullSummary {
  if (Buffer.byteLength(json) > 4096) return {};
  try {
    const value = JSON.parse(json) as PullSummary | null;
    return value && (value.v === undefined || value.v === 1) ? value : {};
  } catch {
    return {};
  }
}

function savedEvidence(kind: string, summary: PullSummary): unknown {
  if (summary.v !== 1) return undefined;
  if (kind === 'github_conflict') return { kind, conflictCertain: summary.conflictCertain };
  const detail = summary.detail;
  if (!detail) return undefined;
  const { groups, items, focusId, totalItems, totalGroups, failedChecks, totalFailedChecks, partial } = detail;
  return kind === 'github_ci'
    ? { kind, failedChecks, totalFailedChecks, partial, checksPartial: summary.checksPartial ?? detail.checksPartial }
    : { kind, groups, items, focusId, totalItems, totalGroups, partial, activityPartial: summary.activityPartial ?? detail.activityPartial };
}

/** A damaged observation must not break the Inbox. Validate it against the outgoing contract before attaching it. */
function withEvidence(entry: Entry, summary: PullSummary): Entry {
  const { url, ...plain } = entry;
  if (summary.prUrl !== undefined && summary.prUrl !== url?.toLowerCase()) return plain;
  const parse = (evidence?: unknown) => {
    const result = viewPatch.shape.view.safeParse({
      name: 'globalInbox', value: { projects: [], host: { items: [{ ...entry, evidence }], snoozed: [] } },
    });
    return result.ok && result.value.name === 'globalInbox' ? result.value.value.host?.items[0] : undefined;
  };
  const evidence = savedEvidence(entry.item.kind, summary);
  return parse(evidence) ?? (evidence ? parse() : undefined) ?? plain;
}

const EXCERPT = 80;
const excerpt = (text: string) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > EXCERPT ? `${flat.slice(0, EXCERPT - 1)}…` : flat;
};

function latestReviewQuote(items: unknown): string | undefined {
  if (!Array.isArray(items)) return undefined;
  const latest = items.at(-1) as { author?: { login?: unknown }; body?: unknown } | undefined;
  const who = latest?.author?.login;
  const said = typeof latest?.body === 'string' ? excerpt(latest.body) : '';
  return typeof who === 'string' && said ? `${who}: “${said}”` : undefined;
}

/**
 * The failed check names, or who last commented and what they said, then the pull request's title; just the title
 * when the detail is missing. A conflict names no files, since GitHub never says which.
 */
function pullSubtitle(kind: PullAlert['kind'], title: string, detail: PullSummary['detail']): string {
  if (kind === 'ci' && Array.isArray(detail?.failedChecks)) {
    const names = detail.failedChecks.map((c: { name?: unknown } | null) => c?.name).filter((n): n is string => typeof n === 'string' && n !== '');
    if (names.length) return names.join(', ') + ' · ' + title;
  }
  if (kind === 'review') {
    const quote = latestReviewQuote(detail?.items);
    if (quote) return `${quote} · ${title}`;
  }
  return title;
}

type PullAlert = ReturnType<GlobalStore['githubPulls']['listActiveAlerts']>[number];

function describePullAlert({ prNumber, kind, fingerprint, title, url, summaryJson, occurredAt }: PullAlert) {
  const summary = summaryOf(summaryJson);
  const headline = {
    ci: `Checks failed on pull request #${prNumber}`,
    review: `New review comment on pull request #${prNumber}`,
    conflict: `Pull request #${prNumber} has a merge conflict`,
  }[kind];
  return {
    kind: GITHUB_KIND_OF[kind], prNumber, fingerprint, title: headline,
    subtitle: pullSubtitle(kind, title, summary.detail), url, occurredAt, summary,
  };
}

const action = (verb: Action['verb'], label: string): Action => ({ verb, label });

/** Remembers a project item that left its head unread, so that restoring a dismissed one does not send it again. */
const LEFT = 'left:';
const leftRef = (projectId: string, { kind, entityId, occurrence }: Pick<InboxItem, 'kind' | 'entityId' | 'occurrence'>) =>
  ({ kind: `${LEFT}${kind}`, entityId: `${projectId}/${entityId}`, occurrence, projectId });

export class HostInbox {
  private readonly now: () => number;

  constructor(private readonly options: HostInboxOptions) {
    this.now = options.now ?? Date.now;
  }

  /** The host's items as `globalInbox` lists them: open and snoozed (until when). */
  view(): HostSection {
    const section = this.partition(this.entries());
    section.items.sort((a, b) => compareInboxItems(a.item, b.item));
    return section;
  }

  /** Project alerts plus the live host-wide decisions, which have no projectId. */
  page(projectId: string, { limit = INBOX_HEAD_CAP, after, snoozedAfter }: PageOptions = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > INBOX_HEAD_CAP) throw new RangeError('Invalid host Inbox page size');
    const pulls = this.options.store.githubPulls.alertPage(projectId, limit + 1, after);
    const { items, snoozed } = this.partition(this.decisions(projectId), projectId);
    // Pull alerts cannot snooze and already start after the cursor.
    const open = items.filter(({ item }) => !after || compareInboxItems(item, after) > 0);
    open.push(...this.pullAlerts(pulls.alerts));
    open.sort((a, b) => compareInboxItems(a.item, b.item));
    const sleeping = snoozed.filter(({ item, until }) => !snoozedAfter || until > snoozedAfter.until
      || (until === snoozedAfter.until && compareInboxItems(item, snoozedAfter) > 0));
    const last = sleeping[limit - 1];
    return {
      counts: { open: items.length + pulls.total, snoozed: snoozed.length },
      items: open.slice(0, limit),
      snoozed: sleeping.slice(0, limit),
      next: open.length > limit ? position(open[limit - 1]!.item) : null,
      snoozedNext: sleeping.length > limit && last ? { ...position(last.item), until: last.until } : null,
    };
  }

  private partition(entries: Entry[], projectId?: string) {
    const states = this.states(projectId);
    const now = this.now();
    const items: Entry[] = [];
    const snoozed: Snoozed[] = [];
    for (const entry of entries) {
      const until = entry.item.canSnooze ? states.get(inboxKey(entry.item))?.snoozedUntil : null;
      if (until != null && until > now) snoozed.push({ ...entry, until });
      else items.push(entry);
    }
    snoozed.sort((a, b) => a.until - b.until || compareInboxItems(a.item, b.item));
    return { items, snoozed };
  }

  /** The owner's snooze of one item, named as the view listed it: refused once it changed. */
  triage(input: RpcInput<'global.inbox.triage'>): void {
    const { hostInbox } = this.options.store;
    if (input.op === 'dismiss' || input.op === 'undismiss') return this.triagePull(input);
    const entry = this.entries().find(({ item }) => inboxKey(item) === inboxKey(input));
    if (entry === undefined) throw new CodedError('conflict', GONE);
    if (!entry.item.canSnooze) throw new CodedError('invalid', 'This alert cannot be snoozed.');
    const ref = { kind: input.kind, entityId: input.entityId, occurrence: input.occurrence, projectId: entry.projectId ?? null };
    if (input.op === 'snooze') {
      const now = this.now();
      if (input.until <= now || input.until > now + MAX_SNOOZE_MS) throw new CodedError('invalid', 'Snooze until a time within the next year.');
      hostInbox.snooze(ref, input.until);
    } else hostInbox.unsnooze(ref);
  }

  private triagePull(input: Extract<RpcInput<'global.inbox.triage'>, { op: 'dismiss' | 'undismiss' }>): void {
    const { githubPulls } = this.options.store;
    const kind = PULL_KIND_OF[input.kind]!;
    const at = input.entityId.lastIndexOf('#');
    const projectId = input.entityId.slice(0, at);
    const prNumber = Number(input.entityId.slice(at + 1));
    if (at <= 0 || !Number.isSafeInteger(prNumber) || prNumber <= 0 || pullEntity(projectId, prNumber) !== input.entityId) {
      throw new CodedError('conflict', GONE);
    }
    const changed = input.op === 'undismiss'
      ? githubPulls.undismissAlert(projectId, prNumber, kind, input.occurrence)
      : githubPulls.dismissAlert(projectId, prNumber, kind, input.occurrence);
    if (!changed) throw new CodedError('conflict', GONE);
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
    const { hostInbox, inboxHead } = this.options.store;
    const kept = new Set(head.items.map(inboxKey));
    for (const item of inboxHead.itemsOf(projectId).items) {
      if (item.readAt === null && canDismiss(item) && !kept.has(inboxKey(item))) hostInbox.markAlerted(leftRef(projectId, item));
    }
    const fresh = storeInboxHead(inboxHead, projectId, head, this.now());
    if (fresh.length === 0) return due;
    const states = this.states();
    return [...due, ...fresh.filter((item) => !states.has(inboxKey(leftRef(projectId, item)))).map((item) => ({ projectId, item }))];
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
    hostInbox.retain([...host.map(({ ref }) => ref), ...woken.map(({ ref }) => ref), ...this.left([...states.values()])]);
    const alerts: InboxAlert[] = [];
    for (const { ref, alert, snoozedUntil } of [...host, ...woken]) {
      const state = states.get(inboxKey(ref));
      if (snoozedUntil !== null && snoozedUntil > now) continue;
      const sent = state?.alertedAt ?? null;
      if (sent !== null && (snoozedUntil === null || sent >= snoozedUntil)) continue;
      hostInbox.markAlerted(ref);
      alerts.push(alert);
    }
    return alerts;
  }

  /** What is remembered though nothing raises it now: each project's latest {@link INBOX_HEAD_CAP} items that left its head. */
  private left(states: ReturnType<GlobalStore['hostInbox']['list']>) {
    const counts = new Map<string | null, number>();
    return states
      .sort((a, b) => (b.alertedAt ?? 0) - (a.alertedAt ?? 0))
      .filter(({ kind, projectId }) => {
        if (!kind.startsWith(LEFT)) return false;
        const count = (counts.get(projectId) ?? 0) + 1;
        counts.set(projectId, count);
        return count <= INBOX_HEAD_CAP;
      });
  }

  private states(projectId?: string) {
    return new Map(this.options.store.hostInbox.list(projectId).map((state) => [inboxKey(state), state]));
  }

  private entries(): Entry[] {
    const pulls = this.pullAlerts(this.options.store.githubPulls.listActiveAlerts());
    return [...this.decisions(), ...pulls];
  }

  private decisions(projectId?: string): Entry[] {
    return [...this.signIns(), ...this.previews(projectId), ...this.workerJoins()];
  }

  private signIns(): Entry[] {
    return this.options.store.subscriptions.authLosses().map(({ id, label, lostAt }) => ({
      item: itemOf({
        kind: 'sign_in', entityId: id, occurrence: String(lostAt), title: `${label} sign-in expired`,
        subtitle: 'Sign in again to keep work running', occurredAt: lostAt, actions: [action('sign_in', 'Sign in')],
      }),
    }));
  }

  private previews(scope?: string): Entry[] {
    const { previews, hostInbox } = this.options.store;
    return (scope === undefined ? previews.failed() : hostInbox.failedPreview(scope)).map(({ projectId, failureOccurrence, lastActiveAt }) => ({
      projectId,
      item: itemOf({
        kind: 'preview_down', entityId: projectId, occurrence: String(failureOccurrence === 0 ? lastActiveAt ?? 0 : failureOccurrence), title: 'Preview stopped working',
        subtitle: 'Restart it, or open it to see why', occurredAt: lastActiveAt ?? 0,
        actions: [action('restart_preview', 'Restart preview'), action('open', 'Open preview')],
      }),
    }));
  }

  /** Each open alert of a project's GitHub pull requests; read from the server's own table, so no engine wakes for it. */
  private pullAlerts(alerts: PullAlert[]) {
    return alerts.map((alert) => {
      const { projectId } = alert;
      const { kind, prNumber, fingerprint, title, subtitle, url, occurredAt, summary } = describePullAlert(alert);
      return withEvidence({
        projectId, url, prNumber, fingerprint,
        item: itemOf({
          kind, entityId: pullEntity(projectId, prNumber), occurrence: fingerprint, title, subtitle, occurredAt,
          actions: [action('open', kind === 'github_review' ? 'Open' : 'Fix')],
        }),
      }, summary);
    });
  }

  private workerJoins(): Entry[] {
    return (this.options.joinRequests?.() ?? []).map(({ requestId, name, checkCode, requestedAt }) => ({
      item: itemOf({
        kind: 'worker_join', entityId: requestId, occurrence: requestId, title: `${name} wants to join as a worker`,
        subtitle: `Approve only if it shows the check code ${checkCode}`, occurredAt: requestedAt,
        actions: [action('approve', 'Approve worker'), action('deny', 'Deny')],
      }),
    }));
  }
}

const refOf = ({ kind, entityId, occurrence }: InboxItem) => ({ kind, entityId, occurrence });
