import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { leadAgentName } from '../../config/AgentConfig';
import { watchFolder, type HostEnv } from '../../plan/hostEnv';
import { recordsRoot } from '../../runtime/records';
import type { Runtime } from '../../runtime/Runtime';
import { relayDir } from '../../utils/RelayHome';
import type { SettingsFiles } from './settings';

/** What the engine can tell the windows and the main process (see main.ts). */
export interface EngineOut {
  /** To every window: show this chat, or this file. */
  toWindows(message: { type: 'show'; sessionId: string } | { type: 'showFile'; path: string; sessionId?: string }): void;
  /** To the main process: what only it can do (a link, the clipboard, the bin, a file in its own app, a terminal). */
  toMain(message: { type: 'openExternal'; url: string } | { type: 'copy'; text: string } | { type: 'trash'; path: string } | { type: 'openPath'; path: string } | { type: 'terminal'; command: string; cwd: string }): void;
  log: { info(event: string, facts?: unknown): void };
}

/**
 * What the screens' parts need, in the app (docs/plans/relay-app.md, A.3): the project's folder, its records watched
 * on disk, its remembered state, Relay's own settings, the windows for what is shown, and the main process for what
 * only it can do.
 *
 * Asking the owner something (a line of text, a confirmation, a choice from a list) and short notices come with the
 * app's own dialogs (A.5, stage 1 step 5); until then such a question is answered "not now", and the log says so.
 */
export function engineHostEnv(root: string, runtime: Runtime, settings: SettingsFiles, out: EngineOut, home: string, installRoot: string, version: string): HostEnv & { dispose(): void } {
  const stops: (() => void)[] = [];
  const notYet = (what: string, facts: unknown) => out.log.info(`app.${what}_not_yet`, facts);
  const shown = (name: string, content: string) => {
    const file = path.join(home, 'shown', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    out.toWindows({ type: 'showFile', path: file });
  };
  return {
    root: () => root,
    folders: () => [root],
    installRoot,
    version,
    runningIn: 'the Relay app',
    storageDir: relayDir(),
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
    leadAgent: leadAgentName,
    openChat: (sessionId) => out.toWindows({ type: 'show', sessionId }),
    openToRead: async (file) => out.toWindows({ type: 'showFile', path: file }),
    openToEdit: async (file) => out.toMain({ type: 'openPath', path: file }),
    ask: async (question) => (notYet('ask', { title: question.title }), undefined),
    confirm: async (question) => (notYet('confirm', { message: question.message }), false),
    pick: async (_items, options) => (notYet('pick', { title: options.title }), undefined),
    withProgress: (_title, work) => work(),
    notify: (message) => notYet('notify', { message }),
    copy: async (text) => out.toMain({ type: 'copy', text }),
    trash: async (file) => out.toMain({ type: 'trash', path: file }),
    openExternal: async (url) => out.toMain({ type: 'openExternal', url }),
    showText: async (content, language) => shown(`text.${language === 'log' ? 'log' : language === 'diff' ? 'diff' : 'txt'}`, content),
    showDiff: async (left, right, title) => {
      // (git's own diff of the two files, read in Relay's viewer; Relay's own change viewer comes with A.7)
      let diff = '';
      try {
        diff = execFileSync('git', ['diff', '--no-index', '--', left, right], { encoding: 'utf8' });
      } catch (error) {
        diff = String((error as { stdout?: string }).stdout ?? '');
      }
      shown('compare.diff', `# ${title}\n${diff || 'The two are the same.'}`);
    },
    openSettings: async (section) => notYet('settings', { section }),
    showGit: async () => notYet('show_git', {}),
    runInTerminal: (_title, command, cwd) => out.toMain({ type: 'terminal', command, cwd }),
    writeAgents: async (agents) => settings.write('agents', agents),
    onDispose: (stop) => void stops.push(stop),
    dispose: () => stops.splice(0).forEach((stop) => stop()),
  };
}

export { watchFolder };
