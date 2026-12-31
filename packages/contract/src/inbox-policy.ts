// The one Priority Inbox policy the engine, server and browser share: what each kind of message is, how urgent, what may
// be put away, which alert switch it rings, what it is ordered by and where opening it leads.

/** Most urgent first. */
export const INBOX_PRIORITIES = ['high', 'normal', 'low'] as const;
export type InboxPriority = (typeof INBOX_PRIORITIES)[number];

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

interface InboxTypeRule {
  readonly priority: InboxPriority;
  /** The plain-English type shown on the card. */
  readonly badge: string;
  /** Still stops work until it is resolved: it may be snoozed, never dismissed. */
  readonly blocker: boolean;
  /** May be snoozed. A GitHub pull-request alert never is: the pull request changing is what brings one back. */
  readonly snoozable: boolean;
  readonly group: InboxGroup;
}

/** Every type of message, each asking the owner to act, with its default priority; listed in this order within a group. */
export const INBOX_TYPES = {
  question: { priority: 'high', badge: 'Question', blocker: true, snoozable: true, group: 'decisions', alertKey: 'highQuestion' },
  approval: { priority: 'high', badge: 'Approval', blocker: true, snoozable: true, group: 'decisions', alertKey: 'highApproval' },
  github_review: { priority: 'high', badge: 'GitHub review', blocker: false, snoozable: false, group: 'decisions', alertKey: 'highGithubReview' },
  release: { priority: 'high', badge: 'Release ready', blocker: true, snoozable: true, group: 'releases', alertKey: 'highRelease' },
  held_build: { priority: 'high', badge: 'Held build', blocker: true, snoozable: true, group: 'blocked', alertKey: 'highHeldBuild' },
  failed_run: { priority: 'high', badge: 'Failed run', blocker: false, snoozable: true, group: 'blocked', alertKey: 'highFailedRun' },
  github_ci: { priority: 'high', badge: 'GitHub checks failed', blocker: false, snoozable: false, group: 'blocked', alertKey: 'highGithubCi' },
  github_conflict: { priority: 'high', badge: 'GitHub merge conflict', blocker: false, snoozable: false, group: 'blocked', alertKey: 'highGithubConflict' },
  sign_in: { priority: 'high', badge: 'Sign-in expired', blocker: true, snoozable: true, group: 'system', alertKey: 'highSignIn' },
  preview_down: { priority: 'high', badge: 'Preview down', blocker: true, snoozable: true, group: 'system', alertKey: 'highPreviewDown' },
  baseline_failed: { priority: 'high', badge: 'Main checks failed', blocker: true, snoozable: true, group: 'system', alertKey: 'highBaselineFailed' },
  reminder: { priority: 'high', badge: 'Reminder', blocker: false, snoozable: true, group: 'reminders', alertKey: 'highReminder' },
} as const satisfies Record<string, InboxTypeRule & { readonly alertKey: `${InboxPriority}${string}` }>;

export type InboxAlertKey = (typeof INBOX_TYPES)[keyof typeof INBOX_TYPES]['alertKey'];

const GROUP_OF_ALERT = Object.fromEntries(Object.values(INBOX_TYPES).map((rule) => [rule.alertKey, rule.group])) as Record<InboxAlertKey, InboxGroup>;

/** The group an item of this type is listed under. */
export const inboxGroupOf = (alertKey: InboxAlertKey): InboxGroup => GROUP_OF_ALERT[alertKey];

/** The owner's alert switches, one per type, grouped by the priority their name starts with. */
export const INBOX_ALERT_KEYS = Object.values(INBOX_TYPES).map((rule) => rule.alertKey) as [InboxAlertKey, ...InboxAlertKey[]];

const BLOCKING = new Set<InboxAlertKey>(Object.values(INBOX_TYPES).filter((rule) => rule.blocker).map((rule) => rule.alertKey));

/** Whether an item of this type still stops work. */
export const isBlockingAlert = (alertKey: InboxAlertKey): boolean => BLOCKING.has(alertKey);

/** Host-sourced GitHub pull-request alerts: dismissible and undoable, never snoozed (the PR changing is what brings one back). */
export const GITHUB_ALERT_KINDS = ['github_ci', 'github_review', 'github_conflict'] as const;

type InboxRule = InboxTypeRule & { readonly alertKey: InboxAlertKey };

/** Wire identities can share a preference or represent different stages of the same run. */
export const INBOX_WIRE_RULES: ReadonlyMap<string, readonly InboxRule[]> = new Map<string, readonly InboxRule[]>([
  ['question', [INBOX_TYPES.question]],
  ['approval', [INBOX_TYPES.approval]],
  ['worker_join', [{ ...INBOX_TYPES.approval, badge: 'Worker request' }]],
  ['slice', [INBOX_TYPES.held_build]],
  ['playbook', [INBOX_TYPES.approval, INBOX_TYPES.failed_run]],
  ['release', [INBOX_TYPES.release]],
  ['chat', [INBOX_TYPES.reminder]],
  ['sign_in', [INBOX_TYPES.sign_in]],
  ['preview_down', [INBOX_TYPES.preview_down]],
  ['baseline', [INBOX_TYPES.baseline_failed]],
  ...GITHUB_ALERT_KINDS.map((kind) => [kind, [INBOX_TYPES[kind]]] as const),
]);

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
  | { readonly to: 'preview' | 'lead' }
  | { readonly to: 'work'; readonly panel: 'checks' }
  | { readonly to: 'settings'; readonly section: 'subscriptions' | 'workers' }
  | { readonly to: 'releases'; readonly releaseId?: string }
  | { readonly to: 'chat'; readonly sessionId: string }
  | { readonly to: 'worktree'; readonly sessionId: string }
  | { readonly to: 'slice'; readonly sliceId: string }
  | { readonly to: 'run'; readonly runId: string };

interface Linked {
  readonly kind: string;
  readonly sessionId?: string | undefined;
  readonly paired?: true | undefined;
  readonly sliceId?: string | undefined;
  readonly runId?: string | undefined;
  readonly releaseId?: string | undefined;
}

export type InboxSenderKind = 'lead' | 'worktree' | 'build' | 'playbook' | 'release' | 'github' | 'worker' | 'host';

/** A question or approval inherits its sender from the work that asked it. */
function senderSource({ kind, paired, releaseId, runId, sliceId }: Linked): string {
  if (kind !== 'question' && kind !== 'approval') return kind;
  if (paired) return 'chat';
  if (releaseId !== undefined) return 'release';
  if (runId !== undefined) return 'playbook';
  if (sliceId !== undefined) return 'slice';
  return 'chat';
}

export function inboxSenderOf(item: Linked & { readonly prNumber?: number | undefined }): {
  kind: InboxSenderKind; label: string;
} {
  const kind = senderSource(item);
  const { paired, prNumber } = item;
  if (kind.startsWith('github_')) return { kind: 'github', label: prNumber === undefined ? 'GitHub' : `GitHub · PR #${prNumber}` };
  if (kind === 'chat') return paired ? { kind: 'worktree', label: 'Worktree' } : { kind: 'lead', label: 'Lead' };
  if (kind === 'release') return { kind: 'release', label: 'Release' };
  if (kind === 'playbook') return { kind: 'playbook', label: 'Playbook' };
  if (kind === 'slice') return { kind: 'build', label: 'Build' };
  if (kind === 'worker_join') return { kind: 'worker', label: 'Worker' };
  return { kind: 'host', label: 'Host' };
}

/** Kinds whose destination is fixed, whatever else the item refers to. */
const FIXED: Readonly<Record<string, InboxDestination>> = {
  baseline: { to: 'work', panel: 'checks' },
  preview_down: { to: 'preview' },
  sign_in: { to: 'settings', section: 'subscriptions' },
  worker_join: { to: 'settings', section: 'workers' },
};

export function inboxDestination({ kind, sessionId, paired, sliceId, runId, releaseId }: Linked): InboxDestination {
  const fixed = Object.hasOwn(FIXED, kind) ? FIXED[kind] : undefined;
  if (fixed) return fixed;
  if (kind === 'release' || releaseId !== undefined) return { to: 'releases', ...(releaseId ? { releaseId } : {}) };
  // Other cards and playbooks are answered in chat, even when they are about one build.
  // A pairing conversation is kept out of Lead's chats, so it opens in its own workspace.
  if (sessionId !== undefined) return paired ? { to: 'worktree', sessionId } : { to: 'chat', sessionId };
  if (sliceId !== undefined) return { to: 'slice', sliceId };
  // A run with no chat, however old, opens in the run inspector by its id.
  if (runId !== undefined) return { to: 'run', runId };
  return { to: 'lead' };
}
