import * as vscode from 'vscode';
import { leadAgentName } from '../config/AgentConfig';
import { createPlan, type PlanEnv } from '../plan/PlanService';
import type { Runtime } from '../runtime/Runtime';
import { openToRead } from './openFile';
import { settings } from './settings';

/**
 * The plan, in the VS Code extension: src/plan/PlanService.ts with VS Code's folder, file watching, workspace state
 * and dialogs. The app gives the same plan the engine's own (src/app/engine).
 */
export function planHost(context: vscode.ExtensionContext, runtime: Runtime, changed: () => void, openChat: (sessionId: string) => void) {
  const env: PlanEnv = {
    root: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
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
    openToRead: (file) => openToRead(file),
    ask: ({ title, prompt, placeHolder, value }) => Promise.resolve(vscode.window.showInputBox({ title, prompt, placeHolder, value, ignoreFocusOut: true })),
    confirm: async ({ message, detail, action }) => (await vscode.window.showWarningMessage(message, { modal: true, detail }, action)) === action,
    openExternal: async (url) => void (await vscode.env.openExternal(vscode.Uri.parse(url))),
    showText: async (content, language) => void (await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language, content }), { preview: true })),
    onDispose: (dispose) => void context.subscriptions.push({ dispose }),
  };
  return createPlan(env, runtime, changed);
}
