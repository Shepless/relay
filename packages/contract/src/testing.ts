// Test-only: one multi-project scenario with its host alerts, shared by the server's and the browser's Inbox parity tests.
// The server proves these events make `PARITY_VIEW` and one alert per High item; the browser proves every surface reads
// that view alike. So neither side can drift without one of them failing.
import { INBOX_TYPES } from './inbox-policy';
import type { GlobalInbox, InboxHead, InboxItem } from './rpc/inbox';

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
    reported('reply', 'chat', 'A plain reply', 200),
  ],
  'p-b': [
    reported('approval', 'approval', 'Ship the plan?', 450),
    reported('reminder', 'chat', 'Check the deploy', 350),
    reported('shipped', 'release', 'Version 2', 250),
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
        actions: [{ verb: 'restart_preview', label: 'Restart' }, { verb: 'open', label: 'Open preview' }],
      },
    },
  ],
  snoozed: [],
  done: [],
};

/** The `globalInbox` view those events make. A project's count includes its crashed preview, which is listed under `host`. */
export const PARITY_VIEW: GlobalInbox = {
  host: HOST,
  projects: (['p-a', 'p-b'] as const).map((projectId) => ({
    projectId, syncedAt: PARITY_NOW, stale: false, counts: { high: PARITY_HIGH[projectId] }, items: [...ITEMS[projectId]],
  })),
};
