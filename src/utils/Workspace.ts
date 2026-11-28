import type * as vscodeTypes from 'vscode';
import { DEFAULT_AGENTS } from '../shared/settings';

/**
 * The two things Relay's shared code asks of wherever it runs (docs/plans/relay-app.md, A.2): which project
 * folders are open, and Relay's settings. In the VS Code extension these are VS Code's open folders and its
 * `relay.*` settings; the app says its own once at start (`useWorkspace`).
 */
export interface WorkspaceSource {
  folders(): string[];
  /** A Relay setting by its name without `relay.` (`agents`, `plan.review`), or undefined when it isn't set. */
  setting(key: string): unknown;
  onSettingsChange(listener: () => void): () => void;
  onFoldersChange(listener: () => void): () => void;
}

let source: WorkspaceSource | undefined;

/** Said once by the app at start (tests set their own, and undefined puts back the default). */
export function useWorkspace(chosen: WorkspaceSource | undefined): void {
  source = chosen;
}

function fromVsCode(): WorkspaceSource | undefined {
  let vscode: typeof vscodeTypes;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    vscode = require('vscode') as typeof vscodeTypes;
  } catch {
    return undefined;
  }
  return {
    folders: () => (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath),
    setting: (key) => vscode.workspace.getConfiguration('relay').get(key),
    onSettingsChange: (listener) => {
      const sub = vscode.workspace.onDidChangeConfiguration((event) => event.affectsConfiguration('relay') && listener());
      return () => sub.dispose();
    },
    onFoldersChange: (listener) => {
      const sub = vscode.workspace.onDidChangeWorkspaceFolders(() => listener());
      return () => sub.dispose();
    },
  };
}

const current = (): WorkspaceSource | undefined => (source ??= fromVsCode());

/** The open project folders (the first is "the project"). */
export const workspaceFolders = (): string[] => current()?.folders() ?? [];

/** The AI tools Relay can start (`relay.agents`), or the ones it comes with. */
export function relayAgentsSetting<T>(): Record<string, T> {
  const value = current()?.setting('agents');
  return { ...((value && typeof value === 'object' ? value : DEFAULT_AGENTS) as Record<string, T>) };
}

/** A Relay setting by its name without `relay.`, wherever Relay runs; undefined when it isn't set. */
export const relaySetting = (key: string): unknown => current()?.setting(key);

export const onRelaySettingsChange = (listener: () => void): (() => void) => current()?.onSettingsChange(listener) ?? (() => undefined);
export const onWorkspaceFoldersChange = (listener: () => void): (() => void) => current()?.onFoldersChange(listener) ?? (() => undefined);
