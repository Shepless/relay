import * as vscode from 'vscode';
import * as nodePath from 'node:path';
import type { ChangeTracker } from './ChangeTracker';
import type { PendingChange } from './ChangeTracker';
import { countLineChanges } from './diffUtil';

export const BASELINE_SCHEME = 'relay-baseline';

/**
 * Serves baseline content for the left side of the diff editor. The entry
 * version is part of the URI, so a new baseline gets a new document.
 */
export class BaselineContentProvider implements vscode.TextDocumentContentProvider {
  constructor(private readonly tracker: ChangeTracker) {}

  static uriFor(path: string, version: number): vscode.Uri {
    return vscode.Uri.from({ scheme: BASELINE_SCHEME, path: vscode.Uri.file(path).path, query: String(version) });
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    const entry = this.tracker.get(vscode.Uri.file(uri.path).fsPath);
    return entry?.baseline ?? '';
  }
}

class ChangeItem extends vscode.TreeItem {
  constructor(public readonly path: string, added: number, removed: number, isNew: boolean) {
    super(nodePath.basename(path), vscode.TreeItemCollapsibleState.None);
    this.resourceUri = vscode.Uri.file(path);
    const rel = vscode.workspace.asRelativePath(path);
    this.description = `${rel === path ? nodePath.dirname(path) : nodePath.dirname(rel)}  +${added} -${removed}${isNew ? ' (new)' : ''}`;
    this.contextValue = 'relayChange';
    this.command = { command: 'relay.changes.openDiff', title: 'Open Diff', arguments: [this] };
  }
}

/** Whether a file belongs to the open workspace. */
export function inWorkspace(path: string): boolean {
  return !!vscode.workspace.getWorkspaceFolder(vscode.Uri.file(path));
}

/** A chat's pending changes (its agents' and its hand-offs'), as a group in the tree. */
class ChatGroupItem extends vscode.TreeItem {
  constructor(public readonly key: string, label: string, count: number, public readonly chatId?: string, folder?: string) {
    super(label, vscode.TreeItemCollapsibleState.Expanded);
    this.description = [`${count} file${count === 1 ? '' : 's'}`, folder].filter(Boolean).join(' · ');
    this.iconPath = new vscode.ThemeIcon(chatId?.startsWith('task-') ? 'tasklist' : chatId ? 'comment-discussion' : 'files');
    this.contextValue = chatId ? 'relayChangeGroupChat' : 'relayChangeGroup';
    this.tooltip = chatId ? `${label}: changes made in this chat (including its hand-offs)` : label;
  }
}

const OTHER = '__other__';
const groupKey = (e: PendingChange) => e.owner?.key ?? OTHER;

export class ChangesTreeProvider implements vscode.TreeDataProvider<ChangeItem | ChatGroupItem> {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly sub: { dispose(): void };

  constructor(private readonly tracker: ChangeTracker, private readonly io: { read(p: string): Promise<string | null> }) {
    const subs = [tracker.onDidChange(() => this.emitter.fire()), vscode.workspace.onDidChangeWorkspaceFolders(() => this.emitter.fire())];
    this.sub = { dispose: () => subs.forEach(s => s.dispose()) };
  }

  getTreeItem(item: ChangeItem | ChatGroupItem): vscode.TreeItem { return item; }

  /** Groups (one per chat), then each group's files. Every folder's changes, not only this workspace's. */
  async getChildren(parent?: ChangeItem | ChatGroupItem): Promise<Array<ChangeItem | ChatGroupItem>> {
    const all = this.tracker.list();
    if (!parent) {
      const groups = new Map<string, { label: string; chatId?: string; folder?: string; count: number }>();
      for (const [, e] of all) {
        const key = groupKey(e);
        const g = groups.get(key) ?? { label: e.owner?.label ?? 'Other agent changes', chatId: e.owner?.chatId, folder: e.owner?.folder, count: 0 };
        g.count++;
        groups.set(key, g);
      }
      return [...groups.entries()].map(([key, g]) => new ChatGroupItem(key, g.label, g.count, g.chatId, g.folder ? tildify(g.folder) : undefined));
    }
    if (!(parent instanceof ChatGroupItem)) { return []; }
    // Counts reflect the current file, including the user's edits after the agent
    const items = await Promise.all(all.filter(([, e]) => groupKey(e) === parent.key).map(async ([path, entry]) => {
      const current = (await this.io.read(path)) ?? '';
      // Back to how it was (undone in the chat, or by hand): no longer pending
      if (current === (entry.baseline ?? '')) { void this.tracker.prune(p => p === path); return undefined; }
      const { added, removed } = countLineChanges(entry.baseline ?? '', current);
      return new ChangeItem(path, added, removed, entry.baseline === null);
    }));
    return items.filter((i): i is ChangeItem => !!i);
  }

  /** The paths of a group (for Keep all / Undo all on it). */
  pathsOf(key: string): string[] {
    return this.tracker.list().filter(([, e]) => groupKey(e) === key).map(([p]) => p);
  }

  dispose(): void { this.sub.dispose(); this.emitter.dispose(); }
}

export function registerChangesView(
  context: vscode.ExtensionContext,
  tracker: ChangeTracker,
  io: { read(p: string): Promise<string | null> },
): void {
  const provider = new BaselineContentProvider(tracker);
  const tree = new ChangesTreeProvider(tracker, io);
  const treeView = vscode.window.createTreeView('relay-changes', { treeDataProvider: tree });

  const pending = () => tracker.list().length;
  const syncBadge = () => {
    const count = pending();
    treeView.badge = count ? { value: count, tooltip: `${count} pending file(s)` } : undefined;
    void vscode.commands.executeCommand('setContext', 'relay.hasPendingChanges', count > 0);
  };
  syncBadge();

  const pathOf = (arg?: { path?: string } | vscode.Uri): string | undefined => {
    if (arg instanceof vscode.Uri) { return arg.fsPath; }
    return arg?.path;
  };

  const reg = vscode.commands.registerCommand;
  context.subscriptions.push(
    treeView, tree,
    vscode.workspace.registerTextDocumentContentProvider(BASELINE_SCHEME, provider),
    tracker.onDidChange(syncBadge),
    vscode.workspace.onDidChangeWorkspaceFolders(syncBadge),
    reg('relay.changes.openDiff', async (arg?: any) => {
      const path = pathOf(arg);
      const entry = path && tracker.get(path);
      if (!path || !entry) { return; }
      await vscode.commands.executeCommand(
        'vscode.diff',
        BaselineContentProvider.uriFor(path, entry.version),
        vscode.Uri.file(path),
        `${nodePath.basename(path)} (Agent changes)`,
      );
    }),
    reg('relay.changes.keep', async (arg?: any) => {
      const path = pathOf(arg);
      if (path) { await tracker.keep(path); }
    }),
    reg('relay.changes.undo', async (arg?: any) => {
      const path = pathOf(arg);
      if (!path) { return; }
      const r = await tracker.undo(path);
      if (r.userEdited && !r.undone) {
        const choice = await vscode.window.showWarningMessage(
          `${nodePath.basename(path)} was edited after the agent changed it. Undo will discard your edits too.`,
          { modal: true }, 'Undo Anyway',
        );
        if (choice !== 'Undo Anyway') { return; }
        await tracker.undo(path, true);
      }
    }),
    reg('relay.changes.keepAll', async () => { await tracker.keepAll(); }),
    // A chat's group: keep or undo everything it changed, or open the chat
    reg('relay.changes.keepGroup', async (g?: ChatGroupItem) => {
      if (g) { const paths = new Set(tree.pathsOf(g.key)); await tracker.keepAll(p => paths.has(p)); }
    }),
    reg('relay.changes.undoGroup', async (g?: ChatGroupItem) => {
      if (!g) { return; }
      const paths = new Set(tree.pathsOf(g.key));
      const ok = await vscode.window.showWarningMessage(`Undo the ${paths.size} file(s) changed in "${g.label}"?`, { modal: true }, 'Undo All');
      if (ok !== 'Undo All') { return; }
      const skipped = await tracker.undoAll(false, p => paths.has(p));
      if (skipped.length) {
        const choice = await vscode.window.showWarningMessage(
          `${skipped.length} file(s) were edited after the agent: ${skipped.map(p => nodePath.basename(p)).join(', ')}. Undo them anyway?`, { modal: true }, 'Undo Anyway');
        if (choice === 'Undo Anyway') { for (const p of skipped) { await tracker.undo(p, true); } }
      }
    }),
    reg('relay.changes.openChat', async (g?: ChatGroupItem) => {
      if (g?.chatId) { await vscode.commands.executeCommand('relay.openSession', g.chatId); }
    }),
    reg('relay.changes.undoAll', async () => {
      const count = pending();
      if (!count) { return; }
      const ok = await vscode.window.showWarningMessage(
        `Undo all ${count} pending file(s)?`, { modal: true }, 'Undo All');
      if (ok !== 'Undo All') { return; }
      const skipped = await tracker.undoAll(false);
      if (skipped.length) {
        const choice = await vscode.window.showWarningMessage(
          `${skipped.length} file(s) were edited after the agent: ${skipped.map(p => nodePath.basename(p)).join(', ')}. Undo them anyway?`,
          { modal: true }, 'Undo Anyway');
        if (choice === 'Undo Anyway') {
          for (const p of skipped) { await tracker.undo(p, true); }
        }
      }
    }),
  );
}

function tildify(p: string): string {
  const home = process.env.HOME ?? '';
  return home && p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}
