import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import { readFileSync } from 'node:fs';
import * as nodePath from 'node:path';

import type { Workflow } from './WorkflowDefinitions';
import { parseWorkflow } from './WorkflowDefinitions';
import { getWorkflows } from './Workflows';
import { getAgentDefinitions } from '../config/AgentConfig';
import { webviewHtml } from '../ui/WebviewHtml';
import { logError } from '../utils/Logger';
import { relayDir } from '../utils/RelayHome';

type Scope = 'shared' | 'project';
type GateKind = 'none' | 'you' | 'verdict' | 'check' | 'confirm' | 'paid';

/** A stage as the form holds it. */
export interface StageForm { name: string; agent: string; gate: GateKind; check: string; onFail: string; maxRounds: string; instructions: string }
export interface WorkflowForm { name: string; command: string; description: string; stages: StageForm[] }

export interface Target { file?: string; scope: Scope }

const sharedDir = () => nodePath.join(relayDir(), 'workflows');
const project = () => vscode.workspace.workspaceFolders?.[0];
const projectDir = () => { const ws = project(); return ws ? nodePath.join(ws.uri.fsPath, '.relay', 'workflows') : undefined; };
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function formOf(wf: Workflow): WorkflowForm {
  return {
    name: wf.name, command: wf.command, description: wf.description ?? '',
    stages: wf.stages.map(s => ({
      name: s.name, agent: s.agent, gate: s.gate.kind, check: s.gate.kind === 'check' ? s.gate.command : '',
      onFail: s.onFail ?? '', maxRounds: s.maxRounds === 3 ? '' : String(s.maxRounds), instructions: s.instructions,
    })),
  };
}

/** A workflow file's text from the form (fields left at their defaults are left out). */
export function workflowText(f: WorkflowForm): string {
  const head = ['---', `name: ${f.name.trim()}`, ...(f.description.trim() ? [`description: ${f.description.trim()}`] : []), `command: ${slug(f.command || f.name)}`, '---'];
  const stages = f.stages.map(s => [
    `## ${s.name.trim()}`,
    `agent: ${s.agent}`,
    ...(s.gate !== 'none' ? [`gate: ${s.gate === 'check' ? `check ${s.check.trim()}` : s.gate}`] : []),
    ...(s.onFail ? [`on-fail: ${s.onFail}`] : []),
    ...(s.maxRounds.trim() ? [`max-rounds: ${s.maxRounds.trim()}`] : []),
    s.instructions.trim(),
  ].join('\n'));
  return `${head.join('\n')}\n${stages.join('\n\n')}\n`;
}

/**
 * The workflow editor: a form in an editor tab for a new workflow (this project's, or
 * shared by every project) or an existing one. A shared workflow edited from a project
 * warns that it changes every project, and offers a copy for this project only (which
 * replaces it there).
 */
/** A workflow file the form cannot show (its parse error). */
class UnreadableWorkflow extends Error {}

export class WorkflowEditor {
  private readonly panels = new Map<string, vscode.WebviewPanel>();

  constructor(private readonly extensionUri: vscode.Uri) {}

  openNew(): void { this.open({ scope: project() ? 'project' : 'shared' }); }

  openWorkflow(command: string): void {
    const wf = getWorkflows().get(command);
    if (!wf) { void vscode.window.showWarningMessage(`Relay: no workflow /${command}.`); return; }
    // A project's changes to a shared workflow (extends:) hold only what differs: the form would
    // save them as a whole workflow of their own, so they open as text
    let text = '';
    try { text = readFileSync(wf.file, 'utf8'); } catch { /* a project copy not saved yet */ }
    if (/^---\r?\n[\s\S]*?^extends\s*:/m.test(text)) {
      void vscode.window.showTextDocument(vscode.Uri.file(wf.file));
      void vscode.window.showInformationMessage(`Relay: ${nodePath.basename(wf.file)} changes the shared /${wf.command} for this project (extends:), so it opens as text.`);
      return;
    }
    this.open({ file: wf.file, scope: wf.scope });
  }

  private open(target: Target): void {
    const key = target.file ?? `new-${Date.now()}`;
    const existing = this.panels.get(key);
    if (existing) { existing.reveal(); return; }
    const panel = vscode.window.createWebviewPanel('relay.workflowEditor', 'New Workflow', vscode.ViewColumn.Active, {
      enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'resources')],
    });
    panel.iconPath = new vscode.ThemeIcon('run-all');
    let current = target;
    let panelKey = key;
    this.panels.set(panelKey, panel);
    const rekey = () => { this.panels.delete(panelKey); panelKey = current.file ?? panelKey; this.panels.set(panelKey, panel); };
    const post = async (extra: Record<string, unknown> = {}) => {
      const state = await this.state(current).catch(async e => {
        if (!(e instanceof UnreadableWorkflow) || !current.file) { throw e; }
        // Opened as text instead, with what is wrong
        panel.dispose();
        await vscode.window.showTextDocument(vscode.Uri.file(current.file));
        void vscode.window.showWarningMessage(`Relay: the workflow editor cannot read this file: ${e.message}`);
        return undefined;
      });
      if (!state) { return; }
      panel.title = state.form.name ? `Workflow: ${state.form.name}` : 'New Workflow';
      await panel.webview.postMessage({ type: 'state', state, ...extra });
    };
    panel.webview.onDidReceiveMessage(async (m: { type: string; form?: WorkflowForm; scope?: Scope; message?: string }) => {
      try {
        if (m.type === 'ready') { await post(); }
        if (m.type === 'pageError') { logError(`workflow editor page: ${m.message}`, undefined); }
        if (m.type === 'save' && m.form) {
          const saved = await this.save(current, m.form, m.scope ?? current.scope);
          if (typeof saved === 'string') { await panel.webview.postMessage({ type: 'error', message: saved }); return; }
          current = saved;
          rekey();
          await post({ saved: true });
        }
        if (m.type === 'projectCopy' && current.file && current.scope === 'shared' && projectDir()) {
          // A copy for this project: same file name in its .relay/workflows, saved on Save
          current = { file: nodePath.join(projectDir()!, nodePath.basename(current.file)), scope: 'project' };
          rekey();
          await post({ copyOf: true });
        }
        if (m.type === 'openFile' && current.file) { await vscode.window.showTextDocument(vscode.Uri.file(current.file)); }
        if (m.type === 'run' && m.form) {
          await vscode.commands.executeCommand('relay.runWorkflow', slug(m.form.command || m.form.name));
        }
        if (m.type === 'delete' && current.file) {
          const shadows = current.scope === 'project' && await fs.access(nodePath.join(sharedDir(), nodePath.basename(current.file))).then(() => true, () => false);
          const what = shadows ? `Remove ${project()?.name}'s copy? The shared workflow applies here again.` : `Delete this workflow${current.scope === 'shared' ? ' from every project' : ''}?`;
          if (await vscode.window.showWarningMessage(what, { modal: true }, 'Delete') !== 'Delete') { return; }
          await fs.unlink(current.file);
          panel.dispose();
        }
      } catch (e: any) {
        logError('workflow editor', e);
        await panel.webview.postMessage({ type: 'error', message: String(e?.message ?? e) });
      }
    });
    panel.onDidDispose(() => this.panels.delete(panelKey));
    panel.webview.html = webviewHtml(panel.webview, this.extensionUri, {
      title: 'Workflow', styles: [['agents', 'editor.css'], ['workflow-editor', 'editor.css']], scripts: [['workflow-editor', 'editor.js']], body: '<main id="app"></main>',
    });
  }

  private async state(t: Target) {
    let form: WorkflowForm = { name: '', command: '', description: '', stages: [{ name: 'Plan', agent: '', gate: 'you', check: '', onFail: '', maxRounds: '', instructions: '' }] };
    let unsaved = !t.file;
    let sharedOf: string | undefined;
    if (t.file) {
      const text = await fs.readFile(t.file, 'utf8').catch(() => undefined);
      // A project copy not saved yet: the shared one's content
      const source = text ?? await fs.readFile(nodePath.join(sharedDir(), nodePath.basename(t.file)), 'utf8').catch(() => undefined);
      if (text === undefined) { unsaved = true; }
      const wf = source ? parseWorkflow(source, t.file, t.scope) : undefined;
      if (wf && typeof wf !== 'string') { form = formOf(wf); }
      // (a file the form cannot read is not shown as an empty form, which Save would write over)
      if (typeof wf === 'string') { throw new UnreadableWorkflow(wf); }
      if (t.scope === 'project') {
        sharedOf = await fs.access(nodePath.join(sharedDir(), nodePath.basename(t.file))).then(() => nodePath.basename(t.file!), () => undefined);
      }
    }
    return {
      file: t.file?.replace(os.homedir(), '~'), unsaved, scope: t.scope, form, sharedOf,
      agents: [...getAgentDefinitions().values()].map(d => ({ name: d.name, description: d.description })),
      project: project()?.name,
    };
  }

  /** Write the workflow file; the saved target, or what is wrong. (Public for the tests.) */
  async save(t: Target, form: WorkflowForm, scope: Scope): Promise<Target | string> {
    const name = form.name.trim();
    if (!name) { return 'Give the workflow a name.'; }
    const command = slug(form.command || name);
    if (!form.stages.length) { return 'Add at least one stage.'; }
    const names = new Set<string>();
    for (const s of form.stages) {
      if (!s.name.trim()) { return 'Every stage needs a name.'; }
      if (names.has(s.name.trim().toLowerCase())) { return `Two stages are called ${s.name}.`; }
      names.add(s.name.trim().toLowerCase());
      if (!s.agent) { return `Pick the agent for ${s.name}.`; }
      if (s.gate === 'check' && !s.check.trim()) { return `${s.name}: give the command the check runs.`; }
    }
    const dir = t.file ? nodePath.dirname(t.file) : scope === 'shared' ? sharedDir() : projectDir();
    if (!dir) { return 'Open a project folder to add a workflow to it.'; }
    const file = t.file ?? nodePath.join(dir, `${command}.md`);
    if (!t.file && await fs.access(file).then(() => true, () => false)) { return `${file} already exists.`; }
    const text = workflowText(form);
    const check = parseWorkflow(text, file, scope);
    if (typeof check === 'string') { return check.replace(`${file}: `, ''); }
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(file, text);
    return { file, scope: t.file ? t.scope : scope };
  }
}
