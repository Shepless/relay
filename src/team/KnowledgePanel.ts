import * as vscode from 'vscode';
import * as path from 'node:path';

import type { ReviewInbox } from './ReviewInbox';
import type { KnowledgeHealthService } from './KnowledgeHealthService';
import type { KnowledgeSelection } from '../chat/KnowledgeSelection';
import { projectAreas } from './AgentKnowledge';
import { knowledgeDirs, type KnowledgeArea } from './Knowledge';
import { isModuleCoveredByAreas } from './Librarian';
import { logError } from '../utils/Logger';
import { webviewHtml } from '../ui/WebviewHtml';

export const KNOWLEDGE_VIEW_ID = 'relay-knowledge';

type UncoveredModule = { modulePath: string; addedLines: number; files: string[] };

/**
 * The Knowledge tab: every Knowledge Pack the project sees (health, scope, effort floor,
 * required reviewers, cost), modules no pack covers, and the pack actions. Redrawn when packs
 * change on disk, when knowledge health changes, and when proposals are kept.
 */
export class KnowledgePanel implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private readonly subs: vscode.Disposable[] = [];
  private watchers: vscode.Disposable[] = [];
  /** New modules with no Knowledge Pack, found at the end of a turn. */
  private uncoveredModules: UncoveredModule[] = [];
  /** Modules the user asked never to be nudged about (workspace state, read when pruning). */
  private ignoredModules: () => readonly string[] = () => [];
  private readonly changed = new vscode.EventEmitter<void>();
  /** Fires when the packs or the uncovered modules may have changed (the Dashboard's count redraws). */
  readonly onDidChange = this.changed.event;

  constructor(private readonly extensionUri: vscode.Uri, private readonly review: ReviewInbox, private readonly health?: KnowledgeHealthService, private readonly pins?: KnowledgeSelection,
    /** The project's packs (tests give their own). */
    private readonly areasOf: () => KnowledgeArea[] = projectAreas) {
    this.subs.push(review.onDidChange(() => this.schedule()), vscode.workspace.onDidChangeWorkspaceFolders(() => { this.watch(); this.schedule(); }));
    if (health) { this.subs.push(health.onDidChange(() => this.schedule())); }
    if (pins) {
      const onPins = () => this.schedule();
      pins.on('changed', onPins);
      this.subs.push({ dispose: () => pins.off('changed', onPins) });
    }
    this.watch();
  }

  /** Watch every knowledge folder (project and shared) for Markdown changes. */
  private watch(): void {
    this.watchers.forEach(w => w.dispose());
    this.watchers = knowledgeDirs((vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath)).map(({ dir }) => {
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(dir), '**/*.md'));
      w.onDidCreate(() => this.schedule()); w.onDidChange(() => this.schedule()); w.onDidDelete(() => this.schedule());
      return w;
    });
  }

  /** Where the ignored modules are read from (wired by the extension). */
  setIgnoredModules(get: () => readonly string[]): void {
    this.ignoredModules = get;
  }

  /** The modules last found without a Knowledge Pack (replaces the list). */
  setUncoveredModules(modules: UncoveredModule[]): void {
    this.uncoveredModules = modules.map(m => ({ ...m, files: [...m.files] }));
    this.pruneCoveredModules();
    this.schedule();
  }

  /** How many modules no Knowledge Pack covers (the Dashboard's nudge). */
  uncoveredModuleCount(): number {
    this.pruneCoveredModules();
    return this.uncoveredModules.length;
  }

  /**
   * Drop the modules a pack now covers or the user ignored: a pack kept from the Inbox lands on
   * disk after the Librarian listed the module, and nothing re-runs the Librarian. Returns
   * whether the list changed.
   */
  pruneCoveredModules(): boolean {
    if (!this.uncoveredModules.length) { return false; }
    let kept = this.uncoveredModules;
    try {
      const areas = this.areasOf();
      const ignored = this.ignoredModules();
      kept = this.uncoveredModules.filter(m => !isModuleCoveredByAreas(m.modulePath, areas, ignored));
    } catch (e) { logError('knowledge panel: coverage check failed', e); }
    if (kept.length === this.uncoveredModules.length) { return false; }
    this.uncoveredModules = kept;
    this.schedule();
    return true;
  }

  /** A module the user drafted a pack for or ignored: no longer nudged. */
  removeUncoveredModule(modulePath: string): void {
    this.uncoveredModules = this.uncoveredModules.filter(m => m.modulePath !== modulePath);
    this.schedule();
  }

  /** File changes come in bursts (a pack written file by file): at most one post per THROTTLE_MS. */
  private static readonly THROTTLE_MS = 300;
  private timer: NodeJS.Timeout | undefined;
  private lastSent = '';
  private schedule(): void {
    this.changed.fire();
    if (this.timer) { return; }
    this.timer = setTimeout(() => { this.timer = undefined; this.post(); }, KnowledgePanel.THROTTLE_MS);
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'resources')] };
    this.subs.push(
      view.webview.onDidReceiveMessage(async (m: { type: string; id?: string; path?: string }) => {
        if (m.type === 'ready') { this.post(true); }
        if (m.type === 'openArea' && m.id) {
          const area = projectAreas().find(a => a.name === m.id);
          if (area) { await vscode.window.showTextDocument(vscode.Uri.file(path.join(area.dir, 'README.md'))); }
        }
        if (m.type === 'pinKnowledge') { await vscode.commands.executeCommand('relay.knowledge.pin', m.id); }
        if (m.type === 'draftPack') { await vscode.commands.executeCommand('relay.knowledge.draftPack', m.path); }
        if (m.type === 'ignoreModule' && m.path) { await vscode.commands.executeCommand('relay.knowledge.ignoreModule', m.path); }
        if (m.type === 'refreshKnowledge') { await vscode.commands.executeCommand('relay.refreshKnowledge', m.id); }
        if (m.type === 'checkKnowledge') { await vscode.commands.executeCommand('relay.checkKnowledge'); }
        if (m.type === 'rules') { await vscode.commands.executeCommand('relay.editRules'); }
      }),
      view.onDidChangeVisibility(() => { if (view.visible) { this.post(true); } }),
      view.onDidDispose(() => { this.view = undefined; }),
    );
    // Loaded after the listener is in place: the page's first message ("ready") is never missed
    view.webview.html = webviewHtml(view.webview, this.extensionUri, {
      title: 'Knowledge',
      styles: [['knowledge', 'knowledge.css']],
      scripts: [['knowledge', 'knowledge.js']],
      body: '<main id="root" aria-live="polite"></main>',
    });
  }

  /** Send the state: not while hidden (sent on showing), not when unchanged unless `force`. */
  private post(force = false): void {
    this.pruneCoveredModules();
    if (!this.view || (!force && !this.view.visible)) { return; }
    let stale: Array<{ area: string; count: number }> = [];
    try { stale = this.health?.summary() ?? []; } catch (e) { logError('knowledge panel: health failed', e); }
    let packs: unknown[] = [];
    try {
      const count = new Map(stale.map(k => [k.area, k.count]));
      packs = projectAreas().map(a => ({
        name: a.name, title: a.title, description: a.description, scope: a.scope, everyone: !!a.everyone, minEffort: a.minEffort,
        requireReview: a.requireReview ?? [], files: a.files.length, tokens: a.tokens, staleCount: count.get(a.name) ?? 0,
        pinned: !!this.pins?.has(a.name),
      }));
    } catch (e) { logError('knowledge panel: packs failed', e); }
    const body = JSON.stringify({ packs, stale, uncoveredModules: this.uncoveredModules });
    if (!force && body === this.lastSent) { return; }
    this.lastSent = body;
    void this.view.webview.postMessage({ type: 'state', ...JSON.parse(body), now: Date.now() });
  }

  dispose(): void {
    if (this.timer) { clearTimeout(this.timer); }
    this.watchers.forEach(w => w.dispose());
    this.subs.forEach(s => s.dispose());
    this.changed.dispose();
  }
}
