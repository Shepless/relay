import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';

import type { TraceEvent, TraceJournal } from '../trace/Trace';
import { buildTheaterModel, listTraceFiles, parseTraceJsonl, resolveTraceFile } from '../trace/TheaterModel';
import { logError } from '../utils/Logger';
import { webviewHtml } from '../ui/WebviewHtml';

/** Live events kept beyond the journal's ring while the theater is open. */
const LIVE_CAP = 5000;
/** Journal files read when looking for a past run by id (newest first). */
const SEARCH_FILES = 20;

type Source = { kind: 'live' } | { kind: 'file'; name: string };

/**
 * The Run Theater: an editor panel drawing runs as lanes (turns, parallel hand-offs, consults,
 * review rounds, workflow stages, permissions, steering). Live, it starts from the journal's
 * `recent()` and follows `onEvent` (redrawn at most every 150 ms; no polling). A past journal
 * file replays the same way, its unfinished work shown as cut off. One panel at a time.
 */
export class RunTheater implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private source: Source = { kind: 'live' };
  private focusRun: string | undefined;
  private events: TraceEvent[] = [];
  private skipped = 0;
  private live: { dispose(): void } | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly subs: vscode.Disposable[] = [];

  constructor(private readonly extensionUri: vscode.Uri, private readonly trace: TraceJournal) {}

  /**
   * Open (or bring forward) the theater. `arg`: a journal file (name or path in the journal
   * folder) to replay, or a run id (ledger run, chat or session) to focus: looked for live
   * first, then in the latest journal files.
   */
  open(arg?: unknown): void {
    const target = typeof arg === 'string' && arg.trim() ? arg.trim() : undefined;
    const file = target ? resolveTraceFile(this.trace.dir, target) : undefined;
    this.focusRun = file ? undefined : target;
    if (file) {
      this.load({ kind: 'file', name: nodePath.basename(file) });
    } else if (target && !this.trace.recent().some(e => e.runId === target || e.chatId === target || e.sessionId === target)) {
      // (a past run: the newest journal file that mentions it)
      const hit = listTraceFiles(this.trace.dir).slice(0, SEARCH_FILES).find(f => { try { return fs.readFileSync(f.path, 'utf8').includes(`"${target}"`); } catch { return false; } });
      this.load(hit ? { kind: 'file', name: hit.name } : { kind: 'live' });
    } else {
      this.load({ kind: 'live' });
    }
    if (this.panel) {
      this.panel.reveal();
      this.post();
      return;
    }
    const panel = vscode.window.createWebviewPanel('relay.runTheater', 'Relay Run Theater', vscode.ViewColumn.Active, {
      enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'resources')],
    });
    panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'resources', 'icon.svg');
    this.panel = panel;
    this.subs.push(
      panel.webview.onDidReceiveMessage(m => { void this.onMessage(m).catch(e => logError('run theater: action failed', e)); }),
      panel.onDidDispose(() => { this.panel = undefined; this.stopLive(); }),
    );
    // Loaded after the listener is in place: the page's first message ("ready") is never missed
    panel.webview.html = webviewHtml(panel.webview, this.extensionUri, {
      title: 'Run Theater',
      styles: [['team', 'team.css'], ['theater', 'theater.css']],
      scripts: [['theater', 'theater.js']],
      body: '<main id="root" aria-live="polite"></main>',
    });
  }

  /** Switch what is drawn: the live journal, or a past file. */
  private load(source: Source): void {
    this.source = source;
    this.stopLive();
    if (source.kind === 'live') {
      this.events = this.trace.recent();
      this.skipped = 0;
      this.live = this.trace.onEvent(ev => {
        this.events.push(ev);
        if (this.events.length > LIVE_CAP * 2) { this.events.splice(0, this.events.length - LIVE_CAP); }
        this.schedule();
      });
      return;
    }
    const file = resolveTraceFile(this.trace.dir, source.name);
    let text = '';
    try { text = file ? fs.readFileSync(file, 'utf8') : ''; } catch (e) { logError('run theater: journal file not read', e); }
    const parsed = parseTraceJsonl(text);
    this.events = parsed.events;
    this.skipped = parsed.skipped;
  }

  private stopLive(): void {
    this.live?.dispose();
    this.live = undefined;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
  }

  /** Events come in bursts: one redraw per 150 ms at most. */
  private schedule(): void {
    if (this.timer) { return; }
    this.timer = setTimeout(() => { this.timer = undefined; this.post(); }, 150);
  }

  private async onMessage(m: { type?: string; name?: string; chatId?: string; note?: string; mode?: string; run?: string }): Promise<void> {
    if (m.type === 'ready') { this.post(); }
    if (m.type === 'source') {
      this.focusRun = undefined;
      this.load(typeof m.name === 'string' && m.name !== 'live' ? { kind: 'file', name: m.name } : { kind: 'live' });
      this.post();
    }
    if (m.type === 'allRuns') { this.focusRun = undefined; this.post(); }
    if (m.type === 'openChat' && typeof m.chatId === 'string') { await vscode.commands.executeCommand('relay.openSession', m.chatId); }
    // Steering: the note goes to the steering commands (which queue it); the theater keeps nothing of it
    if (m.type === 'steer' && typeof m.chatId === 'string' && typeof m.note === 'string' && m.note.trim()) {
      await vscode.commands.executeCommand(m.mode === 'interrupt' ? 'relay.steer.interrupt' : 'relay.steer.nudge', m.chatId, m.note);
    }
  }

  private post(): void {
    if (!this.panel) { return; }
    const live = this.source.kind === 'live';
    const model = buildTheaterModel(this.events, { live, runId: this.focusRun, skipped: this.skipped });
    const files = listTraceFiles(this.trace.dir).slice(0, 50).map(f => ({ name: f.name, size: f.size, mtime: f.mtime, current: f.path === this.trace.currentFile }));
    void this.panel.webview.postMessage({
      type: 'state', model, files, source: this.source.kind === 'file' ? this.source.name : 'live', focus: this.focusRun, now: Date.now(),
    }).then(undefined, () => undefined);
  }

  dispose(): void {
    this.stopLive();
    this.panel?.dispose();
    this.subs.forEach(s => s.dispose());
  }
}
