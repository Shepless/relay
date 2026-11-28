import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { runtimeDeps } from '../plan/runtimeDeps';
import { Runtime } from '../runtime/Runtime';
import type { LogFacts } from '../runtime/store/StoreCore';
import { log } from '../utils/Logger';
import { version } from '../../package.json';
import { settings } from './settings';

/**
 * Starts the headless runtime for this window: one store under the workspace's own storage folder,
 * runners taken from the agent files and `relay.agents`. The host is thin (brief, section 6): what
 * it knows about VS Code is passed in here, and the runtime knows nothing of VS Code. What the engine is
 * given about agents, knowledge and the roadmap is shared with the app (src/plan/runtimeDeps.ts).
 */
export function startRuntime(context: vscode.ExtensionContext): { runtime: Runtime; ready: Promise<void> } | undefined {
  const folder = (context.storageUri ?? context.globalStorageUri).fsPath;
  const line = (level: string) => (event: string, facts: LogFacts = {}) => log(`[runtime] ${level} ${event} ${JSON.stringify(facts)}`);
  let runtime!: Runtime;
  try {
    fs.mkdirSync(folder, { recursive: true });
    runtime = new Runtime(runtimeDeps({ storePath: path.join(folder, 'relay.db'), log: { info: line('info'), warn: line('warn') }, version, installRoot: context.extensionPath, settings }, () => runtime));
    // Usage is read at start and every five minutes, whether or not anything shows it
    const readUsage = () => void runtime.request('usage.refresh', {});
    const usageTimer = setInterval(readUsage, 5 * 60_000);
    context.subscriptions.push({ dispose: () => clearInterval(usageTimer) });
    setTimeout(readUsage, 10_000);
    const ready = runtime.start().then(
      () => undefined,
      () => log('[runtime] start did not finish cleanly'),
    );
    // Anything changed in a project's `.relay/` (by Relay, an agent, or by hand) is kept committed a moment later
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '.relay/**'));
      const touched = () => runtime.relayTouched();
      watcher.onDidChange(touched);
      watcher.onDidCreate(touched);
      watcher.onDidDelete(touched);
      context.subscriptions.push(watcher);
    }
    context.subscriptions.push({ dispose: () => void runtime.shutdown() });
    return { runtime, ready };
  } catch (error) {
    // (for example a store written by a newer Relay: left untouched, and said plainly)
    log(`[runtime] could not start: ${error instanceof Error ? error.message : String(error)}`);
    void vscode.window.showErrorMessage(`Relay's new engine could not start: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}
