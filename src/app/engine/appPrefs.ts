import { THEMES, type Theme } from '../../shared/contracts/webviewProtocol';
import { type NotificationEventPrefs } from '../../shared/notifications';
import { SettingsFiles } from './settings';

export function themeFrom(settings: SettingsFiles): Theme {
  const theme = settings.value('theme');
  return (THEMES as readonly unknown[]).includes(theme) ? (theme as Theme) : 'original';
}

export function appPrefsFrom(settings: SettingsFiles) {
  return {
    theme: themeFrom(settings),
    startAtLogin: settings.value('startAtLogin') !== false,
    ...settings.notificationPrefs(),
  };
}

export function writeAppPrefs(
  settings: SettingsFiles,
  chosen: { startAtLogin?: boolean; notify?: boolean; notifyEvents?: Partial<NotificationEventPrefs> },
): void {
  if (typeof chosen.startAtLogin === 'boolean') {
    settings.write('startAtLogin', chosen.startAtLogin);
  }
  if (typeof chosen.notify === 'boolean') {
    settings.write('notify', chosen.notify);
  }
  if (chosen.notifyEvents && typeof chosen.notifyEvents === 'object' && !Array.isArray(chosen.notifyEvents)) {
    settings.write('notifyEvents', chosen.notifyEvents);
  }
}

export function broadcastAppPrefs(settings: SettingsFiles, send: (message: unknown) => void): () => void {
  let told = JSON.stringify(appPrefsFrom(settings));
  send({ type: 'prefs', ...appPrefsFrom(settings) });
  return settings.onChange(() => {
    const current = appPrefsFrom(settings);
    const encoded = JSON.stringify(current);
    if (encoded !== told) {
      told = encoded;
      send({ type: 'prefs', ...current });
    }
  });
}
