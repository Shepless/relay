import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse as parseJsonc } from 'jsonc-parser';
import { withSetting } from '../app/engine/jsonc';
import { readNotificationPrefs } from '../app/engine/settings';
import { modelTiersOf, modelTierWrites, THEMES, type Theme } from '../shared/contracts/webviewProtocol';
import { DEFAULT_AGENTS, type SettingKey } from '../shared/settings';
import { normalizeNotificationPrefs } from '../shared/notifications';
import { fallbacksProblem } from '../plan/leadActions';
import type { UpgradeContext } from './serverTypes';
import type { WsConnection } from './ws';

/** Runs `fn` with `RELAY_HOME` set to `relayHome` (when given), restoring the previous value after. */
export function withRelayHome<T>(relayHome: string | undefined, fn: () => T): T {
  if (!relayHome || process.env.RELAY_HOME === relayHome) {
    return fn();
  }
  const prev = process.env.RELAY_HOME;
  process.env.RELAY_HOME = relayHome;
  try {
    return fn();
  } finally {
    if (prev === undefined) {
      delete process.env.RELAY_HOME;
    } else {
      process.env.RELAY_HOME = prev;
    }
  }
}

export function readHomeSettings(homeDir: string): Record<string, unknown> {
  try {
    const parsed = parseJsonc(fs.readFileSync(path.join(homeDir, 'settings.json'), 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** JSONC-preserving atomic update to `<homeDir>/settings.json` (same format as `SettingsFiles`). */
export function writeHomeSetting(homeDir: string, key: string, value: unknown): void {
  const file = path.join(homeDir, 'settings.json');
  fs.mkdirSync(homeDir, { recursive: true });
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const updated = withSetting(existing, key, value);
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, updated);
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

/** Minimal server-side fallback for `ch: 'main'` only when `spawnEngines: false` or before the global engine boots. */
export function handleNoEngineMain(ctx: Pick<UpgradeContext, 'state' | 'homeDir'>, ws: WsConnection, data: unknown): void {
  const { state, homeDir } = ctx;
  if (!data || typeof data !== 'object') {
    return;
  }
  const msgType = (data as { type?: unknown }).type;
  if (msgType === 'watch') {
    const view = (data as { view?: unknown }).view;
    if (view === 'subs' && !ws.closed) {
      ws.sendJson({ ch: 'main', data: { type: 'view', view: 'subs', version: 1, value: [] } });
    }
    return;
  }
  if (msgType !== 'request') {
    return;
  }
  const req = data as { id?: unknown; name?: unknown; params?: Record<string, unknown> };
  if (typeof req.id !== 'number' || typeof req.name !== 'string') {
    return;
  }
  const send = (response: unknown) => {
    if (!ws.closed) {
      ws.sendJson({ ch: 'main', data: { type: 'response', id: req.id, response } });
    }
  };
  const params = req.params && typeof req.params === 'object' ? req.params : {};
  if (req.name === 'host.theme.get') {
    send({ ok: true, value: { theme: state.currentTheme } });
    return;
  }
  if (req.name === 'host.theme.set') {
    const chosen = params.theme;
    if (typeof chosen === 'string' && (THEMES as readonly string[]).includes(chosen)) {
      state.currentTheme = chosen as Theme;
      try {
        writeHomeSetting(homeDir, 'theme', state.currentTheme);
      } catch {
        // ignore write error
      }
      for (const client of state.clients) {
        if (!client.ws.closed) {
          client.ws.sendJson({ ch: 'shell', type: 'theme', theme: state.currentTheme });
        }
      }
    }
    send({ ok: true, value: {} });
    return;
  }
  if (req.name === 'host.app.get') {
    const raw = readHomeSettings(homeDir);
    const { notify, notifyEvents } = readNotificationPrefs(raw);
    send({ ok: true, value: { startAtLogin: raw.startAtLogin !== false, notify, notifyEvents } });
    return;
  }
  if (req.name === 'host.app.set') {
    for (const key of ['startAtLogin', 'notify'] as const) {
      if (typeof params[key] === 'boolean') {
        try {
          writeHomeSetting(homeDir, key, params[key]);
        } catch {
          // ignore write error
        }
      }
    }
    if (params.notifyEvents && typeof params.notifyEvents === 'object' && !Array.isArray(params.notifyEvents)) {
      try {
        const current = readNotificationPrefs(readHomeSettings(homeDir)).notifyEvents;
        writeHomeSetting(homeDir, 'notifyEvents', normalizeNotificationPrefs(params.notifyEvents, current));
      } catch {
        // ignore write error
      }
    }
    send({ ok: true, value: { problem: null } });
    return;
  }
  // Global Settings › Model tiers, before an engine answers them: Relay's own settings file, read and checked by the same rules
  if (req.name === 'host.tiers.get') {
    const raw = readHomeSettings(homeDir);
    send({ ok: true, value: modelTiersOf((key: SettingKey) => raw[key]) });
    return;
  }
  if (req.name === 'host.tiers.set') {
    const agents = readHomeSettings(homeDir).agents;
    const runners = Object.keys(agents && typeof agents === 'object' && !Array.isArray(agents) ? agents : DEFAULT_AGENTS);
    const checked = modelTierWrites(params, (entries) => fallbacksProblem(entries, runners));
    if ('problem' in checked) {
      send({ ok: true, value: { problem: checked.problem } });
      return;
    }
    try {
      for (const [key, value] of checked.writes) {
        writeHomeSetting(homeDir, key, value);
      }
    } catch (error) {
      send({ ok: true, value: { problem: `The model tiers could not be saved: ${error instanceof Error ? error.message : String(error)}` } });
      return;
    }
    send({ ok: true, value: { problem: null } });
    return;
  }
  if (req.name === 'host.window.get') {
    send({ ok: true, value: { show: null, showFile: null } });
    return;
  }
  if (req.name === 'host.window.full') {
    send({ ok: true, value: { problem: null } });
    return;
  }
  if (req.name === 'host.subs.get') {
    send({ ok: true, value: [] });
    return;
  }
  if (req.name === 'host.subs.add') {
    send({ ok: true, value: { problem: 'Global AI tools engine is still starting — try again in a second.' } });
    return;
  }
  send({ ok: false, error: { code: 'not_found', issues: ['Add a project on Home first.'] } });
}
