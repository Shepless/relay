// The server's one gate for project notifications: an engine says what happened (`notify.event`) and this decides,
// against the owner's settings in `global.db` and whether a tab is viewing that chat, whether a Web Push goes out.
import type { EngineToServer, RpcOutput } from '@relay-v3/contract';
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

type HostEvent = 'updateAvailable' | 'previewFailed';
const HOST_URLS: Record<HostEvent, (projectId: string | null) => string> = {
  updateAvailable: () => '/#/settings/server',
  previewFailed: (projectId) => (projectId === null ? '/#/home' : `/#/p/${encodeURIComponent(projectId)}/preview`),
};

interface NotificationOptions {
  readonly settings: () => Settings;
  /** Whether a socket's visible tab is viewing the chat now. */
  readonly isWatched: (projectId: string, sessionId: string) => boolean;
  readonly push: Pick<WebPush, 'dispatch'>;
}

/** Sends each project notification by Web Push at most once, unless the owner is looking at it or turned it off. */
export class NotificationService {
  /** Event ids already weighed, oldest first (a `Set` keeps insertion order). */
  private readonly seen = new Set<string>();

  constructor(private readonly options: NotificationOptions) {}

  /** Weighs one engine event; answers whether a push was sent for it. */
  async notify(projectId: string, event: NotifyEvent): Promise<boolean> {
    const key = `${projectId}\0${event.eventId}`;
    if (this.seen.has(key)) return false;
    this.remember(key);
    if (event.sessionId !== null && this.options.isWatched(projectId, event.sessionId)) return false;
    const settings = this.options.settings();
    if (settings.notify === false || settings.notifyEvents?.[event.event] === false) return false;
    await this.options.push.dispatch({ title: event.title, body: event.body, tag: event.eventId, url: urlOf(projectId, event) });
    return true;
  }

  /** A host-level event (an update, a failed preview): the same once-only and settings gates, with no chat to watch. */
  async notifyHost(event: HostEvent, eventId: string, message: { title: string; body: string }, projectId: string | null = null): Promise<boolean> {
    const key = `host\0${event}\0${eventId}`;
    if (this.seen.has(key)) return false;
    this.remember(key);
    const settings = this.options.settings();
    if (settings.notify === false || settings.notifyEvents?.[event] === false) return false;
    await this.options.push.dispatch({ ...message, tag: `${event}:${eventId}`, url: HOST_URLS[event](projectId) });
    return true;
  }

  private remember(key: string): void {
    this.seen.add(key);
    if (this.seen.size <= REMEMBERED) return;
    const oldest = this.seen.values().next().value;
    if (oldest !== undefined) this.seen.delete(oldest);
  }
}
