import * as vscode from 'vscode';

import type { TeamTracker } from './TeamTracker';
import type { ReviewInbox } from './ReviewInbox';
import * as path from 'node:path';
import { projectAreas, TeamCheck, teamChecks } from './AgentKnowledge';
import type { KnowledgeHealthService } from './KnowledgeHealthService';
import type { WorkTree } from './WorkTree';
import { logError } from '../utils/Logger';
import { webviewHtml } from '../ui/WebviewHtml';
import { detectLegacyProject } from './LegacyMigration';
import type { BoardSummary } from '../roadmap/BoardModel';

export const TEAM_VIEW_ID = 'relay-team';

/** The rest of Relay as the Dashboard summarises it: counts only, read when the page is drawn. */
export interface DashboardSources {
  /** Pending Keep/Undo files, and the chats they came from. */
  changesSummary: { files: number; chats: number };
  /** Background tasks by state. */
  tasksSummary: { running: number; queued: number; needsYou: number };
  /** The roadmap: the milestone in progress, slices ready to start or to tick. */
  boardSummary: BoardSummary;
  /** Modules the Librarian found that no Knowledge Pack covers. */
  uncoveredModulesCount: number;
  /** Each runner in use: its worst usage limit (percent used), and whether one is reached. */
  quotaSummary: Array<{ name: string; icon: string; usedPercent?: number; limited: boolean }>;
}

/**
 * The team panel: a webview view with a lane per agent (status, model,
 * activity, latest message, stop), the hand-off flow and subscription quotas.
 * State comes from TeamTracker; the page (resources/team) draws it.
 */
export class TeamPanel implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private readonly subs: vscode.Disposable[] = [];
  /** The upgrade cards were applied: offer Lead's prose clean-up at the top of the panel. */
  private showPolishBanner = false;

  constructor(private readonly extensionUri: vscode.Uri, private readonly tracker: TeamTracker, private readonly work: WorkTree, private readonly review: ReviewInbox,
    private readonly isBusy: (sessionId: string) => boolean = () => false, private readonly health?: KnowledgeHealthService) {
    this.subs.push(tracker.onDidChange(() => this.schedule()), work.onDidChange(() => this.schedule()), review.onDidChange(() => this.schedule()));
    if (health) { this.subs.push(health.onDidChange(() => this.schedule())); }
  }

  private readonly sources: { [K in keyof DashboardSources]?: () => DashboardSources[K] } = {};

  /**
   * Give the Dashboard one of its summaries (parts of Relay made after this panel: the task
   * queue, the roadmap). `onChange`: redraw when it fires.
   */
  setDashboardSource<K extends keyof DashboardSources>(key: K, get: () => DashboardSources[K], onChange?: (listener: () => void) => { dispose(): void }): void {
    (this.sources as Record<K, () => DashboardSources[K]>)[key] = get;
    if (onChange) { this.subs.push(onChange(() => this.schedule())); }
    this.schedule();
  }

  /** Something a summary reads changed without an event of its own (the Librarian's modules). */
  refresh(): void {
    this.schedule();
  }

  /** Show (or hide) the "clean up prose with Lead" banner at the top. */
  offerPolishBanner(show: boolean): void {
    this.showPolishBanner = show;
    this.schedule();
  }

  /** Updates come in bursts while agents work: at most one post per THROTTLE_MS. */
  private static readonly THROTTLE_MS = 300;
  private timer: NodeJS.Timeout | undefined;
  private lastSent = '';
  private schedule(): void {
    if (this.timer) { return; }
    this.timer = setTimeout(() => { this.timer = undefined; this.post(); }, TeamPanel.THROTTLE_MS);
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const media = vscode.Uri.joinPath(this.extensionUri, 'resources');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    this.subs.push(
      view.webview.onDidReceiveMessage(async (m: { type: string; agent?: string; sessionId?: string; chatId?: string; id?: string; path?: string; action?: 'keep' | 'edit' | 'drop' }) => {
        if (m.type === 'stopNode' && m.sessionId) {
          const ids = this.work.sessionsUnder(m.sessionId);
          await this.tracker.stopSessions(ids);
          // (cards whose work had already ended without Relay seeing it are settled too)
          this.work.settle(ids, id => this.isBusy(id));
        }
        if (m.type === 'sideQuestion') { await vscode.commands.executeCommand('relay.sideQuestion', m.chatId); }
        if (m.type === 'openChat' && m.chatId) { await vscode.commands.executeCommand('relay.openSession', m.chatId); }
        if (m.type === 'ready') { this.post(true); }
        if (m.type === 'stopAll') { await vscode.commands.executeCommand('relay.stopAll'); }
        if (m.type === 'open' && m.agent) { await vscode.commands.executeCommand('relay.openChat', m.agent); }
        if (m.type === 'edit' && m.agent) { await vscode.commands.executeCommand('relay.editAgent', m.agent); }
        if (m.type === 'new') { await vscode.commands.executeCommand('relay.newAgent'); }
        if (m.type === 'openArea' && m.id) {
          const area = projectAreas().find(a => a.name === m.id);
          if (area) { await vscode.window.showTextDocument(vscode.Uri.file(path.join(area.dir, 'README.md'))); }
        }
        if (m.type === 'refreshKnowledge') { await vscode.commands.executeCommand('relay.refreshKnowledge', m.id); }
        if (m.type === 'workflows') { await vscode.commands.executeCommand('relay.editWorkflow'); }
        if (m.type === 'review' && m.id && m.action) { await vscode.commands.executeCommand(`relay.review.${m.action}`, m.id); }
        if (m.type === 'chat') { await vscode.commands.executeCommand('relay.newChat'); }
        if (m.type === 'openArtifact' && m.path) { await vscode.commands.executeCommand('relay.ledger.openItem', m.path); }
        if (m.type === 'checkKnowledge') { await vscode.commands.executeCommand('relay.checkKnowledge'); }
        if (m.type === 'upgradeRelay') { await vscode.commands.executeCommand('relay.upgradeProject'); }
        if (m.type === 'dismissPolish') { this.offerPolishBanner(false); }
        if (m.type === 'polishUpgrade') { this.offerPolishBanner(false); await vscode.commands.executeCommand('relay.upgradeProject.polishWithLead'); }
        if (m.type === 'reviewAll' && m.action === 'keep') { await vscode.commands.executeCommand('relay.review.keepAll'); }
        if (m.type === 'reviewAll' && m.action === 'drop') { await vscode.commands.executeCommand('relay.review.dropAll'); }
        if (m.type === 'runSlice' && typeof m.path === 'string') { await vscode.commands.executeCommand('relay.roadmap.runSlice', m.path); }
        if (m.type === 'openTheater') { await vscode.commands.executeCommand('relay.openRunTheater', typeof m.id === 'string' ? m.id : undefined); }
        if (m.type === 'planMilestone') { await vscode.commands.executeCommand('relay.roadmap.planMilestone', m.id); }
      }),
      view.onDidChangeVisibility(() => { if (view.visible) { this.post(true); } }),
      view.onDidDispose(() => { this.view = undefined; }),
    );
    // Loaded after the listener is in place: the page's first message ("ready") is never missed
    view.webview.html = this.html(view.webview);
  }

  /** Whether the panel is on screen. */
  isVisible(): boolean {
    return !!this.view?.visible;
  }

  /**
   * Send the state to the page: not while hidden (it is sent on showing), not when it is the
   * same as last time. `force`: the page asked (loaded or reloaded), so always send.
   */
  private post(force = false): void {
    if (!this.view || (!force && !this.view.visible)) { return; }
    let work: ReturnType<WorkTree['snapshot']> = { running: [], finished: [] };
    try { work = this.work.snapshot(); } catch (e) { logError('team panel: work view failed', e); }
    let checks: TeamCheck[] = [];
    try { checks = teamChecks(); } catch (e) { logError('team panel: checks failed', e); }
    let knowledge: unknown[] = [];
    try { knowledge = this.health?.summary() ?? []; } catch (e) { logError('team panel: knowledge health failed', e); }
    // A project still on folder specialists: a banner offering the upgrade (hidden while its cards wait in To review)
    const review = this.review.list();
    let legacyUpgrade: { summaryText: string } | undefined;
    try {
      const status = review.some(i => i.kind === 'upgrade') ? undefined : detectLegacyProject(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
      legacyUpgrade = status ? { summaryText: status.summaryText } : undefined;
    } catch (e) { logError('team panel: legacy check failed', e); }
    const dashboard: Partial<DashboardSources> = {};
    for (const key of Object.keys(this.sources) as Array<keyof DashboardSources>) {
      try { (dashboard as Record<string, unknown>)[key] = this.sources[key]?.(); } catch (e) { logError(`team panel: ${key} failed`, e); }
    }
    const body = JSON.stringify({ state: this.tracker.snapshot(), work, review, checks, knowledge, legacyUpgrade, polishBanner: this.showPolishBanner, dashboard });
    if (!force && body === this.lastSent) { return; }
    this.lastSent = body;
    void this.view.webview.postMessage({ type: 'state', ...JSON.parse(body), now: Date.now() });
  }

  private html(webview: vscode.Webview): string {
    return webviewHtml(webview, this.extensionUri, {
      title: 'Team',
      styles: [['team', 'team.css']],
      scripts: [['team', 'team.js']],
      body: `<main id="root" aria-live="polite"></main>`,
    });
  }

  dispose(): void {
    this.subs.forEach(s => s.dispose());
  }
}
