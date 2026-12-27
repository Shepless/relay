// The one Priority Inbox policy the engine, server and browser share: what each kind of message is, how urgent, what may
// be put away, which alert switch it rings, what it is ordered by and where opening it leads.

/** Most urgent first. */
export const INBOX_PRIORITIES = ['high', 'normal', 'low'] as const;
export type InboxPriority = (typeof INBOX_PRIORITIES)[number];

interface InboxTypeRule {
  readonly priority: InboxPriority;
  /** The plain-English type shown on the card. */
  readonly badge: string;
  /** Still stops work until it is resolved: it may be snoozed, never dismissed. */
  readonly blocker: boolean;
}

/** Every type of message, with its default priority. */
export const INBOX_TYPES = {
  question: { priority: 'high', badge: 'Question', blocker: true, alertKey: 'highQuestion' },
  approval: { priority: 'high', badge: 'Approval', blocker: true, alertKey: 'highApproval' },
  release: { priority: 'high', badge: 'Release ready', blocker: true, alertKey: 'highRelease' },
  held_build: { priority: 'high', badge: 'Held build', blocker: true, alertKey: 'highHeldBuild' },
  failed_run: { priority: 'high', badge: 'Failed run', blocker: false, alertKey: 'highFailedRun' },
  preview_down: { priority: 'high', badge: 'Preview down', blocker: true, alertKey: 'highPreviewDown' },
  sign_in: { priority: 'high', badge: 'Sign-in expired', blocker: true, alertKey: 'highSignIn' },
  reminder: { priority: 'high', badge: 'Reminder', blocker: false, alertKey: 'highReminder' },
  ready_to_cut: { priority: 'normal', badge: 'Ready to cut', blocker: false, alertKey: 'normalReadyToCut' },
  report: { priority: 'normal', badge: 'Report ready', blocker: false, alertKey: 'normalReport' },
  check_health: { priority: 'normal', badge: 'Check Health', blocker: false, alertKey: 'normalCheckHealth' },
  reply: { priority: 'normal', badge: 'Reply', blocker: false, alertKey: 'normalReply' },
  host_update: { priority: 'normal', badge: 'Host update', blocker: false, alertKey: 'normalHostUpdate' },
  high_load: { priority: 'normal', badge: 'High load', blocker: false, alertKey: 'normalHighLoad' },
  milestone_done: { priority: 'low', badge: 'Milestone done', blocker: false, alertKey: 'lowMilestoneDone' },
  quick_task: { priority: 'low', badge: 'Quick task', blocker: false, alertKey: 'lowQuickTask' },
  shipped: { priority: 'low', badge: 'Shipped', blocker: false, alertKey: 'lowShipped' },
} as const satisfies Record<string, InboxTypeRule & { readonly alertKey: `${InboxPriority}${string}` }>;

export type InboxAlertKey = (typeof INBOX_TYPES)[keyof typeof INBOX_TYPES]['alertKey'];

/** The groups the Inbox sorts what needs the owner into, in the order they are shown. */
export const INBOX_GROUPS = ['decisions', 'releases', 'blocked', 'system', 'reminders'] as const;
export type InboxGroup = (typeof INBOX_GROUPS)[number];

export const INBOX_GROUP_LABELS: Readonly<Record<InboxGroup, string>> = {
  decisions: 'Decisions & approvals',
  releases: 'Releases',
  blocked: 'Blocked work',
  system: 'System & access',
  reminders: 'Reminders',
};

/** The types that ask the owner to act. */
export const ACTION_INBOX_TYPES = [
  'question', 'approval', 'release', 'held_build', 'failed_run', 'sign_in', 'preview_down', 'reminder',
] as const satisfies readonly (keyof typeof INBOX_TYPES)[];

const ACTION_GROUPS: Readonly<Record<(typeof ACTION_INBOX_TYPES)[number], InboxGroup>> = {
  question: 'decisions',
  approval: 'decisions',
  release: 'releases',
  held_build: 'blocked',
  failed_run: 'blocked',
  sign_in: 'system',
  preview_down: 'system',
  reminder: 'reminders',
};

const GROUP_OF_ALERT = new Map<InboxAlertKey, InboxGroup>(ACTION_INBOX_TYPES.map((type) => [INBOX_TYPES[type].alertKey, ACTION_GROUPS[type]]));

/** The group an item of this type is listed under; a type that asks for no action falls in with the system's notices. */
export const inboxGroupOf = (alertKey: InboxAlertKey): InboxGroup => GROUP_OF_ALERT.get(alertKey) ?? 'system';

/** The owner's alert switches, one per type, grouped by the priority their name starts with. */
export const INBOX_ALERT_KEYS = Object.values(INBOX_TYPES).map((rule) => rule.alertKey) as [InboxAlertKey, ...InboxAlertKey[]];

const BLOCKING = new Set<InboxAlertKey>(Object.values(INBOX_TYPES).filter((rule) => rule.blocker).map((rule) => rule.alertKey));

/** Whether an item of this type still stops work. */
export const isBlockingAlert = (alertKey: InboxAlertKey): boolean => BLOCKING.has(alertKey);

/** Whether the owner may put the item away: only when it says so, and never a live blocker whatever it says. */
export const canDismiss = (item: { readonly canDismiss: boolean; readonly alertKey: InboxAlertKey }): boolean =>
  item.canDismiss && !isBlockingAlert(item.alertKey);

interface Ordered {
  readonly priority: InboxPriority;
  readonly occurredAt: number;
  readonly kind: string;
  readonly entityId: string;
  readonly occurrence: string;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** High first, newest first within a priority, then by identity so equal times never reorder between reads. */
export const compareInboxItems = (a: Ordered, b: Ordered): number =>
  INBOX_PRIORITIES.indexOf(a.priority) - INBOX_PRIORITIES.indexOf(b.priority)
  || b.occurredAt - a.occurredAt
  || byText(a.kind, b.kind) || byText(a.entityId, b.entityId) || byText(a.occurrence, b.occurrence);

/** Where opening an item leads, for each surface to turn into its own link. */
export type InboxDestination =
  | { readonly to: 'efficiency' | 'preview' | 'lead' }
  | { readonly to: 'settings'; readonly section: 'subscriptions' | 'connections' | 'server.host' | 'server.workers' | 'server.updates' | 'server.resources' }
  | { readonly to: 'triggers'; readonly triggerId: string; readonly runId?: string }
  | { readonly to: 'releases'; readonly releaseId?: string }
  | { readonly to: 'chat'; readonly sessionId: string }
  | { readonly to: 'slice'; readonly sliceId: string }
  | { readonly to: 'run'; readonly runId: string };

interface Linked {
  readonly kind: string;
  readonly entityId: string;
  readonly sessionId?: string | undefined;
  readonly sliceId?: string | undefined;
  readonly runId?: string | undefined;
  readonly releaseId?: string | undefined;
}

/** Kinds whose destination is fixed, whatever else the item refers to. */
const FIXED: Readonly<Record<string, InboxDestination>> = {
  checks: { to: 'efficiency' },
  check_health: { to: 'efficiency' },
  preview_down: { to: 'preview' },
  sign_in: { to: 'settings', section: 'subscriptions' },
  connection: { to: 'settings', section: 'connections' },
  worker_join: { to: 'settings', section: 'server.workers' },
  host_update: { to: 'settings', section: 'server.updates' },
  high_load: { to: 'settings', section: 'server.resources' },
};

export function inboxDestination({ kind, entityId, sessionId, sliceId, runId, releaseId }: Linked): InboxDestination {
  const fixed = Object.hasOwn(FIXED, kind) ? FIXED[kind] : undefined;
  if (fixed) return fixed;
  if (kind === 'trigger') return { to: 'triggers', triggerId: entityId, ...(runId === undefined ? {} : { runId }) };
  if (kind === 'release') return { to: 'releases', ...(releaseId === undefined ? {} : { releaseId }) };
  // A card or a playbook is answered in its chat, even when it is about one build.
  if (sessionId !== undefined) return { to: 'chat', sessionId };
  if (sliceId !== undefined) return { to: 'slice', sliceId };
  // A run with no chat, however old, opens in the run inspector by its id.
  if (runId !== undefined) return { to: 'run', runId };
  return { to: 'lead' };
}
