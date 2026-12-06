import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '../../Button';
import { Chip, Hint, Label, Spinner, Switch } from '../../kit';
import { getWebPushState, subscribeWebPush, unsubscribeWebPush } from '../../webClient';
import { NOTIFICATION_EVENTS, NOTIFICATION_GROUPS, normalizeNotificationPrefs, type NotificationEvent } from '../../../../src/shared/notifications';
import { hostCapabilities } from '../../hostCapabilities';
import { FieldRow, FieldRows } from '../FieldRow';
import { Feedback, type useFeedback } from '../../feedback';
import type { AppPrefs } from '../Sections';

export type WebPushSnapshot = {
  supported: boolean;
  subscribed: boolean;
  permission: NotificationPermission | 'unsupported';
};

export function readBrowserPermission(fallback: NotificationPermission | 'unsupported'): NotificationPermission | 'unsupported' {
  if (typeof Notification !== 'undefined' && typeof Notification.permission === 'string') {
    return Notification.permission;
  }
  return fallback;
}

export async function showLocalBrowserNotification(): Promise<boolean> {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
    return false;
  }
  const title = 'Relay · Test notification';
  const body = 'Notifications are working on this device.';
  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg && typeof reg.showNotification === 'function') {
        await reg.showNotification(title, {
          body,
          icon: '/resources/icon-192.png',
          tag: 'relay:test',
          data: { url: '/settings/notifications' },
        });
        return true;
      }
    } catch {
      // Fall back to window.Notification
    }
  }
  try {
    new Notification(title, { body, tag: 'relay:test' });
    return true;
  } catch {
    return false;
  }
}

export function NotificationsTab({
  appPrefs,
  feedback,
  onToggleNotify,
  onToggleEvent,
}: {
  appPrefs: AppPrefs;
  feedback: ReturnType<typeof useFeedback>;
  onToggleNotify(on: boolean): void;
  onToggleEvent(event: NotificationEvent, on: boolean): void;
}) {
  const caps = hostCapabilities();
  const desktop = typeof window !== 'undefined'
    ? (window as unknown as { relayDesktop?: { notify?(payload: { title: string; body: string; url?: string }): void } }).relayDesktop
    : undefined;
  const hasDesktopNotify = typeof desktop?.notify === 'function';
  const showWebPush = caps.isWeb && !hasDesktopNotify;
  const [pushState, setPushState] = useState<WebPushSnapshot | null>(null);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushNote, setPushNote] = useState<string | undefined>();
  const [testingPush, setTestingPush] = useState(false);
  const mountedRef = useRef(true);

  const refreshPushState = useCallback(async () => {
    if (hasDesktopNotify) {
      if (mountedRef.current) {
        setPushState({ supported: false, subscribed: false, permission: readBrowserPermission('granted') });
      }
      return;
    }
    const next = await getWebPushState();
    if (mountedRef.current) {
      setPushState({
        supported: next.supported,
        subscribed: next.subscribed,
        permission: readBrowserPermission(next.permission),
      });
    }
  }, [hasDesktopNotify]);

  useEffect(() => {
    mountedRef.current = true;
    void refreshPushState();
    return () => {
      mountedRef.current = false;
    };
  }, [refreshPushState]);

  const togglePush = async () => {
    if (!pushState || pushBusy) {
      return;
    }
    setPushBusy(true);
    setPushNote(undefined);
    feedback.clear();
    try {
      if (pushState.subscribed) {
        const res = await unsubscribeWebPush();
        if (!mountedRef.current) {
          return;
        }
        await refreshPushState();
        if (!mountedRef.current) {
          return;
        }
        if (res.ok) {
          setPushNote(res.message ?? 'Push notifications disabled on this device.');
        } else {
          setPushNote(res.message ?? 'Could not disable push notifications.');
        }
      } else {
        const res = await subscribeWebPush();
        if (!mountedRef.current) {
          return;
        }
        await refreshPushState();
        if (!mountedRef.current) {
          return;
        }
        setPushNote(res.ok ? 'Push notifications enabled on this device.' : (res.message ?? 'Could not enable push notifications.'));
      }
    } catch (err) {
      if (mountedRef.current) {
        setPushNote(err instanceof Error ? err.message : 'Could not update push notifications.');
      }
    } finally {
      if (mountedRef.current) {
        setPushBusy(false);
      }
    }
  };

  const requestBrowserPermission = async () => {
    if (pushBusy || typeof Notification === 'undefined' || typeof Notification.requestPermission !== 'function') {
      return;
    }
    setPushBusy(true);
    setPushNote(undefined);
    feedback.clear();
    try {
      const permission = await Notification.requestPermission();
      if (!mountedRef.current) {
        return;
      }
      setPushState((prev) => (prev ? { ...prev, permission } : { supported: false, subscribed: false, permission }));
      setPushNote(
        permission === 'granted'
          ? 'Browser notifications allowed on this device.'
          : 'Notification permission was not granted.',
      );
    } catch (err) {
      if (mountedRef.current) {
        setPushNote(err instanceof Error ? err.message : 'Could not request notification permission.');
      }
    } finally {
      if (mountedRef.current) {
        setPushBusy(false);
      }
    }
  };

  const sendTestNotification = async () => {
    if (testingPush) {
      return;
    }
    setTestingPush(true);
    feedback.clear();
    try {
      if (caps.isWeb) {
        let serverDelivered = false;
        let serverMessage: string | undefined;
        try {
          const res = await fetch('/api/push/test', {
            method: 'POST',
            headers: { 'X-Relay-Action': '1' },
          });
          const data = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string };
          serverMessage = data.message;
          serverDelivered = Boolean(res.ok && data.ok);
        } catch (err) {
          serverMessage = err instanceof Error ? err.message : 'Could not reach server to send test notification.';
        }

        let localDelivered = false;
        if (hasDesktopNotify) {
          desktop!.notify!({
            title: 'Relay · Test notification',
            body: 'Notifications are working on this device.',
            url: '/settings/notifications',
          });
          localDelivered = true;
        } else if (!pushState?.subscribed) {
          localDelivered = await showLocalBrowserNotification();
        }

        if (mountedRef.current) {
          if (serverDelivered && localDelivered) {
            feedback.done(
              hasDesktopNotify
                ? (serverMessage ? `${serverMessage} Also sent on this device.` : 'Sent test notification.')
                : (serverMessage ? `${serverMessage} Also sent local browser notification.` : 'Sent local browser test notification.'),
            );
          } else if (serverDelivered) {
            feedback.done(serverMessage || 'Sent test notification.');
          } else if (localDelivered) {
            feedback.done(hasDesktopNotify ? 'Sent test notification on this device.' : 'Sent local browser test notification.');
          } else {
            feedback.fail(serverMessage || 'Could not send test notification.');
          }
        }
        return;
      }

      if (hasDesktopNotify) {
        desktop!.notify!({
          title: 'Relay · Test notification',
          body: 'Notifications are working on this device.',
          url: '/settings/notifications',
        });
        if (mountedRef.current) {
          feedback.done('Sent test notification.');
        }
        return;
      }
      if (typeof Notification !== 'undefined') {
        if (Notification.permission === 'default' && typeof Notification.requestPermission === 'function') {
          const nextPerm = await Notification.requestPermission();
          if (mountedRef.current) {
            setPushState((prev) => (prev ? { ...prev, permission: nextPerm } : prev));
          }
        }
        if (await showLocalBrowserNotification()) {
          if (mountedRef.current) {
            feedback.done('Sent test notification.');
          }
          return;
        }
      }
      if (mountedRef.current) {
        feedback.fail('Notifications are not permitted on this device.');
      }
    } finally {
      if (mountedRef.current) {
        setTestingPush(false);
      }
    }
  };

  const masterEnabled = appPrefs.notify;
  const eventPrefs = normalizeNotificationPrefs(appPrefs.notifyEvents);
  const permission = pushState ? readBrowserPermission(pushState.permission) : 'unsupported';

  const deviceStatusHelp = (() => {
    if (pushNote) {
      return pushNote;
    }
    if (hasDesktopNotify) {
      return masterEnabled
        ? 'Desktop notifications are active on this device.'
        : 'Turn on Notifications above to receive desktop alerts.';
    }
    if (!pushState) {
      return 'Checking browser notification status…';
    }
    if (pushState.supported) {
      if (pushState.subscribed) {
        return 'Subscribed on this device · browser permission granted.';
      }
      if (permission === 'denied') {
        return 'Blocked in browser settings. Allow notifications for this site in your browser to enable Web Push.';
      }
      if (permission === 'granted') {
        return 'Browser permission granted, but Web Push is not subscribed on this device yet.';
      }
      return 'Not enabled on this device yet. Enable Web Push to receive alerts even when Relay is closed.';
    }
    if (showWebPush) {
      if (permission === 'granted') {
        return 'Browser permission granted. Background Web Push is not supported in this browser.';
      }
      if (permission === 'denied') {
        return 'Blocked in browser settings and Web Push is not supported in this browser.';
      }
      if (permission === 'default') {
        return 'Background Web Push is not supported in this browser, but foreground browser notifications can be enabled.';
      }
      return 'Web Push is not supported in this browser (install Relay as an app or open over HTTPS).';
    }
    if (permission === 'denied') {
      return 'Notifications are blocked for Relay in your system settings.';
    }
    return masterEnabled ? 'Desktop notifications are active on this device.' : 'Turn on Notifications above to receive desktop alerts.';
  })();

  return (
    <div className="k-stack rl-narrowcol gs-notify">
      <div className="gs-master">
        <div className="fl">
          <b>Notifications</b>
          <span>{masterEnabled ? 'On this device, from every project. Choose which events alert you below.' : 'Paused across every event and project.'}</span>
        </div>
        <Switch label="Notifications" on={masterEnabled} onChange={onToggleNotify} />
      </div>
      <FieldRows>
        <FieldRow name={showWebPush ? 'Push notifications (this device)' : 'This device'} help={deviceStatusHelp}>
          <div className="ps-ctl">
            {hasDesktopNotify ? (
              <Chip tone={masterEnabled ? 'done' : 'quiet'}>{masterEnabled ? 'Active' : 'Paused'}</Chip>
            ) : !pushState ? (
              <Spinner label="Checking" />
            ) : showWebPush && pushState.supported ? (
              <Button variant={pushState.subscribed ? 'secondary' : 'primary'} disabled={pushBusy} onClick={() => void togglePush()}>
                {pushBusy ? (pushState.subscribed ? 'Disabling…' : 'Enabling…') : pushState.subscribed ? 'Disable on this device' : 'Enable on this device'}
              </Button>
            ) : showWebPush && permission === 'default' && typeof Notification !== 'undefined' && typeof Notification.requestPermission === 'function' ? (
              <Button variant="primary" disabled={pushBusy} onClick={() => void requestBrowserPermission()}>
                {pushBusy ? 'Enabling…' : 'Enable in browser'}
              </Button>
            ) : showWebPush ? (
              <Chip tone={permission === 'granted' ? 'done' : permission === 'denied' ? 'bad' : 'quiet'}>
                {permission === 'granted' ? 'Allowed' : permission === 'denied' ? 'Blocked' : 'Unavailable'}
              </Chip>
            ) : (
              <Chip tone={permission === 'denied' ? 'bad' : masterEnabled ? 'done' : 'quiet'}>
                {permission === 'denied' ? 'Blocked' : masterEnabled ? 'Active' : 'Paused'}
              </Chip>
            )}
          </div>
        </FieldRow>
        <FieldRow name="Test notification" help="Checks this device can show Relay’s notifications right now.">
          <div className="ps-ctl">
            <Button disabled={testingPush} onClick={() => void sendTestNotification()}>
              {testingPush ? 'Sending…' : 'Send test notification'}
            </Button>
          </div>
        </FieldRow>
      </FieldRows>
      <Feedback said={feedback.said} />
      {NOTIFICATION_GROUPS.map((group) => {
        const events = NOTIFICATION_EVENTS.filter((ev) => ev.group === group.id);
        return (
          <div
            key={group.id}
            className={masterEnabled ? 'gs-ngroup' : 'gs-ngroup is-off'}
            aria-disabled={!masterEnabled || undefined}
            inert={!masterEnabled || undefined}
          >
            <Label end={!masterEnabled ? <span className="rl-muted">Paused</span> : undefined}>{group.label}</Label>
            <Hint>{group.description}</Hint>
            <FieldRows>
              {events.map((ev) => (
                <FieldRow key={ev.key} name={ev.label} help={ev.description}>
                  <Switch
                    label={ev.label}
                    on={eventPrefs[ev.key]}
                    onChange={(on) => {
                      if (!masterEnabled) {
                        return;
                      }
                      onToggleEvent(ev.key, on);
                    }}
                  />
                </FieldRow>
              ))}
            </FieldRows>
          </div>
        );
      })}
    </div>
  );
}
