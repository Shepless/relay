import * as vscode from 'vscode';
import * as nodePath from 'node:path';
import type { ChangeTracker } from './ChangeTracker';
import type { PendingChange } from './ChangeTracker';
import { countLineChanges } from './diffUtil';
import { reconcilePendingChanges } from './ChangeReconciler';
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

type FileRow = { path: string; name: string; dir: string; added: number; removed: number; isNew: boolean; isDeleted: boolean; agent?: string };
/** How the Changes tab reads files: the disk when it can (as ChangeTracker does), else editor buffers first. */
type ChangesIO = { read(p: string): Promise<string | null>; readDisk?(p: string): Promise<string | null> };
/** Delay before re-checking pending changes after saves, file operations or a git command. */
const RECONCILE_DELAY_MS = 250;
/** A group and where its changes came from (source, slice spec, why they are held here, last write). */
export type ChangeGroup = {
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
  private reconcileTimer: NodeJS.Timeout | undefined;
  private gitWatchers: vscode.Disposable[] = [];
  private disposed = false;
  /** The check running now: one at a time, so bursts of events never start git passes side by side. */
  private inFlight: Promise<string[]> | undefined;
  /** Asked for while one ran: run once more after it (`startup` if any request was). */
  private rerun: { startup: boolean } | undefined;
  /** Asked for while a turn ran: run when the last turn ends. */
  private afterBusy: { startup: boolean } | undefined;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly tracker: ChangeTracker,
    private readonly io: ChangesIO,
    /** Whether an agent turn is running: its entries may equal their baseline until it writes, so none is dropped then. */
    private readonly busy: () => boolean = () => false,
    /** Called whenever an agent turn ends: a check put off while turns ran is done then. */
    onTurnEnd?: (listener: () => void) => vscode.Disposable,
  ) {
    const later = () => this.scheduleReconcile();
    if (onTurnEnd) { this.subs.push(onTurnEnd(() => this.afterTurns())); }
    this.subs.push(
      tracker.onDidChange(() => { this.syncBadge(); this.schedule(); }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => { this.watchGit(); this.syncBadge(); this.schedule(); later(); }),
      // Saved, deleted, created or committed outside a turn (by hand, in a terminal): re-checked
      vscode.workspace.onDidSaveTextDocument(later),
      vscode.workspace.onDidDeleteFiles(later),
      vscode.workspace.onDidCreateFiles(later),
    );
    this.watchGit();
    this.syncBadge();
    // Entries saved by an earlier window may since have been committed or reverted
    this.reconcileTimer = setTimeout(() => { this.reconcileTimer = undefined; void this.reconcile(true); }, 100);
  }

  /** A watcher per workspace folder on its repository's HEAD, index and refs (commits, checkouts, resets). */
  private watchGit(): void {
    this.gitWatchers.forEach(w => w.dispose());
    this.gitWatchers = (vscode.workspace.workspaceFolders ?? []).map(f => {
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(f, '.git/{HEAD,index,refs/**}'));
      const later = () => this.scheduleReconcile();
      return vscode.Disposable.from(w, w.onDidChange(later), w.onDidCreate(later), w.onDidDelete(later));
    });
  }

  /** Bursts of saves or git writes: one check per 250 ms at most. */
  private scheduleReconcile(): void {
    if (this.reconcileTimer || this.disposed) { return; }
    this.reconcileTimer = setTimeout(() => { this.reconcileTimer = undefined; void this.reconcile(false); }, RECONCILE_DELAY_MS);
  }

  /**
   * Drop pending changes that were committed, or are back to their baseline (see
   * reconcilePendingChanges); not while a turn runs, whose end does the same. Returns the paths dropped.
   */
  async reconcile(startup = false): Promise<string[]> {
    if (this.disposed || !this.tracker.size) { return []; }
    if (this.busy()) {
      this.afterBusy = { startup: startup || !!this.afterBusy?.startup };
      return [];
    }
    if (this.inFlight) {
      this.rerun = { startup: startup || !!this.rerun?.startup };
      return this.inFlight;
    }
    const run = reconcilePendingChanges(this.tracker, this.io, { startup }).then(gone => { this.schedule(); return gone; }, e => {
      logError('changes panel: reconciling failed', e);
      return [] as string[];
    });
    this.inFlight = run;
    try {
      return await run;
    } finally {
      this.inFlight = undefined;
      const again = this.rerun;
      this.rerun = undefined;
      if (again) { void this.reconcile(again.startup); }
    }
  }

  /** A turn ended: once none runs, do the check that was put off. */
  private afterTurns(): void {
    const pending = this.afterBusy;
    if (!pending || this.busy() || this.disposed) { return; }
    this.afterBusy = undefined;
    if (pending.startup) { void this.reconcile(true); } else { this.scheduleReconcile(); }
  }

  /** The view badge and the `relay.hasPendingChanges` context key (Keep all / Undo all buttons). */
  syncBadge(): void {
    const count = this.tracker.pending().length;
    if (this.view) { this.view.badge = count ? { value: count, tooltip: `${count} pending file(s)` } : undefined; }
    void vscode.commands.executeCommand('setContext', 'relay.hasPendingChanges', count > 0);
  }

  /** The paths of a group (for Keep / Undo on it). */
  pathsOf(key: string): string[] {
    return this.tracker.pending().filter(([, e]) => groupKey(e) === key).map(([p]) => p);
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

  /**
   * Groups (one per chat) and their files; counts reflect the file on disk, as ChangeTracker
   * reads it. A file back to its baseline is no longer pending and leaves the tracker at once
   * (so the Dashboard and the badge drop it too), except while a turn runs. Provisional entries
   * are left out, as everywhere else (`ChangeTracker.pending`).
   */
  async buildGroups(): Promise<ChangeGroup[]> {
    const groups = new Map<string, ChangeGroup>();
    const readDisk = (p: string) => this.io.readDisk ? this.io.readDisk(p) : this.io.read(p);
    for (const [path, e] of this.tracker.pending()) {
      const key = groupKey(e);
      const o = e.owner;
      const g = groups.get(key) ?? {
        key, label: o?.label ?? 'Other agent changes', chatId: o?.chatId, folder: o?.folder ? tildify(o.folder) : undefined, files: [],
        source: o?.source, spec: o?.spec ? vscode.workspace.asRelativePath(o.spec) : undefined, reason: o?.reason ?? (o ? undefined : 'Not tied to a chat'),
      };
      groups.set(key, g);
      if (e.updatedAt && (!g.updatedAt || e.updatedAt > g.updatedAt)) { g.updatedAt = e.updatedAt; }
      // (null: missing. An empty new file is not its missing baseline, nor a deleted file an empty one)
      const current = await readDisk(path);
      // Back to how it was (undone in the chat, or by hand): no longer pending
      if (current === e.baseline && !this.busy()) {
        await this.tracker.prune(p => p === path);
        if (!this.tracker.get(path)) { continue; }
      }
      const isDeleted = current === null && e.baseline !== null;
      const { added, removed } = countLineChanges(e.baseline ?? '', current ?? '');
      const rel = vscode.workspace.asRelativePath(path);
      const dir = rel === path ? nodePath.dirname(path) : nodePath.dirname(rel);
      g.files.push({ path, name: nodePath.basename(path), dir: dir === '.' ? '' : dir, added, removed, isNew: e.baseline === null, isDeleted, agent: e.agent ?? o?.agent });
    }
    return [...groups.values()].filter(g => g.files.length);
  }

  /** Send the state (not while hidden: sent on showing). */
  private async post(): Promise<void> {
    if (!this.view?.visible) { return; }
    let groups: ChangeGroup[] = [];
    try { groups = await this.buildGroups(); } catch (e) { logError('changes panel: listing failed', e); }
    void this.view?.webview.postMessage({ type: 'state', groups });
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) { clearTimeout(this.timer); }
    if (this.reconcileTimer) { clearTimeout(this.reconcileTimer); }
    this.gitWatchers.forEach(w => w.dispose());
    this.viewSubs.forEach(s => s.dispose());
    this.subs.forEach(s => s.dispose());
  }
}

/** The Keep / Undo commands and the baseline diff provider; returns the Changes panel (the Cockpit's Changes tab). */
export function registerChangesView(
  context: vscode.ExtensionContext,
  tracker: ChangeTracker,
  io: ChangesIO,
  /** Whether an agent turn is running (see ChangesPanel). */
  busy: () => boolean = () => false,
  /** Called whenever an agent turn ends (see ChangesPanel). */
  onTurnEnd?: (listener: () => void) => vscode.Disposable,
): ChangesPanel {
  const provider = new BaselineContentProvider(tracker);
  const panel = new ChangesPanel(context.extensionUri, tracker, io, busy, onTurnEnd);
  /** Keep all / Undo all act on what the Changes tab lists: never on a running turn's provisional entries. */
  const listed = () => { const paths = new Set(tracker.pending().map(([p]) => p)); return (p: string) => paths.has(p); };
  const pending = () => tracker.pending().length;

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
    reg('relay.changes.keepAll', async () => { await tracker.keepAll(listed()); }),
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
      const skipped = await tracker.undoAll(false, listed());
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
