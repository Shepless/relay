// Test-only: one multi-project scenario with its host alerts, shared by the server's and the browser's Inbox parity tests.
// The server proves these events make `PARITY_VIEW` and one alert per High item; the browser proves every surface reads
// that view alike. So neither side can drift without one of them failing.
import { INBOX_TYPES } from './inbox-policy';
import type { GlobalInbox, InboxHead, InboxItem, ProjectInbox } from './rpc/inbox';

export const PARITY_NOW = 10_000;

/** How many High items wait, per project and for the host alone. */
export const PARITY_HIGH = { 'p-a': 4, 'p-b': 2, host: 1 } as const;

function reported(type: keyof typeof INBOX_TYPES, kind: string, title: string, occurredAt: number): InboxItem {
  const { priority, badge, blocker, alertKey } = INBOX_TYPES[type];
  return {
    kind, entityId: title, occurrence: '1', title, subtitle: 'Lead', occurredAt, readAt: null,
    priority, badge, alertKey, canDismiss: !blocker, canSnooze: true, actions: [{ verb: 'open', label: 'Open' }],
  };
}

/** What each project's engine reports, newest first. */
const ITEMS: Readonly<Record<'p-a' | 'p-b', readonly InboxItem[]>> = {
  'p-a': [
    reported('question', 'question', 'Which colour?', 500),
    reported('held_build', 'slice', 'Checkout build', 400),
    reported('failed_run', 'playbook', 'Nightly audit', 300),
  ],
  'p-b': [
    reported('approval', 'approval', 'Ship the plan?', 450),
    reported('reminder', 'chat', 'Check the deploy', 350),
  ],
};

const headOf = (items: readonly InboxItem[]): InboxHead => ({
  items: items.map((item) => ({ ...item, snoozedUntil: null })),
  counts: { high: items.filter((item) => item.priority === 'high').length },
});

export const PARITY_HEADS = { 'p-a': headOf(ITEMS['p-a']), 'p-b': headOf(ITEMS['p-b']) };

/** What the host raises itself: a lapsed sign-in, and `p-a`'s crashed preview. */
const HOST: NonNullable<GlobalInbox['host']> = {
  items: [
    {
      item: {
        kind: 'sign_in', entityId: 'claude', occurrence: String(PARITY_NOW), title: 'Claude Code sign-in expired',
        subtitle: 'Sign in again to keep work running', occurredAt: PARITY_NOW, readAt: null, priority: 'high', badge: 'Sign-in expired',
        alertKey: 'highSignIn', canDismiss: false, canSnooze: true, actions: [{ verb: 'sign_in', label: 'Sign in' }],
      },
    },
    {
      projectId: 'p-a',
      item: {
        kind: 'preview_down', entityId: 'p-a', occurrence: '900', title: 'Preview stopped working', subtitle: 'Restart it, or open it to see why',
        occurredAt: 900, readAt: null, priority: 'high', badge: 'Preview down', alertKey: 'highPreviewDown', canDismiss: false, canSnooze: true,
        actions: [{ verb: 'restart_preview', label: 'Restart preview' }, { verb: 'open', label: 'Open preview' }],
      },
    },
  ],
  snoozed: [],
};

/** The `globalInbox` view those events make. A project's count includes its crashed preview, which is listed under `host`. */
export const PARITY_VIEW: GlobalInbox = {
  host: HOST,
  projects: (['p-a', 'p-b'] as const).map((projectId) => ({
    projectId, syncedAt: PARITY_NOW, stale: false, counts: { high: PARITY_HIGH[projectId] }, items: [...ITEMS[projectId]],
  })),
};

/** The live page has one older question beyond the rows it carries. */
export const PARITY_LIVE: ProjectInbox = {
  items: [ITEMS['p-a'][0]!],
  counts: { high: 2, normal: 0, low: 0 },
  more: [{ source: 'question', at: 500, id: ITEMS['p-a'][0]!.entityId }],
  snoozed: [{ item: ITEMS['p-a'][1]!, until: PARITY_NOW + 300 }],
};

/** One project shares the host's worker and sign-in decisions, but never another project's pulls or preview. */
function loginAlerts(projectId: string) {
  return ([
    ['github_ci', 'red', 'Checks failed on pull request #7', 'Fix'],
    ['github_conflict', 'merge', 'Pull request #7 has a merge conflict', 'Fix'],
    ['github_review', 'comment', 'New review comment on pull request #7', 'Open'],
  ] as const).map(([kind, fingerprint, title, label]) => ({
    projectId, url: 'https://github.com/o/r/pull/7', prNumber: 7, fingerprint,
    item: {
      ...reported(kind, kind, title, PARITY_NOW), entityId: projectId + '#7', occurrence: fingerprint,
      subtitle: 'Login', canSnooze: false, actions: [{ verb: 'open' as const, label }],
    },
  }));
}

const worker: { item: InboxItem } = {
  item: {
    ...reported('approval', 'worker_join', 'box wants to join as a worker', 5), entityId: 'join', occurrence: 'join',
    subtitle: 'Approve only if it shows the check code ABC234', badge: 'Worker request',
    actions: [{ verb: 'approve', label: 'Approve worker' }, { verb: 'deny', label: 'Deny' }],
  },
};
const preview = (projectId: string) => ({ projectId, item: { ...HOST.items[1]!.item, entityId: projectId } });
const login = loginAlerts('p1');
const other = loginAlerts('p-b');
const sleeping = [
  { ...preview('p1'), until: PARITY_NOW + 100 },
  { item: HOST.items[0]!.item, until: PARITY_NOW + 200 },
];
export const PARITY_HOST: NonNullable<GlobalInbox['host']> = {
  items: [...login.flatMap((entry, i) => [other[i]!, entry]), preview('p-b'), worker], snoozed: sleeping,
};

const open: typeof PARITY_HOST.items = [...login, worker];
export const PARITY_DECISIONS = {
  items: open.map(({ item, ...details }) => ({ ...item, ...details })),
  snoozed: sleeping.map(({ item, until, ...details }) => ({ item: { ...item, ...details }, until })),
  destinations: [{ to: 'lead' }, { to: 'lead' }, { to: 'lead' }, { to: 'settings', section: 'workers' },
    { to: 'preview' }, { to: 'settings', section: 'subscriptions' }],
};

/** Single-row host replies force the tool to advance each stream independently. */
export function parityPage(index = 0, snoozedIndex = 0) {
  const position = ({ priority, kind, entityId, occurredAt, occurrence }: InboxItem) => ({ priority, kind, entityId, occurredAt, occurrence });
  const asleep = sleeping[snoozedIndex]!;
  return {
    items: [open[index]!], snoozed: [asleep], counts: { open: open.length, snoozed: sleeping.length },
    next: index + 1 < open.length ? position(open[index]!.item) : null,
    snoozedNext: snoozedIndex + 1 < sleeping.length ? { ...position(asleep.item), until: asleep.until } : null,
  };
}
