import * as vscode from 'vscode';

import { log, logError } from '../utils/Logger';
import { webviewHtml } from '../ui/WebviewHtml';
import { TASKS_FORM_HTML } from './TasksPanel';
import { PLAN_FLOW_SCRIPT, PLAN_FLOW_STYLES } from '../roadmap/RoadmapBoard';

/** The Cockpit's tabs, in the order of its tab strip. */
export const COCKPIT_TABS = ['work', 'changes', 'inbox', 'plan', 'packs', 'tasks', 'history', 'quota'] as const;
export type CockpitTab = typeof COCKPIT_TABS[number];

/** The page scripts that draw the tabs (one script can draw two tabs: team draws Dashboard and Inbox). */
export type CockpitPaneName = 'team' | 'changes' | 'knowledge' | 'tasks' | 'sessions' | 'subs' | 'plan';

/** Which pane draws each tab. */
export const TAB_PANE: Readonly<Record<CockpitTab, CockpitPaneName>> = {
  work: 'team', inbox: 'team', changes: 'changes', plan: 'plan', packs: 'knowledge', tasks: 'tasks', history: 'sessions', quota: 'subs',
};

/** The view ids the Cockpit replaced: their `.focus` commands open its tab instead. */
export const LEGACY_FOCUS_TABS: Readonly<Record<string, CockpitTab>> = {
  'relay-changes': 'changes', 'relay-tasks': 'tasks', 'relay-knowledge': 'packs', 'relay-history': 'history', 'relay-subscriptions': 'quota',
};

export function isCockpitTab(v: unknown): v is CockpitTab {
  return typeof v === 'string' && (COCKPIT_TABS as readonly string[]).includes(v);
}

/** Tab names as the user sees them, for the keys kept from before the renames (Work, Packs). */
export const TAB_ALIASES: Readonly<Record<string, CockpitTab>> = { dashboard: 'work', knowledge: 'packs' };

/** A tab from its key or its shown name (`dashboard`, `knowledge`); undefined for anything else. */
export function resolveCockpitTab(v: unknown): CockpitTab | undefined {
  if (isCockpitTab(v)) { return v; }
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(TAB_ALIASES, v) ? TAB_ALIASES[v] : undefined;
}

/** What `relay.toggleTeam` does, from where the Cockpit is: pure, so the state machine is testable. */
export function toggleTeamAction(visible: boolean, activeTab: CockpitTab): 'close' | 'show-work' {
  return visible && activeTab === 'work' ? 'close' : 'show-work';
}

/** A panel that can draw into a pane (the existing tab panels: their `resolveWebviewView`). */
export interface PaneProvider { resolveWebviewView(view: vscode.WebviewView): void }

/** A real webview showing the Cockpit page: the sidebar view, or the popped-out editor panel. */
interface Host { webview: vscode.Webview; visible(): boolean }

/**
 * A pane's stand-in for a `WebviewView`. Each tab panel was written for a view of its own; here
 * it gets this instead and runs unchanged: what it posts goes to every Cockpit page tagged with
 * its pane, it hears only messages its pane script sent, it is "visible" while its tab can be
 * seen (or, for live panes, while the Cockpit can), and its badge is passed up to the Cockpit.
 * The html and options it sets are ignored: the Cockpit page holds every pane.
 */
class PaneView {
  readonly messages = new vscode.EventEmitter<unknown>();
  readonly visibility = new vscode.EventEmitter<void>();
  readonly disposal = new vscode.EventEmitter<void>();
  private shown = false;
  readonly webview: Partial<vscode.Webview>;

  constructor(readonly name: CockpitPaneName, private readonly cockpit: CockpitPanel) {
    this.webview = {
      options: {},
      // (each page script is in the Cockpit's own page)
      set html(_v: string) { /* ignored */ },
      get html() { return ''; },
      cspSource: '',
      asWebviewUri: (u: vscode.Uri) => u,
      postMessage: (m: unknown) => { this.cockpit.broadcast({ ...(m as object), pane: this.name }); return Promise.resolve(true); },
      onDidReceiveMessage: this.messages.event,
    };
  }

  get visible(): boolean { return this.shown; }

  /** Set the visibility; fires the change event only on a change. */
  setVisible(v: boolean): void {
    if (v === this.shown) { return; }
    this.shown = v;
    this.visibility.fire();
  }

  set badge(b: vscode.ViewBadge | undefined) { this.cockpit.setPaneBadge(this.name, b); }
  get badge(): vscode.ViewBadge | undefined { return undefined; }

  get onDidChangeVisibility(): vscode.Event<void> { return this.visibility.event; }
  get onDidDispose(): vscode.Event<void> { return this.disposal.event; }

  /** As a `WebviewView` for the panel (it only uses the members above). */
  asView(): vscode.WebviewView { return this as unknown as vscode.WebviewView; }

  dispose(): void {
    this.disposal.fire();
    this.messages.dispose(); this.visibility.dispose(); this.disposal.dispose();
  }
}

/**
 * The Relay Cockpit: one secondary-sidebar view (`relay-team`) with a tab strip (Dashboard,
 * Changes, Inbox, Plan, Knowledge, Tasks, History, Quota) whose panes are the old tab panels, all in one
 * document, so a tab switch only toggles visibility (no reload, scroll kept). `popOut()` opens
 * the same page in an editor panel (docked beside a chat), fed by the same panes and router.
 */
export class CockpitPanel implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private popped: vscode.WebviewPanel | undefined;
  private readonly hosts = new Set<Host>();
  private readonly panes = new Map<CockpitPaneName, { view: PaneView; live: boolean }>();
  private readonly subs: vscode.Disposable[] = [];
  private tab: CockpitTab = 'work';
  private readonly tabChanged = new vscode.EventEmitter<CockpitTab>();
  /** Fired when the shown tab changes (from the page or `selectTab`). */
  readonly onDidChangeTab = this.tabChanged.event;

  constructor(private readonly extensionUri: vscode.Uri) {
    void vscode.commands.executeCommand('setContext', 'relay.cockpitTab', this.tab);
  }

  /** The tab shown (in every Cockpit page). */
  get activeTab(): CockpitTab { return this.tab; }

  /**
   * Put a panel in its pane. `live`: it is told it is visible whenever the Cockpit is (its
   * tab's count badge stays current); otherwise only while its tab is shown (panes whose
   * showing starts work, such as the usage probes of Quota).
   */
  attach(name: CockpitPaneName, provider: PaneProvider, opts: { live?: boolean } = {}): void {
    const view = new PaneView(name, this);
    this.panes.set(name, { view, live: !!opts.live });
    try { provider.resolveWebviewView(view.asView()); } catch (e) { logError(`cockpit: ${name} pane failed`, e); }
    this.syncVisibility();
  }

  /** Whether the sidebar Cockpit is on screen (the popped-out one does not count: the toggle hides the sidebar). */
  isVisible(): boolean {
    return !!this.view?.visible;
  }

  /** Show a tab in every Cockpit page (its key, or an alias such as `dashboard`). */
  selectTab(name: CockpitTab | string): void {
    const tab = resolveCockpitTab(name);
    if (!tab) { return; }
    const changed = tab !== this.tab;
    this.tab = tab;
    this.broadcast({ type: 'cockpit.tab', tab });
    if (changed) {
      void vscode.commands.executeCommand('setContext', 'relay.cockpitTab', tab);
      this.tabChanged.fire(tab);
      this.syncVisibility();
    }
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    log('cockpit: view resolved');
    const host: Host = { webview: view.webview, visible: () => view.visible };
    this.subs.push(
      view.onDidChangeVisibility(() => this.syncVisibility()),
      view.onDidDispose(() => { this.hosts.delete(host); this.view = undefined; this.syncVisibility(); }),
    );
    this.mount(host);
    this.syncPendingBadge();
  }

  /** Open (or bring forward) the Cockpit as an editor panel beside the active one. */
  popOut(): void {
    if (this.popped) { this.popped.reveal(); return; }
    const panel = vscode.window.createWebviewPanel('relay.cockpit', 'Relay Cockpit', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false }, {
      enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'resources')],
    });
    panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'resources', 'icon.svg');
    this.popped = panel;
    const host: Host = { webview: panel.webview, visible: () => panel.visible };
    panel.onDidChangeViewState(() => this.syncVisibility());
    panel.onDidDispose(() => { this.hosts.delete(host); this.popped = undefined; this.syncVisibility(); });
    this.mount(host, true);
  }

  /** Send to every Cockpit page (a pane's state, the tab, the badges). */
  broadcast(message: unknown): void {
    for (const h of this.hosts) { void h.webview.postMessage(message).then(undefined, () => undefined); }
  }

  /** A pane set its badge (Changes: pending files): shown on the sidebar view too. */
  setPaneBadge(name: CockpitPaneName, badge: vscode.ViewBadge | undefined): void {
    this.badges.set(name, badge);
    this.syncPendingBadge();
  }

  private readonly badges = new Map<CockpitPaneName, vscode.ViewBadge | undefined>();
  private syncPendingBadge(): void {
    if (this.view) { this.view.badge = this.badges.get('changes'); }
  }

  /** Wire a page: its messages to the router, then its HTML (after the listener: "ready" is never missed). */
  private mount(host: Host, popped = false): void {
    host.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'resources')] };
    this.hosts.add(host);
    this.subs.push(host.webview.onDidReceiveMessage(m => this.route(m)));
    host.webview.html = cockpitHtml(host.webview, this.extensionUri, this.tab, popped);
    this.syncVisibility();
  }

  /** A page's message: the Cockpit's own, or (tagged with a pane) to that pane's panel. */
  private route(m: unknown): void {
    if (!m || typeof m !== 'object') { return; }
    const msg = m as { type?: unknown; pane?: unknown; tab?: unknown };
    if (msg.type === 'cockpit.tab' && isCockpitTab(msg.tab)) { this.selectTab(msg.tab); return; }
    // (any pane may jump to another tab: the Dashboard's "Changes →", "Plan →", ...)
    if (msg.type === 'openTab') { this.selectTab(String(msg.tab)); return; }
    if (msg.type === 'cockpit.ready') { log(`cockpit: page ready (tab ${this.tab})`); this.broadcast({ type: 'cockpit.tab', tab: this.tab }); return; }
    // (a page script threw: the error's own text, file name and line only, from webview.js)
    if (msg.type === 'pageError') {
      const e = msg as { message?: unknown; source?: unknown; line?: unknown };
      log(`cockpit: page error in ${String(e.source).slice(0, 80)}:${Number(e.line) || 0}: ${String(e.message).slice(0, 200)}`);
      return;
    }
    if (msg.type === 'cockpit.popOut') { this.popOut(); return; }
    if (msg.type === 'cockpit.theater') { void vscode.commands.executeCommand('relay.openRunTheater'); return; }
    if (typeof msg.pane !== 'string') { return; }
    const pane = this.panes.get(msg.pane as CockpitPaneName);
    if (!pane) { return; }
    const rest: Record<string, unknown> = { ...msg };
    delete rest.pane;
    // A tab-aware pane's page asking for its state before its tab is shown: not yet (showing the
    // tab sends it). Its panel may start work on "ready" (Quota reads usage), as it did when its
    // view was opened.
    if (rest.type === 'ready' && !pane.live && !pane.view.visible) { return; }
    pane.view.messages.fire(rest);
  }

  /** Recompute each pane's visibility from the pages on screen and the shown tab. */
  private syncVisibility(): void {
    const anyShown = [...this.hosts].some(h => { try { return h.visible(); } catch { return false; } });
    for (const [name, p] of this.panes) {
      p.view.setVisible(anyShown && (p.live || TAB_PANE[this.tab] === name));
    }
  }

  dispose(): void {
    this.popped?.dispose();
    this.panes.forEach(p => p.view.dispose());
    this.subs.forEach(s => s.dispose());
    this.tabChanged.dispose();
  }
}

/** Each tab's name, codicon and tooltip (the keys `work` and `packs` predate the names Dashboard and Knowledge). */
export const TAB_LABEL: Readonly<Record<CockpitTab, { label: string; icon: string; title: string }>> = {
  work: { label: 'Dashboard', icon: 'pulse', title: 'Dashboard: what needs you, what is running, the milestone in progress, the team' },
  changes: { label: 'Changes', icon: 'diff', title: 'Pending agent changes, grouped by chat: Keep or Undo' },
  inbox: { label: 'Inbox', icon: 'inbox', title: 'What agents proposed, waiting for your yes' },
  plan: { label: 'Plan', icon: 'milestone', title: 'The roadmap: milestones, slices, their status and receipts' },
  packs: { label: 'Knowledge', icon: 'book', title: 'Knowledge Packs: health, pins, modules no pack covers' },
  tasks: { label: 'Tasks', icon: 'tasklist', title: 'The background task queue' },
  history: { label: 'History', icon: 'history', title: 'Relay chats and CLI sessions' },
  quota: { label: 'Quota', icon: 'dashboard', title: 'Runner subscriptions and usage limits' },
};

/**
 * The Cockpit page: tab strip, header buttons, and one section per tab (nonce CSP through
 * `webviewHtml`). The Run Theater button is drawn only in the popped-out panel: in the
 * sidebar the view's own title bar already has Theater and Pop out, and the tabs need the width. Inline styles are allowed for the Plan tab's React Flow diagram (node and
 * viewport transforms); scripts stay nonce-only and every pane escapes what it draws.
 */
export function cockpitHtml(webview: vscode.Webview, extensionUri: vscode.Uri, tab: CockpitTab, popped = false): string {
  const tabs = COCKPIT_TABS.map(t => `<button class="ck-tab${t === tab ? ' active' : ''}" role="tab" data-tab-btn="${t}" aria-selected="${t === tab}" title="${TAB_LABEL[t].title}"><i class="codicon codicon-${TAB_LABEL[t].icon}" aria-hidden="true"></i><span>${TAB_LABEL[t].label}</span><span class="ck-badge" data-badge="${t}" hidden></span></button>`).join('');
  const section = (t: CockpitTab, inner: string) => `<section class="cockpit-pane" data-tab="${t}" role="tabpanel"${t === tab ? '' : ' hidden'}>${inner}</section>`;
  return webviewHtml(webview, extensionUri, {
    title: 'Relay Cockpit',
    styles: [['team', 'team.css'], ['team', 'changes.css'], ['team', 'tasks.css'], ['team', 'sessions.css'], ['team', 'subs.css'], ['knowledge', 'knowledge.css'], ...PLAN_FLOW_STYLES, ['cockpit', 'cockpit.css']],
    // (cockpit.js first: it marks the body as the Cockpit before any pane script asks for its pane)
    scripts: [['cockpit', 'cockpit.js'], ['team', 'team.js'], ['team', 'changes.js'], ['knowledge', 'knowledge.js'], ['team', 'tasks.js'], ['team', 'sessions.js'], ['team', 'subs.js'], [...PLAN_FLOW_SCRIPT]],
    inlineStyles: true,
    body: `<header class="ck-header">
  <nav class="ck-tabs" role="tablist" aria-label="Relay Cockpit">${tabs}</nav>
${popped ? `  <div class="ck-actions">
    <button class="icon-btn" data-ck-theater title="Open the Run Theater: live and past runs as lanes" aria-label="Open the Run Theater"><i class="codicon codicon-screen-full" aria-hidden="true"></i></button>
  </div>
` : ''}</header>
<div class="ck-body" data-cockpit-body>
${section('work', '<main id="team-root" aria-live="polite"></main>')}
${section('changes', '<main id="changes-root" aria-live="polite"></main>')}
${section('inbox', '<main id="inbox-root" aria-live="polite"></main>')}
${section('plan', '<main id="plan-root" aria-live="polite"></main>')}
${section('packs', '<main id="knowledge-root" aria-live="polite"></main>')}
${section('tasks', `${TASKS_FORM_HTML}<main id="tasks-root" aria-live="polite"></main>`)}
${section('history', '<main id="sessions-root" aria-live="polite"></main>')}
${section('quota', '<main id="subs-root" aria-live="polite"></main>')}
</div>`,
  }).replace('<body>', '<body data-cockpit>');
}
