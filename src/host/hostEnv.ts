import * as vscode from 'vscode';
import { leadAgentName } from '../config/AgentConfig';
import type { HostEnv } from '../plan/hostEnv';
import { openToEdit, openToRead } from './openFile';
import { settings } from './settings';

/**
 * What Relay's screens need from where they run, answered by VS Code: its open folders, its workspace state, its
 * dialogs, terminal, clipboard and settings editor. The app answers the same questions its own way.
 */
export function vscodeHostEnv(context: vscode.ExtensionContext, openChat: (sessionId: string) => void): HostEnv {
  const folders = () => (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
  return {
    root: () => folders()[0],
    folders,
    installRoot: context.extensionPath,
    version: String((context.extension.packageJSON as { version?: string }).version ?? ''),
    runningIn: `VS Code ${vscode.version}`,
    storageDir: context.globalStorageUri.fsPath,
    watchRecords(touched) {
      const watchers = (vscode.workspace.workspaceFolders ?? []).flatMap((folder) =>
        ['.relay/roadmap.md', '.relay/milestones/**', '.relay/reports/**'].map((pattern) => {
          const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, pattern));
          return [watcher, watcher.onDidCreate(touched), watcher.onDidChange(touched), watcher.onDidDelete(touched)];
        }),
      );
      return () => watchers.flat().forEach((disposable) => disposable.dispose());
    },
    state: { get: (key) => context.workspaceState.get(key), set: (key, value) => void context.workspaceState.update(key, value) },
    settings,
    leadAgent: leadAgentName,
    openChat,
    openToRead: (file, options) => openToRead(file, options),
    openToEdit: (file) => openToEdit(file),
    ask: ({ title, prompt, placeHolder, value }) => Promise.resolve(vscode.window.showInputBox({ title, prompt, placeHolder, value, ignoreFocusOut: true })),
    confirm: async ({ message, detail, action }) => (await vscode.window.showWarningMessage(message, { modal: true, detail }, action)) === action,
    pick: (items, { title, placeHolder }) => Promise.resolve(vscode.window.showQuickPick(items, { title, placeHolder, matchOnDescription: true, matchOnDetail: true })),
    withProgress: (title, work) => Promise.resolve(vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title }, work)),
    notify: (message) => void vscode.window.showInformationMessage(message),
    copy: async (text) => void (await vscode.env.clipboard.writeText(text)),
    trash: async (file) => void (await vscode.workspace.fs.delete(vscode.Uri.file(file), { recursive: true, useTrash: true })),
    openExternal: async (url) => void (await vscode.env.openExternal(vscode.Uri.parse(url))),
    showText: async (content, language) => void (await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language, content }), { preview: true })),
    showDiff: async (left, right, title) => void (await vscode.commands.executeCommand('vscode.diff', vscode.Uri.file(left), vscode.Uri.file(right), title)),
    openSettings: async (section) =>
      void (section === 'agents' ? await vscode.commands.executeCommand('workbench.action.openSettingsJson', { revealSetting: { key: 'relay.agents' } }) : await vscode.commands.executeCommand('workbench.action.openSettings', 'relay.knowledge')),
    runInTerminal(title, command) {
      if (!command.trim()) {
        return;
      }
      const terminal = vscode.window.createTerminal({ name: title });
      terminal.show();
      terminal.sendText(command, false);
    },
    showGit: async () => void (await vscode.commands.executeCommand('workbench.view.scm')),
    writeAgents: async (agents) => void (await vscode.workspace.getConfiguration('relay').update('agents', agents, vscode.ConfigurationTarget.Global)),
    onDispose: (dispose) => void context.subscriptions.push({ dispose }),
  };
}
