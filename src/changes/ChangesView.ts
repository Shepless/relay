import * as vscode from 'vscode';
import * as nodePath from 'node:path';
import type { ChangeTracker } from './ChangeTracker';
import type { PendingChange } from './ChangeTracker';
import { countLineChanges } from './diffUtil';
import { logError } from '../utils/Logger';
import { webviewHtml } from '../ui/WebviewHtml';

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

/** Whether a file belongs to the open workspace. */
export function inWorkspace(path: string): boolean {
  return !!vscode.workspace.getWorkspaceFolder(vscode.Uri.file(path));
}

const OTHER = '__other__';
const groupKey = (e: PendingChange) => e.owner?.key ?? OTHER;

type FileRow = { path: string; name: string; dir: string; added: number; removed: number; isNew: boolean; agent?: string };
/** A group and where its changes came from (source, slice spec, why they are held here, last write). */
type ChangeGroup = {
  key: string; label: string; chatId?: string; folder?: string; files: FileRow[];
  source?: string; spec?: string; reason?: string; updatedAt?: number;
};
type PathArg = { path?: string } | vscode.Uri | undefined;
type GroupArg = { key?: string; label?: string; chatId?: string } | undefined;

/**
 * The Changes tab (in the Cockpit): pending agent changes grouped by the chat that made them (its hand-offs
 * included), each file with its line counts and Keep / Undo, every folder's changes and not
 * only this workspace's. Redrawn when the tracker changes; the badge counts pending files.
 */
export class ChangesPanel implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private readonly subs: vscode.Disposable[] = [];
  private viewSubs: vscode.Disposable[] = [];
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly tracker: ChangeTracker,
    private readonly io: { read(p: string): Promise<string | null> },
  ) {
    this.subs.push(
      tracker.onDidChange(() => { this.syncBadge(); this.schedule(); }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => { this.syncBadge(); this.schedule(); }),
    );
    this.syncBadge();
  }

  /** The view badge and the `relay.hasPendingChanges` context key (Keep all / Undo all buttons). */
  syncBadge(): void {
    const count = this.tracker.list().length;
    if (this.view) { this.view.badge = count ? { value: count, tooltip: `${count} pending file(s)` } : undefined; }
    void vscode.commands.executeCommand('setContext', 'relay.hasPendingChanges', count > 0);
  }

  /** The paths of a group (for Keep / Undo on it). */
  pathsOf(key: string): string[] {
    return this.tracker.list().filter(([, e]) => groupKey(e) === key).map(([p]) => p);
  }

  /** Changes come in bursts (an agent writing file by file): one post per 150 ms at most. */
  private schedule(): void {
    if (this.timer) { return; }
    this.timer = setTimeout(() => { this.timer = undefined; void this.post(); }, 150);
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.viewSubs.forEach(s => s.dispose());
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'resources')] };
    const run = (command: string, arg?: unknown) => vscode.commands.executeCommand(command, arg);
    this.viewSubs = [
      view.webview.onDidReceiveMessage(async (m: { type: string; path?: string; key?: string; label?: string; chatId?: string }) => {
        try {
          if (m.type === 'ready') { await this.post(); }
          if (m.type === 'openDiff' && m.path) { await run('relay.changes.openDiff', { path: m.path }); }
          if (m.type === 'keep' && m.path) { await run('relay.changes.keep', { path: m.path }); }
          if (m.type === 'undo' && m.path) { await run('relay.changes.undo', { path: m.path }); }
          if (m.type === 'keepAll') { await run('relay.changes.keepAll'); }
          if (m.type === 'undoAll') { await run('relay.changes.undoAll'); }
          if (m.type === 'keepGroup' && m.key) { await run('relay.changes.keepGroup', { key: m.key }); }
          if (m.type === 'undoGroup' && m.key) { await run('relay.changes.undoGroup', { key: m.key, label: m.label }); }
          if (m.type === 'openChat' && m.chatId) { await run('relay.changes.openChat', { chatId: m.chatId }); }
        } catch (e) { logError('changes panel: action failed', e); }
      }),
      view.onDidChangeVisibility(() => { if (view.visible) { void this.post(); } }),
      view.onDidDispose(() => { this.view = undefined; }),
    ];
    this.syncBadge();
    // Loaded after the listener is in place: the page's first message ("ready") is never missed
    view.webview.html = webviewHtml(view.webview, this.extensionUri, {
      title: 'Changes',
      styles: [['team', 'changes.css']],
      scripts: [['team', 'changes.js']],
      body: '<main id="root" aria-live="polite"></main>',
    });
  }

  /** Groups (one per chat) and their files; counts reflect the current file, user edits included. */
  private async groups(): Promise<ChangeGroup[]> {
    const groups = new Map<string, ChangeGroup>();
    for (const [path, e] of this.tracker.list()) {
      const key = groupKey(e);
      const o = e.owner;
      const g = groups.get(key) ?? {
        key, label: o?.label ?? 'Other agent changes', chatId: o?.chatId, folder: o?.folder ? tildify(o.folder) : undefined, files: [],
        source: o?.source, spec: o?.spec ? vscode.workspace.asRelativePath(o.spec) : undefined, reason: o?.reason ?? (o ? undefined : 'Not tied to a chat'),
      };
      groups.set(key, g);
      if (e.updatedAt && (!g.updatedAt || e.updatedAt > g.updatedAt)) { g.updatedAt = e.updatedAt; }
      const current = (await this.io.read(path)) ?? '';
      // Back to how it was (undone in the chat, or by hand): no longer pending
      if (current === (e.baseline ?? '')) { void this.tracker.prune(p => p === path); continue; }
      const { added, removed } = countLineChanges(e.baseline ?? '', current);
      const rel = vscode.workspace.asRelativePath(path);
      const dir = rel === path ? nodePath.dirname(path) : nodePath.dirname(rel);
      g.files.push({ path, name: nodePath.basename(path), dir: dir === '.' ? '' : dir, added, removed, isNew: e.baseline === null, agent: e.agent ?? o?.agent });
    }
    return [...groups.values()].filter(g => g.files.length);
  }

  /** Send the state (not while hidden: sent on showing). */
  private async post(): Promise<void> {
    if (!this.view?.visible) { return; }
    let groups: ChangeGroup[] = [];
    try { groups = await this.groups(); } catch (e) { logError('changes panel: listing failed', e); }
    void this.view?.webview.postMessage({ type: 'state', groups });
  }

  dispose(): void {
    if (this.timer) { clearTimeout(this.timer); }
    this.viewSubs.forEach(s => s.dispose());
    this.subs.forEach(s => s.dispose());
  }
}

/** The Keep / Undo commands and the baseline diff provider; returns the Changes panel (the Cockpit's Changes tab). */
export function registerChangesView(
  context: vscode.ExtensionContext,
  tracker: ChangeTracker,
  io: { read(p: string): Promise<string | null> },
): ChangesPanel {
  const provider = new BaselineContentProvider(tracker);
  const panel = new ChangesPanel(context.extensionUri, tracker, io);
  const pending = () => tracker.list().length;

  const pathOf = (arg?: PathArg): string | undefined => {
    if (arg instanceof vscode.Uri) { return arg.fsPath; }
    return typeof arg?.path === 'string' ? arg.path : undefined;
  };

  const reg = vscode.commands.registerCommand;
  context.subscriptions.push(
    panel,
    vscode.workspace.registerTextDocumentContentProvider(BASELINE_SCHEME, provider),
    reg('relay.changes.openDiff', async (arg?: PathArg) => {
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
    reg('relay.changes.keep', async (arg?: PathArg) => {
      const path = pathOf(arg);
      if (path) { await tracker.keep(path); }
    }),
    reg('relay.changes.undo', async (arg?: PathArg) => {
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
    reg('relay.changes.keepGroup', async (g?: GroupArg) => {
      if (typeof g?.key === 'string') { const paths = new Set(panel.pathsOf(g.key)); await tracker.keepAll(p => paths.has(p)); }
    }),
    reg('relay.changes.undoGroup', async (g?: GroupArg) => {
      if (typeof g?.key !== 'string') { return; }
      const paths = new Set(panel.pathsOf(g.key));
      if (!paths.size) { return; }
      const ok = await vscode.window.showWarningMessage(`Undo the ${paths.size} file(s) changed in "${g.label ?? 'this chat'}"?`, { modal: true }, 'Undo All');
      if (ok !== 'Undo All') { return; }
      const skipped = await tracker.undoAll(false, p => paths.has(p));
      if (skipped.length) {
        const choice = await vscode.window.showWarningMessage(
          `${skipped.length} file(s) were edited after the agent: ${skipped.map(p => nodePath.basename(p)).join(', ')}. Undo them anyway?`, { modal: true }, 'Undo Anyway');
        if (choice === 'Undo Anyway') { for (const p of skipped) { await tracker.undo(p, true); } }
      }
    }),
    reg('relay.changes.openChat', async (g?: GroupArg) => {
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
  return panel;
}

function tildify(p: string): string {
  const home = process.env.HOME ?? '';
  return home && p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}
