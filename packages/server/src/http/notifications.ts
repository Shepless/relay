// The server's one gate for project and host notifications: an engine or host watcher says what happened and this
// decides, against the owner's settings in `global.db` and whether a tab is viewing that chat, whether a desktop toast
// and Web Push go out.
import type { EngineToServer, RpcOutput, ServerToast } from '@relay-v3/contract';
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

type HostEvent = 'updateAvailable' | 'previewFailed' | 'highLoad';
const HOST_URLS: Record<HostEvent, (projectId: string | null) => string> = {
  updateAvailable: () => '/#/?settings=server.updates',
  previewFailed: (projectId) => (projectId === null ? '/#/home' : `/#/p/${encodeURIComponent(projectId)}/preview`),
  highLoad: () => '/#/?settings=server.resources',
};

const EVENT_TONE: Record<NotifyEvent['event'] | HostEvent, ServerToast['tone']> = {
  failures: 'error',
  previewFailed: 'error',
  usageLimit: 'warning',
  highLoad: 'warning',
  questions: 'warning',
  sliceCompleted: 'success',
  milestoneReleased: 'success',
  releaseReady: 'info',
  updateAvailable: 'info',
  leadReplied: 'info',
};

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

/** Sends each project or host notification at most once, unless the owner is looking at it or turned it off. */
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

  /** A host-level event (an update, a failed preview, sustained high load): the same once-only and settings gates, with no chat to watch. */
  async notifyHost(
    event: HostEvent,
    eventId: string,
    message: { title: string; body: string; tone?: ServerToast['tone'] },
    projectId: string | null = null,
  ): Promise<boolean> {
    const key = `host\0${event}\0${eventId}`;
    if (this.seen.has(key)) return false;
    this.remember(key);
    const settings = this.options.settings();
    if (settings.notify === false || settings.notifyEvents?.[event] === false) return false;
    const url = HOST_URLS[event](projectId);
    const tag = `${event}:${eventId}`;
    const title = projectId === null ? message.title : this.titleOf(projectId, message.title);
    this.options.onToast?.({
      type: 'server.toast',
      id: tag,
      event,
      tone: message.tone ?? EVENT_TONE[event],
      title,
      body: message.body,
      url,
      at: (this.options.now ?? Date.now)(),
    });
    await this.options.push.dispatch({ title, body: message.body, tag, url, ...(projectId !== null && this.iconOf(projectId)) });
    return true;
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
