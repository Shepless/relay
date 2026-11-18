import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as nodePath from 'node:path';

import type { ModelDirectory } from './ModelDirectory';
import { AgentDefinition, agentFileText, parseList, readRaw, unquote } from './AgentDefinitions';
import { getAgentConfigs, getAgentDefinitions, invalidateAgentConfigs } from '../config/AgentConfig';
import { codiconNames } from '../ui/Codicons';
import { createArea, FULL_LOAD_TOKENS, setEveryone } from './Knowledge';
import { MANY_FOLDERS, projectAreas } from './AgentKnowledge';
import { webviewHtml } from '../ui/WebviewHtml';
import { log, logError } from '../utils/Logger';
import { relayDir } from '../utils/RelayHome';
import { builtinAgentStatus } from '../config/Builtins';

type Scope = 'shared' | 'project';
type Flag = '' | 'true' | 'false';

/** The form's fields: an agent file's own values ('' = not set: the default, or the base's). */
export interface AgentForm {
  name: string;
  description: string;
  icon: string;
  agent: string;
  model: string;
  effort: string;
  mode: string;
  fallbacks: string[];
  handoffs: string[];
  knowledge: string[];
  maxRounds: string;
  readOnly: Flag;
  isDefault: Flag;
  nativeSubagents: Flag;
  instructions: string;
}

/** What the editor edits: a file (none yet for a new agent), where it lives, and its base. */
export interface Target {
  file?: string;
  scope: Scope;
  /** `extends:` a shared agent for this project. */
  base?: string;
  /** A new agent's form filled in (a proposed agent), and what to do once it is saved. */
  prefill?: AgentForm;
  onSaved?: () => void;
}

const EMPTY: AgentForm = {
  name: '', description: '', icon: '', agent: '', model: '', effort: '', mode: '', fallbacks: [], handoffs: [], knowledge: [],
  maxRounds: '', readOnly: '', isDefault: '', nativeSubagents: '', instructions: '',
};

const sharedDir = () => nodePath.join(relayDir(), 'agents');
const project = () => vscode.workspace.workspaceFolders?.[0];
const projectDir = () => { const ws = project(); return ws ? nodePath.join(ws.uri.fsPath, '.relay', 'agents') : undefined; };
const flag = (v: string | undefined): Flag => (!v ? '' : /^(true|yes|on)$/i.test(unquote(v)) ? 'true' : 'false');

/** A resolved definition as form values (an extension's base, shown as what empty fields keep). */
function formOf(def: AgentDefinition): AgentForm {
  return {
    name: def.name, description: def.description ?? '', icon: def.icon ?? '', agent: def.agent, model: def.model ?? '',
    effort: def.effort ?? '', mode: def.mode ?? '', fallbacks: def.fallbacks, handoffs: def.handoffs, knowledge: def.knowledge, maxRounds: String(def.maxRounds),
    readOnly: def.readOnly ? 'true' : 'false', isDefault: def.isDefault ? 'true' : 'false',
    nativeSubagents: def.nativeSubagents ? 'true' : 'false', instructions: def.instructions,
  };
}

/**
 * The agent editor: a form in an editor tab for a new agent (this project's expert, or
 * one shared by every project) or an existing one. Editing a shared agent from a project
 * warns that it changes every project, and offers to change it for this project only
 * (an `extends:` file). Saves the agent file; Relay's watchers pick the change up.
 */
export class AgentEditor {
  private readonly panels = new Map<string, vscode.WebviewPanel>();
  /** Each open panel's redraw from its file, by the same key as `panels`. */
  private readonly reloads = new Map<string, (extra?: Record<string, unknown>) => Promise<void>>();

  constructor(private readonly extensionUri: vscode.Uri, private readonly directory: ModelDirectory) {}

  /** A new agent: this project's expert when a folder is open, else a shared one (filled in: a proposed agent). */
  openNew(prefill?: AgentForm, scope?: Scope, onSaved?: () => void, base?: string): void {
    // A project's change to an agent (extends:) is that agent's file in the project's .relay/agents
    const dir = projectDir();
    const file = base && dir ? nodePath.join(dir, `${prefill?.name || base}.agent.md`) : undefined;
    this.open({ scope: scope ?? (project() ? 'project' : 'shared'), prefill, onSaved, base, file });
  }

  /** Edit an agent by name (its last file: a project's `extends:` file wins over the shared one). */
  openAgent(name: string): void {
    const def = getAgentDefinitions().get(name);
    if (!def) { void vscode.window.showWarningMessage(`Relay: no agent called ${name}.`); return; }
    this.open({ file: def.file, scope: def.file.startsWith(sharedDir()) ? 'shared' : 'project', base: def.extends });
  }

  private open(target: Target): void {
    const key = target.file ?? `new-${Date.now()}`;
    const existing = this.panels.get(key);
    if (existing) { existing.reveal(); return; }
    const panel = vscode.window.createWebviewPanel('relay.agentEditor', 'New Agent', vscode.ViewColumn.Active, {
      enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'resources')],
    });
    panel.iconPath = new vscode.ThemeIcon('hubot');
    let current = target;
    let panelKey = key;
    const post = async (extra: Record<string, unknown> = {}) => {
      panel.title = current.file ? `Agent: ${nodePath.basename(current.file).replace(/\.agent\.md$/i, '')}` : 'New Agent';
      const started = Date.now();
      const state = await this.state(current);
      const delivered = await panel.webview.postMessage({ type: 'state', state, ...extra });
      log(`agent editor: state ${delivered ? 'sent' : 'not delivered'} in ${Date.now() - started} ms`);
    };
    this.panels.set(panelKey, panel);
    this.reloads.set(panelKey, post);
    const rekey = (t: Target) => {
      this.panels.delete(panelKey);
      this.reloads.delete(panelKey);
      panelKey = t.file ?? panelKey;
      this.panels.set(panelKey, panel);
      this.reloads.set(panelKey, post);
    };
    panel.webview.onDidReceiveMessage(async (m: { type: string; form?: AgentForm; scope?: Scope; message?: string }) => {
      try {
        if (m.type === 'ready') { await post(); }
        if (m.type === 'pageError') { logError(`agent editor page: ${(m as { message?: string }).message}`, undefined); }
        if (m.type === 'save' && m.form) {
          const saved = await this.save(current, m.form, m.scope ?? current.scope);
          if (typeof saved === 'string') { await panel.webview.postMessage({ type: 'error', message: saved }); return; }
          current.onSaved?.();
          current = saved;
          rekey(current);
          await post({ saved: true });
        }
        if (m.type === 'projectOnly' && current.file) {
          const name = nodePath.basename(current.file).replace(/\.agent\.md$/i, '');
          const dir = projectDir();
          if (!dir) { return; }
          current = { file: nodePath.join(dir, `${name}.agent.md`), scope: 'project', base: name };
          rekey(current);
          await post();
        }
        if (m.type === 'editShared' && current.base) {
          // The base's own file (a shared agent's, or the project agent this one is built on)
          const def = getAgentDefinitions().get(current.base);
          const own = current.file?.endsWith(`${nodePath.sep}${current.base}.agent.md`);
          const file = own ? def?.files?.at(-2) ?? nodePath.join(sharedDir(), `${current.base}.agent.md`) : def?.file;
          if (!file) { return; }
          current = { file, scope: file.startsWith(sharedDir()) ? 'shared' : 'project', base: own ? undefined : def?.extends };
          rekey(current);
          await post();
        }
        if (m.type === 'chat' && current.file) {
          const name = (await this.state(current)).form.name || current.base;
          if (name) { await vscode.commands.executeCommand('relay.openChat', name); }
        }
        if (m.type === 'newArea') {
          const title = await vscode.window.showInputBox({ title: 'New knowledge area', prompt: 'What it covers, e.g. "LTX 2.5" or "Trading risk rules"', placeHolder: 'LTX 2.5' });
          if (!title?.trim()) { return; }
          const description = await vscode.window.showInputBox({ title: `New knowledge area: ${title}`, prompt: 'One line on what it holds (optional)' }) ?? '';
          // A shared agent's areas are shared too; otherwise the project's
          const ws = project();
          const parent = current.scope === 'shared' && !current.base || !ws ? nodePath.join(relayDir(), 'knowledge') : nodePath.join(ws.uri.fsPath, '.relay', 'knowledge');
          const area = createArea(parent, title.trim(), description.trim(), parent.startsWith(relayDir()) ? 'shared' : 'project', ws?.uri.fsPath);
          await post({ areaCreated: area.name });
        }
        if (m.type === 'setEveryone' && m.message) {
          const area = projectAreas().find(a => a.name === m.message);
          if (area) { setEveryone(area.dir, !area.everyone); await post({ keepForm: true }); }
        }
        if (m.type === 'openArea' && m.message) {
          const area = projectAreas().find(a => a.name === m.message);
          if (area) { await vscode.window.showTextDocument(vscode.Uri.file(nodePath.join(area.dir, 'README.md'))); }
        }
        if (m.type === 'resetDefault' && current.file) {
          // (the command's own path: its confirmation, the shared folder only, its message; a
          // confirmed reset redraws this panel through reloadFile, a cancelled one changes
          // nothing. No longer resettable, e.g. reset from the Command Palette: the button goes,
          // edits in progress are kept)
          const name = nodePath.basename(current.file).replace(/\.agent\.md$/i, '');
          if (this.resettable(current)) { await vscode.commands.executeCommand('relay.resetAgent', name); } else { await post({ keepForm: true }); }
        }
        if (m.type === 'openFile' && current.file) { await vscode.window.showTextDocument(vscode.Uri.file(current.file)); }
        if (m.type === 'delete' && current.file) {
          const name = nodePath.basename(current.file).replace(/\.agent\.md$/i, '');
          const what = current.base ? `Remove ${project()?.name}'s changes to ${name}? The shared ${name} is kept.` : `Delete the agent ${name}? Its file is removed${current.scope === 'shared' ? ' from every project' : ''}.`;
          if (await vscode.window.showWarningMessage(what, { modal: true }, 'Delete') !== 'Delete') { return; }
          await fs.unlink(current.file);
          invalidateAgentConfigs();
          panel.dispose();
        }
      } catch (e: any) {
        logError('agent editor', e);
        await panel.webview.postMessage({ type: 'error', message: String(e?.message ?? e) });
      }
    });
    panel.onDidDispose(() => { this.panels.delete(panelKey); this.reloads.delete(panelKey); });
    panel.webview.html = webviewHtml(panel.webview, this.extensionUri, {
      title: 'Agent', styles: [['agents', 'editor.css']], scripts: [['agents', 'editor.js']], body: '<main id="app"></main>',
    });
  }

  /**
   * Redraw an open panel of this agent file from the file as it is now (it was replaced
   * behind the panel, e.g. reset to its default): edits in progress are dropped, so a Save
   * cannot write the old form over it. Returns whether a panel was open.
   */
  async reloadFile(file: string, extra: Record<string, unknown> = {}): Promise<boolean> {
    const wanted = nodePath.resolve(file);
    const key = [...this.reloads.keys()].find(k => nodePath.resolve(k) === wanted);
    if (!key) { return false; }
    await this.reloads.get(key)!(extra);
    return true;
  }

  /** A shared built-in agent's own file that differs from the shipped default (not a project's, not an extension). */
  private resettable(t: Target): boolean {
    if (!t.file || t.scope !== 'shared' || t.base) { return false; }
    const status = builtinAgentStatus(this.extensionUri, nodePath.basename(t.file).replace(/\.agent\.md$/i, ''));
    return status?.state === 'modified' && nodePath.resolve(status.sharedFile) === nodePath.resolve(t.file);
  }

  /** What the page shows: the file's own values, its base's (an extension), and the choices. */
  private async state(t: Target) {
    let form: AgentForm = { ...EMPTY, ...t.prefill };
    let unsaved = !t.file;
    if (t.file) {
      const text = await fs.readFile(t.file, 'utf8').catch(() => undefined);
      const raw = text === undefined ? undefined : readRaw(text, t.file);
      if (raw && typeof raw !== 'string') {
        const s = (k: string) => (raw.meta[k] ? unquote(raw.meta[k]) : '');
        form = {
          name: s('name'), description: s('description'), icon: s('icon'), agent: s('agent'), model: s('model'), effort: s('effort'),
          mode: s('mode'), fallbacks: parseList(raw.meta.fallbacks), handoffs: parseList(raw.meta.handoffs), knowledge: parseList(raw.meta.knowledge), maxRounds: s('max-rounds'),
          readOnly: flag(raw.meta['read-only']), isDefault: flag(raw.meta.default), nativeSubagents: flag(raw.meta['native-subagents']),
          instructions: raw.instructions,
        };
      } else {
        unsaved = true; // a project-only change not saved yet
      }
      if (!form.name && !t.base) { form.name = nodePath.basename(t.file).replace(/\.agent\.md$/i, ''); }
    }
    // The agent an extension builds on: for a same-name extension (a project's changes to a
    // shared agent) the base's own file; for a new agent built on another, that agent as resolved
    const defs = getAgentDefinitions();
    let base: AgentForm | undefined;
    let baseFile: string | undefined;
    if (t.base) {
      const sameName = !form.name || form.name === t.base;
      const merged = defs.get(t.base);
      baseFile = sameName ? merged?.files?.at(-2) ?? nodePath.join(sharedDir(), `${t.base}.agent.md`) : merged?.file;
      const text = sameName && baseFile ? await fs.readFile(baseFile, 'utf8').catch(() => undefined) : undefined;
      const raw = text === undefined ? undefined : readRaw(text, baseFile!);
      if (raw && typeof raw !== 'string') {
        const s = (k: string) => (raw.meta[k] ? unquote(raw.meta[k]) : '');
        base = {
          ...EMPTY, name: t.base, description: s('description'), icon: s('icon'), agent: s('agent'), model: s('model'), effort: s('effort'),
          mode: s('mode'), fallbacks: parseList(raw.meta.fallbacks), handoffs: parseList(raw.meta.handoffs), knowledge: parseList(raw.meta.knowledge), maxRounds: s('max-rounds') || '3',
          readOnly: flag(raw.meta['read-only']) || 'false', isDefault: flag(raw.meta.default) || 'false',
          nativeSubagents: flag(raw.meta['native-subagents']) || 'true', instructions: raw.instructions,
        };
      } else if (merged) {
        base = formOf(merged);
      }
    }
    const self = form.name || t.base;
    const runners = Object.entries(getAgentConfigs()).filter(([, c]) => !c.definition).map(([name]) => ({
      name,
      models: this.directory.catalogOf(name).map(e => ({ id: e.id, name: e.name })),
      efforts: this.directory.effortsOf(name),
    }));
    const ws = project();
    return {
      file: t.file ? t.file.replace(os.homedir(), '~') : undefined,
      unsaved, scope: t.scope, base, form, runners,
      resettable: this.resettable(t),
      baseShared: !!baseFile?.startsWith(sharedDir()),
      agents: [...defs.values()].filter(d => d.name !== self).map(d => ({ name: d.name, description: d.description, scope: d.scope })),
      icons: codiconNames(this.extensionUri),
      areas: projectAreas().map(a => ({ name: a.name, title: a.title, description: a.description, scope: a.scope, tokens: a.tokens, files: a.files.length, everyone: !!a.everyone })),
      // (others hand work to it: Lead finds it by its description)
      routed: [...defs.values()].some(d => self !== undefined && d.handoffs.includes(self)),
      manyFolders: MANY_FOLDERS,
      fullLoadTokens: FULL_LOAD_TOKENS,
      project: ws?.name,
    };
  }

  /** Write the agent file; returns the saved target, or what is wrong. (Public for the tests.) */
  async save(t: Target, form: AgentForm, scope: Scope): Promise<Target | string> {
    const name = form.name.trim();
    if (/[\\/:*?"<>|\r\n]/.test(name) || name.startsWith('.')) { return 'No / \\ : * ? " < > | in the name, and no dot at its start.'; }
    if (!t.base) {
      if (!name) { return 'Give the agent a name.'; }
      if (!form.agent) { return 'Pick what it runs on.'; }
    }
    // An agent already saved stays in its own folder (in a multi-root workspace, not always the first one)
    const dir = t.file && scope === t.scope ? nodePath.dirname(t.file) : scope === 'shared' ? sharedDir() : projectDir();
    if (!dir) { return 'Open a project folder to add an agent to it.'; }
    const file = t.base ? t.file! : nodePath.join(dir, `${name}.agent.md`);
    // (only ever an agent file in a .relay/agents folder)
    if (!file.endsWith('.agent.md') || nodePath.basename(nodePath.dirname(file)) !== 'agents' || nodePath.basename(nodePath.dirname(nodePath.dirname(file))) !== '.relay') { return `Not an agent file: ${file}`; }
    // (on macOS and Windows a name that differs only in case is the same file)
    const caseless = process.platform !== 'linux';
    const same = (a?: string, b?: string) => !!a && !!b && (caseless ? a.toLowerCase() === b.toLowerCase() : a === b);
    const other = getAgentDefinitions().get(name);
    if (!t.base && other && !same(other.file, t.file) && nodePath.dirname(other.file) === dir) { return `There is already an agent called ${name} here.`; }
    if (!t.base && !same(file, t.file) && await fs.access(file).then(() => true, () => false)) { return `${file} already exists.`; }

    // Keys this form does not edit keep their values
    let keep: Record<string, string> = {};
    if (t.file) {
      const text = await fs.readFile(t.file, 'utf8').catch(() => undefined);
      const raw = text === undefined ? undefined : readRaw(text, t.file);
      if (raw && typeof raw !== 'string') { keep = Object.fromEntries(Object.entries(raw.meta).map(([k, v]) => [k, unquote(v)])); }
    }
    const text = agentFileText({
      ...keep,
      name: t.base && (!name || name === t.base) ? undefined : name,
      extends: t.base,
      description: form.description, icon: form.icon, agent: form.agent, model: form.model, effort: form.effort, mode: form.mode,
      fallbacks: form.fallbacks, handoffs: form.handoffs, knowledge: form.knowledge, 'max-rounds': form.maxRounds,
      'read-only': form.readOnly, default: form.isDefault, 'native-subagents': form.nativeSubagents,
    }, form.instructions);
    await fs.mkdir(nodePath.dirname(file), { recursive: true });
    // Renamed or moved: the old file goes (first when only the case changed: it is the same file)
    if (t.file && t.file !== file && same(t.file, file)) { await fs.unlink(t.file).catch(() => undefined); }
    await fs.writeFile(file, text);
    if (t.file && !same(t.file, file)) { await fs.unlink(t.file).catch(() => undefined); }
    invalidateAgentConfigs();
    return { file, scope: t.base ? 'project' : scope, base: t.base };
  }
}
