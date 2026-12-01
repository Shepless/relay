import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { leadAgentName } from '../../config/AgentConfig';
import { watchFolder, type HostEnv } from '../../plan/hostEnv';
import { recordsRoot } from '../../runtime/records';
import type { Runtime } from '../../runtime/Runtime';
import { relayDir } from '../../utils/RelayHome';
import type { Questions } from './questions';
import type { SettingsFiles } from './settings';

const execFileAsync = promisify(execFile);

/** What only the main process can do (src/app/main/main.ts): a link, the clipboard, the bin, a file in its own app or in VS Code, the Finder, the browser, a terminal. */
export type MainMessage =
  | { type: 'openExternal'; url: string }
  | { type: 'copy'; text: string }
  | { type: 'trash'; path: string }
  | { type: 'openPath'; path: string }
  | { type: 'editor'; path: string; line?: number }
  | { type: 'reveal'; path: string }
  | { type: 'browser'; path: string }
  | { type: 'terminal'; command: string; cwd: string }
  // (the owner agreed to take this project out of Relay: the main process stops this engine and drops it from the list)
  | { type: 'removeProject'; /** Relay's data for it goes too, once this engine is gone. */ deleteData?: boolean; /** The line that says what was done. */ said?: string };

/** What the engine can tell the windows and the main process (see main.ts). */
export interface EngineOut {
  /** To every window: show this chat, this file, or this section. */
  toWindows(
    message:
      | { type: 'show'; sessionId: string }
      | { type: 'showFile'; path: string; sessionId?: string; open?: boolean }
      | { type: 'showSection'; section: 'git' | 'settings' },
  ): void;
  /** To the main process: what only it can do (a link, the clipboard, the bin, a file in its own app, a terminal). */
  toMain(message: MainMessage): void;
  /** To the main process, waiting for its answer: the files the owner picks to attach (none when they cancel). */
  pickFiles(cwd: string | undefined): Promise<string[]>;
  log: { info(event: string, facts?: unknown): void };
}

/**
 * What the screens' parts need, in the app (docs/plans/relay-app.md, A.3): the project's folder, its records watched
 * on disk, its remembered state, Relay's own settings, the windows for what is shown, and the main process for what
 * only it can do.
 *
 * Asking the owner something (a line of text, a confirmation, a choice from a list) and short notices are the app's own
 * dialogs (A.5): `questions` sends them to the windows and brings back the answers.
 */
export function engineHostEnv(root: string, runtime: Runtime, settings: SettingsFiles, out: EngineOut, questions: Questions, home: string, installRoot: string, version: string): HostEnv & { dispose(): void } {
  const stops: (() => void)[] = [];
  const shown = (name: string, content: string) => {
    const file = path.join(home, 'shown', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    out.toWindows({ type: 'showFile', path: file, open: true });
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
    openToRead: async (file) => out.toWindows({ type: 'showFile', path: file, open: true }),
    // (to edit is in VS Code: the app only shows)
    openToEdit: async (file) => out.toMain({ type: 'editor', path: file }),
    ask: async ({ title, prompt, placeHolder, value }) => {
      const text = await questions.ask({ kind: 'ask', title, prompt, placeHolder, value });
      return typeof text === 'string' ? text : undefined;
    },
    confirm: async ({ message, detail, action }) => (await questions.ask({ kind: 'confirm', message, detail, action })) === true,
    pick: async (items, { title, placeHolder }) => {
      const at = await questions.ask({ kind: 'pick', title, placeHolder, items: items.map(({ label, description, detail }) => ({ label, description, detail })) });
      return typeof at === 'number' ? items[at] : undefined;
    },
    withProgress: (_title, work) => work(),
    notify: (message) => questions.notice(message),
    copy: async (text) => out.toMain({ type: 'copy', text }),
    trash: async (file) => out.toMain({ type: 'trash', path: file }),
    openExternal: async (url) => out.toMain({ type: 'openExternal', url }),
    showText: async (content, language) => shown(`text.${language === 'log' ? 'log' : language === 'diff' ? 'diff' : 'txt'}`, content),
    showDiff: async (left, right, title) => {
      // (git's own diff of the two files, read in Relay's viewer; Relay's own change viewer comes with A.7)
      let diff = '';
      try {
        const { stdout } = await execFileAsync('git', ['diff', '--no-index', '--', left, right], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
        diff = stdout;
      } catch (error) {
        diff = String((error as { stdout?: string }).stdout ?? '');
      }
      shown('compare.diff', `# ${title}\n${diff || 'The two are the same.'}`);
    },
    openSettings: async () => out.toWindows({ type: 'showSection', section: 'settings' }),
    showGit: async () => out.toWindows({ type: 'showSection', section: 'git' }),
    runInTerminal: (_title, command, cwd) => out.toMain({ type: 'terminal', command, cwd }),
    writeAgents: async (agents) => settings.write('agents', agents),
    onDispose: (stop) => void stops.push(stop),
    dispose: () => stops.splice(0).forEach((stop) => stop()),
  };
}

export { watchFolder };
