import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PlanEnv } from '../../plan/PlanService';
import { recordsRoot } from '../../runtime/records';
import type { Runtime } from '../../runtime/Runtime';
import type { SettingsFiles } from './settings';

/** What the engine can tell the windows and the main process (see main.ts). */
export interface EngineOut {
  /** To every window: show this chat, or this file. */
  toWindows(message: { type: 'show'; sessionId: string } | { type: 'showFile'; path: string; sessionId?: string }): void;
  /** To the main process: something only it can do. */
  toMain(message: { type: 'openExternal'; url: string }): void;
  log: { info(event: string, facts?: unknown): void };
}

/**
 * The plan's environment in the app (docs/plans/relay-app.md, A.3): the project's folder, the records watched on
 * disk, the project's remembered state, Relay's own settings, and the windows for what is shown.
 *
 * Asking the owner something (a line of text, a confirmation) comes with the app's own dialogs (A.5, stage 1
 * step 5); until then such a question is answered "not now", and the log says so.
 */
export function enginePlanEnv(root: string, runtime: Runtime, settings: SettingsFiles, out: EngineOut, home: string): PlanEnv & { dispose(): void } {
  const stops: (() => void)[] = [];
  return {
    root: () => root,
    watchRecords(touched) {
      const dir = recordsRoot(root);
      fs.mkdirSync(dir, { recursive: true });
      try {
        const watcher = fs.watch(dir, { recursive: true }, (_event, name) => {
          const file = String(name ?? '').split(path.sep).join('/');
          if (file === 'roadmap.md' || file.startsWith('milestones/') || file.startsWith('reports/')) {
            touched();
          }
        });
        return () => watcher.close();
      } catch {
        return () => undefined;
      }
    },
    state: { get: (key) => runtime.projectState.get(key), set: (key, value) => runtime.projectState.set(key, value) },
    settings: settings.read,
    // (the app reads the team in stage 1 step 4; until then the agent in charge is Lead, as Relay names it)
    leadAgent: () => 'Lead',
    openChat: (sessionId) => out.toWindows({ type: 'show', sessionId }),
    openToRead: async (file) => out.toWindows({ type: 'showFile', path: file }),
    ask: async (question) => {
      out.log.info('app.ask_not_yet', { title: question.title });
      return undefined;
    },
    confirm: async (question) => {
      out.log.info('app.confirm_not_yet', { message: question.message });
      return false;
    },
    openExternal: async (url) => out.toMain({ type: 'openExternal', url }),
    showText: async (content, language) => {
      const file = path.join(home, 'shown', `text.${language === 'log' ? 'log' : 'txt'}`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
      out.toWindows({ type: 'showFile', path: file });
    },
    onDispose: (stop) => void stops.push(stop),
    dispose: () => stops.splice(0).forEach((stop) => stop()),
  };
}
