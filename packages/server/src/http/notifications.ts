// The server's one gate for notifications: an engine says what happened, or an Inbox item newly needs sending, and this
// decides, against the owner's settings in `global.db` and whether a tab is viewing that chat, whether a desktop toast
// and Web Push go out.
import { inboxDestination, type EngineToServer, type InboxAlertKey, type InboxItem, type RpcOutput, type ServerToast } from '@relay-v3/contract';
import { projectMonogramIconPath } from './monogram-icon';
import type { WebPush } from './push';

type NotifyEvent = Extract<EngineToServer, { type: 'notify.event' }>;
type Settings = RpcOutput<'global.settings.get'>['settings'];

/** How many event ids are remembered: enough to cover any engine's retries, bounded however long the host runs. */
const REMEMBERED = 500;
/** The page a notification opens: the screen its event names (Lead's chat by default), the slice deep-linked on Work. */
function urlOf(projectId: string, event: NotifyEvent): string {
  const base = `/#/p/${encodeURIComponent(projectId)}`;
  if (event.route === 'releases') return `${base}/releases`;
  if (event.route === 'work') return event.sliceId === undefined ? `${base}/work` : `${base}/work?slice=${encodeURIComponent(event.sliceId)}`;
  return `${base}/lead`;
}

/** The page an Inbox item's notification opens; one with no project is the host's. */
function itemUrl(projectId: string | null, item: InboxItem): string {
  const to = inboxDestination(item);
  if (to.to === 'settings') return `/#/?settings=${to.section}`;
  if (projectId === null) return '/#/home';
  const base = `/#/p/${encodeURIComponent(projectId)}`;
  if (to.to === 'slice') return `${base}/work?slice=${encodeURIComponent(to.sliceId)}`;
  if (to.to === 'chat') return `${base}/lead?chat=${encodeURIComponent(to.sessionId)}`;
  if (to.to === 'run') return `${base}/lead`;
  return `${base}/${to.to}`;
}

const EVENT_TONE: Record<NotifyEvent['event'], ServerToast['tone']> = {
  failures: 'error',
  usageLimit: 'warning',
  questions: 'warning',
  sliceCompleted: 'success',
  milestoneReleased: 'success',
  releaseReady: 'info',
  leadReplied: 'info',
};

const BROKEN: ReadonlySet<string> = new Set(['preview_down', 'sign_in', 'connection', 'failed_run', 'held_build']);

function itemTone({ kind, priority }: InboxItem): ServerToast['tone'] {
  if (BROKEN.has(kind)) return 'error';
  if (priority === 'high' || kind === 'high_load') return 'warning';
  return priority === 'low' ? 'success' : 'info';
}

interface NotificationOptions {
  readonly settings: () => Settings;
  /** Whether a socket's visible tab is viewing the chat now. */
  readonly isWatched: (projectId: string, sessionId: string) => boolean;
  readonly push: Pick<WebPush, 'dispatch'>;
  /** Broadcasts a gated notification as a live desktop toast over `/ws`. */
  readonly onToast?: (toast: ServerToast) => void;
  readonly now?: () => number;
  /** The project's display name, which leads its notification titles; null for an unknown project. */
  readonly projectName?: (projectId: string) => string | null;
  /** The public path of the project's own PNG icon; null when it has none. */
  readonly projectIconPath?: (projectId: string) => string | null;
}

/** Sends each engine event at most once, unless the owner is looking at it or turned it off. */
export class NotificationService {
  /** Event ids already weighed, oldest first (a `Set` keeps insertion order). */
  private readonly seen = new Set<string>();

  constructor(private readonly options: NotificationOptions) {}

  /** Weighs one engine event; answers whether a notification went out for it. */
  async notify(projectId: string, event: NotifyEvent): Promise<boolean> {
    const key = `${projectId}\0${event.eventId}`;
    if (this.seen.has(key)) return false;
    this.remember(key);
    if (event.sessionId !== null && this.options.isWatched(projectId, event.sessionId)) return false;
    const settings = this.options.settings();
    if (settings.notify === false || settings.notifyEvents?.[event.event] === false) return false;
    const url = urlOf(projectId, event);
    const title = this.titleOf(projectId, event.title);
    this.options.onToast?.({
      type: 'server.toast',
      id: `${projectId}:${event.eventId}`,
      event: event.event,
      tone: EVENT_TONE[event.event],
      title,
      body: event.body,
      url,
      at: (this.options.now ?? Date.now)(),
    });
    await this.options.push.dispatch({ title, body: event.body, tag: event.eventId, url, ...this.iconOf(projectId) });
    return true;
  }

  /**
   * Sends one Inbox item, unless its chat is being viewed or the owner's switch for its type is off. The caller sends
   * each version once: what it has sent is recorded in `global.db`, not here.
   */
  async alert(projectId: string | null, item: InboxItem): Promise<boolean> {
    const { alertKey } = item;
    if (alertKey === undefined || !this.wanted(projectId, alertKey, item.sessionId)) return false;
    const url = itemUrl(projectId, item);
    const tag = `${projectId ?? 'host'}:${item.kind}:${item.entityId}:${item.occurrence}`;
    const title = projectId === null ? item.title : this.titleOf(projectId, item.title);
    this.options.onToast?.({
      type: 'server.toast',
      id: tag,
      event: alertKey,
      tone: itemTone(item),
      title,
      body: item.subtitle,
      url,
      at: (this.options.now ?? Date.now)(),
    });
    await this.options.push.dispatch({ title, body: item.subtitle, tag, url, ...(projectId !== null && this.iconOf(projectId)) });
    return true;
  }

  private wanted(projectId: string | null, alertKey: InboxAlertKey, sessionId: string | undefined): boolean {
    if (projectId !== null && sessionId !== undefined && this.options.isWatched(projectId, sessionId)) return false;
    const settings = this.options.settings();
    return settings.notify !== false && settings.notifyEvents?.[alertKey] === true;
  }

  /** `<project> - <title>`, unless the title already names the project that way or there is no name to add. */
  private titleOf(projectId: string, title: string): string {
    const name = this.options.projectName?.(projectId);
    if (!name || title === name || title.startsWith(`${name} - `)) return title;
    return `${name} - ${title}`;
  }

  /** The project's own icon, else its monogram, as the push's picture; none for a project with neither. */
  private iconOf(projectId: string): { icon?: string } {
    const custom = this.options.projectIconPath?.(projectId);
    if (custom) return { icon: custom };
    const name = this.options.projectName?.(projectId);
    return name ? { icon: projectMonogramIconPath(name) } : {};
  }

  private remember(key: string): void {
    this.seen.add(key);
    if (this.seen.size <= REMEMBERED) return;
    const oldest = this.seen.values().next().value;
    if (oldest !== undefined) this.seen.delete(oldest);
  }
}
