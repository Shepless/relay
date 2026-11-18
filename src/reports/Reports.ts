import * as vscode from 'vscode';
import { actionRow } from '../chat/ActionRow';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';

import { webviewHtml } from '../ui/WebviewHtml';
import { log, logError } from '../utils/Logger';

/** A report: a Markdown document with a short front matter, in the project's .relay/reports. */
export interface ReportInfo { file: string; title: string; date: string; kind?: string; agent?: string }

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'report';
const reportsDir = () => { const ws = vscode.workspace.workspaceFolders?.[0]; return ws ? nodePath.join(ws.uri.fsPath, '.relay', 'reports') : undefined; };

function frontMatter(text: string): Record<string, string> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const meta: Record<string, string> = {};
  for (const line of (m?.[1] ?? '').split(/\r?\n/)) {
    const kv = /^([a-z][a-z0-9_-]*)\s*:\s*(.*)$/i.exec(line); // (hyphenated keys: `base-sha`, `check-passed`, ...)
    if (kv) { meta[kv[1].toLowerCase()] = kv[2].trim().replace(/^"(.*)"$/, '$1'); }
  }
  return meta;
}

/**
 * Reports agents write (`write_report`): saved as Markdown in the project's .relay/reports,
 * opened in the report viewer (diagrams drawn, exportable to HTML), offered as an Open report
 * button after the turn that wrote them, and listed by Relay: Open Report.
 */
export class Reports implements vscode.Disposable {
  private readonly byTurn = new WeakMap<object, string[]>();
  private readonly panels = new Map<string, vscode.WebviewPanel>();

  constructor(private readonly extensionUri: vscode.Uri) {}

  /** Save a report; what to tell the agent. */
  write(args: { title?: string; markdown?: string; kind?: string }, agent: string, from: string, stream?: vscode.ChatResponseStream): { ok: boolean; report: string } {
    const title = String(args.title ?? '').trim();
    const body = String(args.markdown ?? '').trim();
    if (!title || !body) { return { ok: false, report: 'A report needs a title and its Markdown.' }; }
    const dir = reportsDir();
    if (!dir) { return { ok: false, report: 'No project folder is open to keep the report in.' }; }
    const date = new Date().toISOString().slice(0, 10);
    fs.mkdirSync(dir, { recursive: true });
    let file = nodePath.join(dir, `${date}-${slug(title)}.md`);
    for (let n = 2; fs.existsSync(file); n++) { file = nodePath.join(dir, `${date}-${slug(title)}-${n}.md`); }
    const head = ['---', `title: ${JSON.stringify(title)}`, `date: ${date}`, ...(args.kind ? [`kind: ${args.kind}`] : []), `agent: ${agent}`, `from: ${JSON.stringify(from)}`, '---', ''];
    fs.writeFileSync(file, `${head.join('\n')}${body.startsWith('#') ? '' : `# ${title}\n\n`}${body}\n`);
    log(`reports: ${agent} wrote ${file}`);
    if (stream) { this.byTurn.set(stream, [...this.byTurn.get(stream) ?? [], file]); }
    return { ok: true, report: `Saved the report as ${vscode.workspace.asRelativePath(file)}; the user opens it from the chat. Mention it in your reply in one line, without repeating it.` };
  }

  /** After the turn that wrote them: an Open report button per report. */
  showButtons(stream: vscode.ChatResponseStream): void {
    for (const file of this.byTurn.get(stream) ?? []) {
      let text: string;
      try { text = fs.readFileSync(file, 'utf8'); } catch { continue; } // (deleted or moved during the turn)
      const title = frontMatter(text).title ?? nodePath.basename(file);
      stream.markdown(`\n\n**Report:** ${title}\n\n`);
      actionRow(stream, [{ title: 'Open report', command: 'relay.openReport', arguments: [file] }]);
    }
    this.byTurn.delete(stream);
  }

  list(): ReportInfo[] {
    const dir = reportsDir();
    if (!dir || !fs.existsSync(dir)) { return []; }
    return fs.readdirSync(dir).filter(f => f.endsWith('.md')).map(f => {
      const file = nodePath.join(dir, f);
      const meta = frontMatter(fs.readFileSync(file, 'utf8'));
      return { file, title: meta.title ?? f, date: meta.date ?? '', kind: meta.kind, agent: meta.agent };
    }).sort((a, b) => b.file.localeCompare(a.file));
  }

  /** Open a report in the viewer (or pick one from the project's reports). */
  async open(file?: string): Promise<void> {
    if (!file) {
      const picked = await vscode.window.showQuickPick(this.list().map(r => ({ label: r.title, description: [r.date, r.kind, r.agent].filter(Boolean).join(' · '), file: r.file })),
        { title: 'Reports', placeHolder: 'Open a report' });
      if (!picked) { return; }
      file = picked.file;
    }
    const existing = this.panels.get(file);
    if (existing) { existing.reveal(); return; }
    const panel = vscode.window.createWebviewPanel('relay.report', 'Report', vscode.ViewColumn.Active, {
      enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'resources')],
    });
    panel.iconPath = new vscode.ThemeIcon('book');
    this.panels.set(file, panel);
    panel.onDidDispose(() => this.panels.delete(file!));
    const render = async () => {
      const text = fs.readFileSync(file!, 'utf8');
      const meta = frontMatter(text);
      panel.title = `Report: ${meta.title ?? nodePath.basename(file!)}`;
      // VS Code's own Markdown renderer (the same as its preview)
      const html = await vscode.commands.executeCommand<string>('markdown.api.render', text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, ''));
      await panel.webview.postMessage({ type: 'report', html, meta, file: vscode.workspace.asRelativePath(file!) });
    };
    panel.webview.onDidReceiveMessage(async (m: { type: string; html?: string }) => {
      try {
        if (m.type === 'ready') { await render(); }
        if (m.type === 'pageError') { log(`report viewer: ${(m as { message?: string }).message}`); }
        if (m.type === 'openFile') { await vscode.window.showTextDocument(vscode.Uri.file(file!)); }
        if (m.type === 'export' && m.html) {
          const out = file!.replace(/\.md$/, '.html');
          const title = frontMatter(fs.readFileSync(file!, 'utf8')).title ?? 'Report';
          fs.writeFileSync(out, standalone(title, m.html));
          void vscode.window.showInformationMessage(`Relay: report exported to ${vscode.workspace.asRelativePath(out)}`, 'Open').then(c => { if (c) { void vscode.env.openExternal(vscode.Uri.file(out)); } });
        }
      } catch (e) { logError('report viewer', e); }
    });
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(nodePath.dirname(file)), nodePath.basename(file)));
    watcher.onDidChange(() => void render());
    panel.onDidDispose(() => watcher.dispose());
    panel.webview.html = webviewHtml(panel.webview, this.extensionUri, {
      title: 'Report', styles: [['reports', 'viewer.css']], scripts: [['vendor', 'mermaid.min.js'], ['reports', 'viewer.js']],
      body: '<header id="bar"></header><article id="report" class="report"></article>', inlineStyles: true, img: 'https: data:',
    });
  }

  dispose(): void {
    for (const p of this.panels.values()) { p.dispose(); }
  }
}

/**
 * A report as one HTML file to share: the rendered page (diagrams already drawn), with simple
 * styles. No script runs in it (the report's HTML comes from an agent): the page's policy
 * allows only its styles, images and fonts.
 */
const EXPORT_CSP = "default-src 'none'; img-src data: https:; style-src 'unsafe-inline'; font-src data:";
function standalone(title: string, html: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${EXPORT_CSP}"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title.replace(/</g, '&lt;')}</title>
<style>body{max-width:820px;margin:40px auto;padding:0 20px;font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#1f2328;background:#fff}
h1,h2,h3{line-height:1.25}h1{font-size:2em}h2{border-bottom:1px solid #d1d9e0;padding-bottom:.3em}code{background:#f1f3f5;padding:.1em .3em;border-radius:4px}
pre{background:#f6f8fa;padding:12px;border-radius:6px;overflow:auto}pre code{background:none;padding:0}table{border-collapse:collapse}td,th{border:1px solid #d1d9e0;padding:6px 10px}
blockquote{margin:0;padding:0 1em;color:#59636e;border-left:.25em solid #d1d9e0}.mermaid{text-align:center;margin:16px 0}img,svg{max-width:100%}
@media (prefers-color-scheme:dark){body{color:#e6edf3;background:#0d1117}code,pre{background:#161b22}td,th{border-color:#30363d}h2{border-color:#30363d}}</style></head>
<body>${html}</body></html>`;
}
