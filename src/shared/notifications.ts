/**
 * Single source of truth for Relay's curated notification categories, groups, defaults, normalization, and filtering.
 * Pure contract (no Node or VS Code imports) shared by the engine, headless server, and webview UI.
 */

export const NOTIFICATION_EVENT_KEYS = [
  'questions',
  'failures',
  'usageLimit',
  'releaseReady',
  'milestoneReleased',
  'sliceCompleted',
  'updateAvailable',
  'previewFailed',
  'leadReplied',
] as const;

export type NotificationEvent = (typeof NOTIFICATION_EVENT_KEYS)[number];
export type NotificationGroup = 'attention' | 'updates';
export type NotificationEventPrefs = Record<NotificationEvent, boolean>;

export interface NotificationGroupMeta {
  readonly id: NotificationGroup;
  readonly label: string;
  readonly description: string;
}

export interface NotificationEventMeta {
  readonly key: NotificationEvent;
  readonly group: NotificationGroup;
  readonly label: string;
  readonly description: string;
  readonly defaultEnabled: boolean;
}

export const NOTIFICATION_GROUPS: readonly NotificationGroupMeta[] = [
  {
    id: 'attention',
    label: 'Needs your attention',
    description: 'Things waiting for your answer, decision, or go-ahead.',
  },
  {
    id: 'updates',
    label: 'Progress & updates',
    description: 'Milestones, slices, previews, replies, and Relay updates.',
  },
];

export const NOTIFICATION_EVENTS: readonly NotificationEventMeta[] = [
  {
    key: 'questions',
    group: 'attention',
    label: 'Questions & decisions',
    description: 'An agent asks a question or needs a decision to keep going.',
    defaultEnabled: true,
  },
  {
    key: 'failures',
    group: 'attention',
    label: 'Failures & stuck work',
    description: 'A slice, milestone, release, or chat failed or could not settle.',
    defaultEnabled: true,
  },
  {
    key: 'usageLimit',
    group: 'attention',
    label: 'Usage limits',
    description: 'An AI tool ran out of allowance and stopped work.',
    defaultEnabled: true,
  },
  {
    key: 'releaseReady',
    group: 'attention',
    label: 'Ready to release',
    description: 'A milestone finished its slices and is waiting for your go.',
    defaultEnabled: true,
  },
  {
    key: 'milestoneReleased',
    group: 'updates',
    label: 'Milestone released',
    description: 'A milestone release finished and shipped.',
    defaultEnabled: true,
  },
  {
    key: 'sliceCompleted',
    group: 'updates',
    label: 'Slice completed',
    description: 'A slice passed its checks and was merged.',
    defaultEnabled: false,
  },
  {
    key: 'updateAvailable',
    group: 'updates',
    label: 'Relay update available',
    description: 'A newer version of Relay is ready to install.',
    defaultEnabled: false,
  },
  {
    key: 'previewFailed',
    group: 'updates',
    label: 'App preview failed',
    description: 'The running product stopped unexpectedly or failed to start.',
    defaultEnabled: false,
  },
  {
    key: 'leadReplied',
    group: 'updates',
    label: 'Lead finished replying',
    description: 'Lead finished a reply in the project chat.',
    defaultEnabled: false,
  },
];

export const DEFAULT_NOTIFICATION_PREFS: NotificationEventPrefs = Object.freeze(
  Object.fromEntries(NOTIFICATION_EVENTS.map((entry) => [entry.key, entry.defaultEnabled])) as NotificationEventPrefs,
);

const EVENT_SET = new Set<string>(NOTIFICATION_EVENT_KEYS);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Merges a partial or untrusted `notifyEvents` object onto `base` (defaults to `DEFAULT_NOTIFICATION_PREFS`),
 * returning a complete map with all 9 boolean event keys.
 */
export function normalizeNotificationPrefs(
  raw?: unknown,
  base: Partial<NotificationEventPrefs> = DEFAULT_NOTIFICATION_PREFS,
): NotificationEventPrefs {
  const source = isPlainRecord(raw) ? raw : undefined;
  const fallback = base === DEFAULT_NOTIFICATION_PREFS ? DEFAULT_NOTIFICATION_PREFS : isPlainRecord(base) ? base : DEFAULT_NOTIFICATION_PREFS;
  const out = {} as NotificationEventPrefs;
  for (const key of NOTIFICATION_EVENT_KEYS) {
    if (source && typeof source[key] === 'boolean') {
      out[key] = source[key];
    } else if (typeof fallback[key] === 'boolean') {
      out[key] = fallback[key];
    } else {
      out[key] = DEFAULT_NOTIFICATION_PREFS[key];
    }
  }
  return out;
}

/**
 * Returns whether an outgoing notification for `event` should be sent given the master `notify` switch and
 * per-event preferences.
 */
export function shouldNotify(
  masterEnabled: boolean,
  prefs: Partial<NotificationEventPrefs> | null | undefined,
  event: NotificationEvent,
): boolean {
  if (!masterEnabled || !EVENT_SET.has(event)) {
    return false;
  }
  if (prefs && typeof prefs[event] === 'boolean') {
    return prefs[event];
  }
  return DEFAULT_NOTIFICATION_PREFS[event];
}
