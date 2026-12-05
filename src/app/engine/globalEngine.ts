import * as fs from 'node:fs';
import * as path from 'node:path';
import { Runtime } from '../../runtime/Runtime';
import { type Theme, type UpdateTopic } from '../../shared/contracts/webviewProtocol';
import { type NotificationEventPrefs } from '../../shared/notifications';
import { engineHostEnv, type MainMessage } from './hostEnv';
import { tierRequests } from './windowRequests';
import { screenViews } from '../../plan/views';
import { globalScreenHandlers } from '../../plan/screenRequests';
import { subscriptionsHost } from '../../plan/subscriptions';
import { teamHost } from '../../plan/team';
import { invalidateAgentConfigs } from '../../config/AgentConfig';
import { installBuiltins } from '../../config/Builtins';
import { runtimeDeps } from '../../plan/runtimeDeps';
import { relayAgentsSetting, useWorkspace } from '../../utils/Workspace';
import { SettingsFiles } from './settings';
import { readSettings } from '../../shared/settings';
import { logTo } from './log';
import { watchReadings } from './readings';
import { relayDir } from '../../utils/RelayHome';
import { state } from './engineState';
import { appPrefsFrom, broadcastAppPrefs, themeFrom, writeAppPrefs } from './appPrefs';
import { parent, pickFiles, questions, testSlots } from './engineMessages';

/** The engine with no project, for Relay's global settings only (moved from src/app/engine/main.ts). */

export const reportPhase = (phase: string) => parent?.postMessage({ type: 'engine', state: 'starting', phase });

export async function startGlobalOnlyEngine(): Promise<void> {
  const globalHome = path.join(relayDir(), 'global');
  fs.mkdirSync(globalHome, { recursive: true });
  const projectLog = logTo(path.join(globalHome, 'relay.log'));
  state.log = projectLog;
  reportPhase('Opening global settings…');
  const settings = new SettingsFiles(path.join(globalHome, 'settings.json'), () => projectLog.info('app.settings_changed'));
  settings.watch();
  const installRoot = process.env.RELAY_APP_RESOURCES ?? path.resolve(__dirname, '..');
  const appSetting = (key: string) => settings.value(key);
  useWorkspace({ folders: () => [], setting: appSetting, onSettingsChange: (listener) => settings.onChange(listener), onFoldersChange: () => () => undefined });
  installBuiltins(installRoot);

  reportPhase('Starting AI tool runtime…');
  const runtime: Runtime = new Runtime({
    ...runtimeDeps(
      {
        storePath: path.join(globalHome, 'relay.db'),
        log: projectLog,
        version: process.env.RELAY_APP_VERSION ?? '0.0.0',
        installRoot,
        settings: readSettings((key) => appSetting(key)),
        quiet: process.env.RELAY_NO_PROBE === '1',
      },
      () => runtime,
    ),
    ...(parent ? { testSlots } : {}),
  });
  runtime.shareReading = (reading) => parent?.postMessage({ type: 'reading', reading });
  state.takeReading = (reading) => runtime.takeReading(reading);
  await runtime.start();

  const toWindows = (message: unknown) => state.ports.forEach((port) => port.postMessage(message));
  const tell = (topic: UpdateTopic) => (toWindows({ type: 'topic', topic }), state.views?.told(topic));
  const out = { toWindows, toMain: (message: MainMessage) => parent?.postMessage(message), pickFiles, log: projectLog };
  const env = engineHostEnv('', runtime, settings, out, questions, globalHome, installRoot, process.env.RELAY_APP_VERSION ?? '0.0.0');
  const subs = subscriptionsHost(env, runtime, () => tell('subs'));
  const team = teamHost(env, runtime, subs.catalogs, (shared) => {
    tell('team');
    if (shared) {
      parent?.postMessage({ type: 'sharedTeamChanged' });
    }
  });
  state.externalTeamChanged = () => {
    invalidateAgentConfigs();
    tell('team');
  };
  const readings = watchReadings({
    reader: () => state.reader,
    working: () => 0,
    readUsage: () => void runtime.readUsage(),
    readModels: () => void subs.readModels(),
    modelsReadAt: () => runtime.offeredAt(),
  });
  env.onDispose(() => readings.stop());
  state.readNow = () => readings.madeReader();
  if (state.reader) {
    readings.madeReader();
  }
  state.attend = (on) => readings.attend(on);
  state.wantModels = () => readings.modelsWanted();

  state.screenHandlers = {
    'host.theme.get': async () => ({ theme: themeFrom(settings) }),
    'host.theme.set': async ({ theme }: { theme: Theme }) => {
      settings.write('theme', theme);
      return {};
    },
    'host.app.get': async () => {
      const { startAtLogin, notify, notifyEvents } = appPrefsFrom(settings);
      return { startAtLogin, notify, notifyEvents };
    },
    'host.app.set': async (chosen: { startAtLogin?: boolean; notify?: boolean; notifyEvents?: Partial<NotificationEventPrefs> }) => {
      writeAppPrefs(settings, chosen);
      return { problem: null };
    },
    'host.window.get': async () => ({ show: null, showFile: null }),
    'host.window.full': async () => ({ problem: null }),
    ...tierRequests((key) => settings.value(key), { write: (key, value) => settings.write(key, value), runners: () => Object.keys(relayAgentsSetting()) }),
    ...globalScreenHandlers({ env, subs, team }),
  };

  broadcastAppPrefs(settings, (msg) => parent?.postMessage(msg));

  state.views = screenViews({ runtime, handler: (name) => state.screenHandlers[name] }, projectLog);
  state.views.setShown(state.windowShown);
  runtime.onChange((event) => state.views?.changed(event));

  state.quit = async () => {
    questions.cancelAll();
    state.views?.dispose();
    env.dispose();
    settings.close();
    await runtime.shutdown();
    projectLog.close();
  };
  state.ready(runtime);
  parent?.postMessage({ type: 'engine', state: 'ready', global: true });
}
