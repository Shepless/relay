import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';

import { logError } from '../utils/Logger';
import { webviewHtml } from '../ui/WebviewHtml';
import { boardPathInRelay, boardSummary, roadmapBoardModel, type BoardModel, type BoardSummary } from './BoardModel';
import { workspaceRoadmap, type RoadmapChats } from './RoadmapCommands';

export const ROADMAP_BOARD_VIEW_TYPE = 'relay.roadmapBoard';

const wsRoot = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

/** The board's model for the open project (undefined without a folder). Never throws. */
function boardModel(chats: () => RoadmapChats | undefined, focusFile?: string): BoardModel | undefined {
  try {
    const found = workspaceRoadmap(chats());
    return found ? roadmapBoardModel(found.roadmap, focusFile) : undefined;
  } catch (e) {
    logError('roadmap board: roadmap not read', e);
    return undefined;
  }
}

/** What a board page asks for, done here (paths only inside `.relay/`; the commands check their own arguments). */
async function onBoardMessage(m: { type?: string; spec?: string; id?: string; path?: string; run?: string; roadmap?: string; specFile?: string }): Promise<void> {
  const root = wsRoot();
  const run = (command: string, ...args: unknown[]) => vscode.commands.executeCommand(command, ...args);
  switch (m.type) {
    case 'runSlice': if (typeof m.spec === 'string') { await run('relay.roadmap.runSlice', m.spec); } break;
    case 'planMilestone': if (typeof m.id === 'string') { await run('relay.roadmap.planMilestone', m.id); } break;
    case 'tickSlice': if (typeof m.roadmap === 'string' && typeof m.specFile === 'string') { await run('relay.roadmap.tickSlice', m.roadmap, m.specFile); } break;
    case 'openTheater': await run('relay.openRunTheater', typeof m.run === 'string' ? m.run : undefined); break;
    case 'openBoard': await run('relay.openRoadmap'); break;
    case 'openSpec':
    case 'editMarkdown': {
      const abs = root && boardPathInRelay(root, m.path);
      // (Edit Markdown opens the text editor even on a roadmap the board is the editor of)
      if (abs) { await run('vscode.openWith', vscode.Uri.file(abs), 'default'); }
      break;
    }
    case 'openReceipt': {
      const abs = root && boardPathInRelay(root, m.path);
      if (abs) { await run('relay.openReport', abs); }
      break;
    }
  }
}

/**
 * The Plan flow diagram's page assets: React Flow's own stylesheet (copied from
 * `@xyflow/react/dist/style.css`: no style tags injected at run time) before Relay's, and the
 * bundle webpack builds from `webview/plan`. Shared by the board editor and the Cockpit.
 */
export const PLAN_FLOW_STYLES: readonly string[][] = [['roadmap', 'xyflow.css'], ['roadmap', 'board.css']];
export const PLAN_FLOW_SCRIPT: readonly string[] = ['roadmap', 'flow.bundle.js'];

/**
 * The board page (nonce CSP through `webviewHtml`). Inline styles are allowed: React Flow
 * positions nodes and the viewport with `style="transform: …"`. Scripts stay nonce-only.
 */
function boardHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  return webviewHtml(webview, extensionUri, {
    title: 'Roadmap',
    styles: [...PLAN_FLOW_STYLES],
    scripts: [[...PLAN_FLOW_SCRIPT]],
    body: '<main id="root" aria-live="polite"></main>',
    inlineStyles: true,
  });
}

/**
 * Redraws when the roadmap may have changed: Markdown under `.relay/` (roadmaps, specs,
 * receipts in `.relay/reports`), debounced. One watcher, shared by the board and the Plan tab.
 */
class RoadmapWatch implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  private watcher: vscode.FileSystemWatcher | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly subs: vscode.Disposable[] = [];

  constructor() {
    this.watch();
    this.subs.push(vscode.workspace.onDidChangeWorkspaceFolders(() => { this.watch(); this.fire(); }));
  }

  /** Something else changed what the board shows (a chat bound to a spec started or ended). */
  fire(): void {
    if (this.timer) { return; }
    this.timer = setTimeout(() => { this.timer = undefined; this.emitter.fire(); }, 300);
  }

  private watch(): void {
    this.watcher?.dispose();
    const root = wsRoot();
    if (!root) { this.watcher = undefined; return; }
    const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(root), '.relay/**/*.md'));
    w.onDidCreate(() => this.fire()); w.onDidChange(() => this.fire()); w.onDidDelete(() => this.fire());
    this.watcher = w;
  }

  dispose(): void {
    if (this.timer) { clearTimeout(this.timer); }
    this.watcher?.dispose();
    this.emitter.dispose();
    this.subs.forEach(s => s.dispose());
  }
}

/**
 * The Roadmap Board as an editor of `.relay/roadmap.md` and milestone roadmaps (`priority:
 * option`: the text editor stays the default; Relay: Open Roadmap opens this). It reads the
 * whole workspace roadmap from disk, so it shows what is saved; a milestone roadmap opens
 * zoomed in on its milestone.
 */
export class RoadmapBoardProvider implements vscode.CustomTextEditorProvider {
  constructor(private readonly extensionUri: vscode.Uri, private readonly chats: () => RoadmapChats | undefined, private readonly watch: RoadmapWatch) {}

  resolveCustomTextEditor(document: vscode.TextDocument, panel: vscode.WebviewPanel): void {
    panel.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'resources')] };
    const post = () => {
      if (!panel.visible) { return; }
      void panel.webview.postMessage({ type: 'state', board: boardModel(this.chats, document.uri.fsPath) ?? null, standalone: true }).then(undefined, () => undefined);
    };
    const subs = [
      panel.webview.onDidReceiveMessage(m => {
        if (m?.type === 'ready') { post(); return; }
        void onBoardMessage(m).catch(e => logError('roadmap board: action failed', e));
      }),
      this.watch.onDidChange(post),
      vscode.workspace.onDidSaveTextDocument(d => { if (d.uri.fsPath.includes(`${nodePath.sep}.relay${nodePath.sep}`)) { this.watch.fire(); } }),
      panel.onDidChangeViewState(() => { if (panel.visible) { post(); } }),
    ];
    panel.onDidDispose(() => subs.forEach(s => s.dispose()));
    // Loaded after the listener is in place: the page's first message ("ready") is never missed
    panel.webview.html = boardHtml(panel.webview, this.extensionUri);
  }
}

/** The Cockpit's Plan tab: the same board, drawn by the flow bundle in the Cockpit's page. */
export class RoadmapPane implements vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private readonly subs: vscode.Disposable[] = [];

  constructor(private readonly chats: () => RoadmapChats | undefined, private readonly watch: RoadmapWatch) {
    this.subs.push(watch.onDidChange(() => this.post()));
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.subs.push(
      view.webview.onDidReceiveMessage(m => {
        if (m?.type === 'ready') { this.post(true); return; }
        void onBoardMessage(m).catch(e => logError('plan tab: action failed', e));
      }),
      view.onDidChangeVisibility(() => { if (view.visible) { this.post(); } }),
    );
  }

  /** Not while the tab is hidden (sent on showing), unless the page asked. */
  private post(force = false): void {
    if (!this.view || (!force && !this.view.visible)) { return; }
    void this.view.webview.postMessage({ type: 'state', board: boardModel(this.chats) ?? null, standalone: false });
  }

  dispose(): void {
    this.subs.forEach(s => s.dispose());
  }
}

/**
 * The Roadmap Board editor, `relay.openRoadmap` (opens `.relay/roadmap.md`, or the given
 * roadmap, in the board), and the Plan tab's pane for the Cockpit.
 */
export function registerRoadmapBoard(context: vscode.ExtensionContext, chats: () => RoadmapChats | undefined): {
  pane: RoadmapPane; refresh(): void;
  /** The Dashboard's roadmap summary (reads the roadmap from disk: call it when drawing). */
  summary(): BoardSummary;
  /** The roadmap may have changed (debounced). */
  onDidChange: vscode.Event<void>;
} {
  const watch = new RoadmapWatch();
  const pane = new RoadmapPane(chats, watch);
  context.subscriptions.push(watch, pane,
    vscode.window.registerCustomEditorProvider(ROADMAP_BOARD_VIEW_TYPE, new RoadmapBoardProvider(context.extensionUri, chats, watch), {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('relay.openRoadmap', async (file?: unknown) => {
      const root = wsRoot();
      if (!root) { void vscode.window.showWarningMessage('Relay: open a project folder first.'); return; }
      const target = (typeof file === 'string' && boardPathInRelay(root, file)) || nodePath.join(root, '.relay', 'roadmap.md');
      if (!fs.existsSync(target)) {
        const plan = 'Plan a milestone…';
        const pick = await vscode.window.showInformationMessage('Relay: this project has no .relay/roadmap.md yet.', plan);
        if (pick === plan) { await vscode.commands.executeCommand('relay.roadmap.planMilestone'); }
        return;
      }
      await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(target), ROADMAP_BOARD_VIEW_TYPE);
    }),
  );
  return { pane, refresh: () => watch.fire(), summary: () => boardSummary(boardModel(chats)), onDidChange: watch.onDidChange };
}
