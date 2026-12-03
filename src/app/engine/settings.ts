import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULTS, PROJECT_KEYS, readSettings, type SettingKey } from '../../shared/settings';
import { DEFAULT_NOTIFICATION_PREFS, normalizeNotificationPrefs, type NotificationEventPrefs } from '../../shared/notifications';
import { relayDir } from '../../utils/RelayHome';
import { parseJsonc, withSetting } from './jsonc';

export { withSetting };

/**
 * Relay's own settings (docs/plans/relay-app.md, A.4): `~/.relay/settings.json` for everything, and the
 * project's `settings.json` in its records for what belongs to one project, which wins over the global one.
 * Both are re-read when they change on disk. The rules for each setting are shared with the extension
 * (src/shared/settings.ts).
 */
export const globalSettingsPath = () => path.join(relayDir(), 'settings.json');

function readJson(file: string): Record<string, unknown> {
  try {
    const parsed = parseJsonc(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/** Reads global `notify` and normalized `notifyEvents` from a raw settings object or getter. */
export function readNotificationPrefs(raw: Record<string, unknown> | ((key: string) => unknown)): {
  notify: boolean;
  notifyEvents: NotificationEventPrefs;
} {
  const get = typeof raw === 'function' ? raw : (key: string) => raw[key];
  return {
    notify: get('notify') !== false,
    notifyEvents: normalizeNotificationPrefs(get('notifyEvents')),
  };
}

export class SettingsFiles {
  private global: Record<string, unknown> = {};
  private project: Record<string, unknown> = {};
  private readonly watchers: fs.FSWatcher[] = [];
  private readonly listeners = new Set<() => void>();
  readonly read = readSettings((key) => this.value(key));

  /** Called whenever either file changes on disk, or a setting is saved here. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  constructor(private readonly projectFile: string, private readonly changed: () => void = () => undefined) {
    this.reload();
  }

  value(key: SettingKey | string): unknown {
    if ((PROJECT_KEYS as readonly string[]).includes(key) && key in this.project) {
      return this.project[key];
    }
    return this.global[key];
  }

  reload(): void {
    this.global = readJson(globalSettingsPath());
    this.project = readJson(this.projectFile);
  }

  /** Re-read when either file changes (debounced; the watcher is on each file's folder, so a file made later is seen). */
  watch(): void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changed = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        this.reload();
        this.changed();
        this.listeners.forEach((listener) => listener());
      }, 200);
    };
    for (const file of [globalSettingsPath(), this.projectFile]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try {
        this.watchers.push(fs.watch(path.dirname(file), (_event, name) => name === path.basename(file) && changed()));
      } catch {
        // (without a watcher the settings are still read at start)
      }
    }
  }

  /** Returns the normalized global per-event notification preferences (merged with defaults). */
  notifyEvents(): NotificationEventPrefs {
    return normalizeNotificationPrefs(this.value('notifyEvents'));
  }

  /** Returns the global master notification switch and normalized per-event preferences. */
  notificationPrefs(): { notify: boolean; notifyEvents: NotificationEventPrefs } {
    return readNotificationPrefs((key) => this.value(key));
  }

  /** Saves a setting the owner chose on a screen: in the project's file when it belongs to a project, else the global one. */
  write(key: SettingKey | 'agents' | 'theme' | 'startAtLogin' | 'notify' | 'notifyEvents', value: unknown): void {
    const file = (PROJECT_KEYS as readonly string[]).includes(key) ? this.projectFile : globalSettingsPath();
    const rawText = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    let next = value;
    if (key === 'notifyEvents') {
      // Read the latest on-disk notifyEvents before merging so a partial update never overwrites another engine's write
      let base: NotificationEventPrefs = DEFAULT_NOTIFICATION_PREFS;
      if (rawText.trim()) {
        try {
          const parsed = parseJsonc(rawText);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            base = normalizeNotificationPrefs((parsed as Record<string, unknown>).notifyEvents);
          }
        } catch {
          base = this.notifyEvents();
        }
      }
      next = normalizeNotificationPrefs(value, base);
    }
    writeAtomic(file, withSetting(rawText, key, next));
    this.reload();
    this.listeners.forEach((listener) => listener());
  }

  close(): void {
    this.watchers.forEach((watcher) => watcher.close());
  }
}

/**
 * The first time the app runs, the owner's Relay settings are taken from VS Code's settings file (keys without
 * their `relay.` prefix). VS Code's file is only read, never written. Returns the keys taken, or undefined when
 * Relay's own file already exists.
 */
export function importVsCodeSettings(source = path.join(os.homedir(), 'Library', 'Application Support', 'Code', 'User', 'settings.json'), target = globalSettingsPath()): string[] | undefined {
  if (fs.existsSync(target)) {
    return undefined;
  }
  let taken: Record<string, unknown> = {};
  try {
    const all = parseJsonc(fs.readFileSync(source, 'utf8')) as Record<string, unknown>;
    for (const [key, value] of Object.entries(all ?? {})) {
      if (key.startsWith('relay.')) {
        taken[key.slice('relay.'.length)] = value;
      }
    }
  } catch {
    taken = {};
  }
  writeAtomic(target, JSON.stringify(taken, null, 2) + '\n');
  return Object.keys(taken);
}

/** The keys the extension kept in VS Code's workspace state that the app still uses (A.2). */
export const STATE_KEYS = ['relay.setup.hidden', 'relay.said', 'relay.window.collapsed', 'relay.knowledge.health', 'relay.knowledge.queue', 'relay.knowledge.deepRuns', 'relay.plan.planning', 'relay.run.allowed', 'relay.plan.finished', 'relay.plan.seenRuns', 'relay.plan.unticked'] as const;

/**
 * What the extension kept for this folder in VS Code's workspace state (its `state.vscdb`, beside the store
 * that was copied), read only, for the keys the app still uses.
 */
export function readExtensionState(extensionStore: string): Record<string, unknown> {
  const file = path.join(path.dirname(path.dirname(extensionStore)), 'state.vscdb');
  if (!fs.existsSync(file)) {
    return {};
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare("SELECT value FROM ItemTable WHERE key = 'shepless.relay'").get() as { value?: string } | undefined;
    const all = row?.value ? (JSON.parse(String(row.value)) as Record<string, unknown>) : {};
    return Object.fromEntries(STATE_KEYS.filter((key) => key in all).map((key) => [key, all[key]]));
  } catch {
    return {};
  } finally {
    db.close();
  }
}

export { DEFAULTS };
