import { readNotificationPrefs } from '../app/engine/settings';
import { shouldNotify } from '../shared/notifications';
import { readHomeSettings } from './serverNoEngine';
import type { NotificationPayload, NotifyContext } from './serverTypes';

/** Sends a notification to Web Push and every open client, when the owner's preferences ask for its event. */
export function dispatchNotification(ctx: NotifyContext, payload: NotificationPayload): boolean {
  const { state, homeDir, webPush } = ctx;
  if (!payload.event) {
    return false;
  }
  const { notify, notifyEvents } = readNotificationPrefs(readHomeSettings(homeDir));
  if (!shouldNotify(notify, notifyEvents, payload.event)) {
    return false;
  }
  void webPush.sendAll({
    title: payload.title,
    body: payload.body,
    url: payload.url,
    tag: payload.tag,
  });
  for (const client of state.clients) {
    if (!client.ws.closed) {
      client.ws.sendJson({
        ch: 'shell',
        type: 'notify',
        title: payload.title,
        body: payload.body,
        tag: payload.tag,
        url: payload.url,
        event: payload.event,
      });
    }
  }
  return true;
}
