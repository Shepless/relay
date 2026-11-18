import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';

import type { ReviewHandler, ReviewInbox, ReviewItem } from './ReviewInbox';
import type { ModelDirectory } from './ModelDirectory';
import type { AgentForm } from './AgentEditor';
import { appendNote, areaSlug, createArea, refreshContents, setEveryone } from './Knowledge';
import { projectAreas } from './AgentKnowledge';
import { getAgentDefinitions } from '../config/AgentConfig';
import { parseRoute } from './ModelRouting';
import { runnerNames } from './QuotaRouter';
import { inProject, proposeAdoption } from './AdoptProposals';
import { relayDir } from '../utils/RelayHome';
import { parseList, readRaw, unquote } from './AgentDefinitions';

/** What agents can propose (`propose_<kind>`). */
export type ProposalKind = 'note' | 'agent' | 'knowledge' | 'rules' | 'skills' | 'cleanup' | 'report' | 'knowledge-update' | 'verified';
export const PROPOSAL_KINDS: ProposalKind[] = ['note', 'agent', 'knowledge', 'rules', 'skills', 'cleanup', 'report', 'knowledge-update', 'verified'];

/** A note for one of an agent's knowledge areas (`propose_note`). */
export interface NoteProposal { area: string; text: string }

/** A new agent (`propose_agent`): what the agent editor's form holds. */
export interface AgentProposal {
  name: string;
  description: string;
  icon?: string;
  runner: string;
  model?: string;
  effort?: string;
  fallbacks?: string[];
  readOnly?: boolean;
  handoffs?: string[];
  /** Knowledge areas (names or titles; made on Create when missing). */
  knowledge?: string[];
  instructions: string;
  /** `project` (default): this project's expert; `shared`: every project's team. */
  scope?: 'project' | 'shared';
  /** A change to an existing agent for this project only (`extends:`): only the fields that differ are set. */
  extends?: string;
}

/** Starter knowledge for an area (`propose_knowledge`), from research. */
export interface KnowledgeProposal {
  area: string;
  description?: string;
  files: Array<{ name: string; content: string }>;
  sources?: Array<{ title: string; url: string; read?: string }>;
  /** Existing project files or folders copied in as they are (paths from the project root). */
  copy?: Array<{ from: string; name?: string }>;
  /** Given in full to every agent (small essentials, e.g. a project overview). */
  everyone?: boolean;
}

const answer = (ok: boolean, report: string) => ({ ok, report });
/** Text as a quote, cut after ~700 characters (the editor shows all of it). */
const quote = (s: string) => {
  const text = s.trim();
  const cut = text.length > 700 ? `${text.slice(0, 700).replace(/\s+\S*$/, '')}… _(Open in editor shows all of it)_` : text;
  return cut.split('\n').map(l => `> ${l}`).join('\n');
};
const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const tokens = (s: string) => Math.ceil(s.length / 4);
const fileName = (name: string) => {
  const base = nodePath.basename(name.trim()).replace(/[^\w.-]+/g, '-');
  return /\.(md|markdown|txt)$/i.test(base) ? base : `${base || 'notes'}.md`;
};
const project = () => vscode.workspace.workspaceFolders?.[0];
const knowledgeParent = () => {
  const ws = project();
  return ws ? { dir: nodePath.join(ws.uri.fsPath, '.relay', 'knowledge'), scope: 'project' as const, root: ws.uri.fsPath }
    : { dir: nodePath.join(relayDir(), 'knowledge'), scope: 'shared' as const, root: undefined };
};

/** The runners and what each offers, for the tools' descriptions and their checks. */
export function runnerChoices(directory: ModelDirectory): Array<{ name: string; models: string[]; efforts: string[] }> {
  return runnerNames().map(name => ({ name, models: directory.catalogOf(name).map(e => e.id), efforts: directory.effortsOf(name) }));
}

/**
 * What is wrong with a proposed agent (undefined: nothing). Runners, models and effort
 * levels must be ones the user has; the name must be new; hand-offs must be agents (or
 * agents proposed too).
 */
export function checkAgent(p: AgentProposal, directory: ModelDirectory, pendingNames: string[]): string | undefined {
  if (p.extends) { return checkExtension(p, directory); }
  const choices = runnerChoices(directory);
  const list = choices.map(c => `${c.name}${c.models.length ? ` (models: ${c.models.join(', ')}${c.efforts.length ? `; effort: ${c.efforts.join(', ')}` : ''})` : ''}`).join('; ');
  if (!p.name?.trim() || /[\\/:*?"<>|]/.test(p.name)) { return 'Give it a name without / \\ : * ? " < > |.'; }
  if (getAgentDefinitions().has(p.name.trim())) { return `There is already an agent called ${p.name}.`; }
  if (!p.description?.trim()) { return 'Give it a one-line description: agents that hand off read it to decide when to ask it.'; }
  if (p.description.trim().length > 120) { return `The description is ${p.description.trim().length} characters: keep it to one short line (at most 120). Put the detail in its instructions.`; }
  if (!p.instructions?.trim()) { return 'Give it instructions: its job, how to do it well, what to report back.'; }
  const runner = choices.find(c => c.name === p.runner);
  if (!runner) { return `"${p.runner}" is not one of the user's runners. Runners: ${list}.`; }
  const known = (r: typeof runner, m?: string) => !m || !r.models.length || r.models.some(x => x.toLowerCase() === m.toLowerCase());
  if (!known(runner, p.model)) { return `${p.runner} does not offer "${p.model}". Runners: ${list}.`; }
  if (p.effort && runner.efforts.length && !runner.efforts.includes(p.effort)) { return `${p.runner}'s effort levels are ${runner.efforts.join(', ')}.`; }
  for (const f of p.fallbacks ?? []) {
    const route = parseRoute(f, p.runner, choices.map(c => c.name));
    const r = choices.find(c => c.name === route.runner);
    if (!r || !known(r, route.model)) { return `Fallback "${f}" is not a model the user has (write Runner/model for another runner). Runners: ${list}.`; }
  }
  const agents = new Set([...getAgentDefinitions().keys(), ...pendingNames]);
  const unknown = (p.handoffs ?? []).filter(h => !agents.has(h));
  if (unknown.length) { return `Unknown agents to hand off to: ${unknown.join(', ')}. Agents: ${[...agents].join(', ')}.`; }
  return undefined;
}

/** A project-only change to an existing agent: the base exists, the project has no change to it yet, and its models are the user's. */
function checkExtension(p: AgentProposal, directory: ModelDirectory): string | undefined {
  const base = getAgentDefinitions().get(p.extends!);
  if (!base) { return `There is no agent called ${p.extends} to change. Agents: ${[...getAgentDefinitions().keys()].join(', ')}.`; }
  const name = p.name?.trim() || p.extends!;
  if (/[\\/:*?"<>|\r\n]/.test(name) || name.startsWith('.')) { return 'Give it a name without / \\ : * ? " < > | (and no dot at its start).'; }
  const ws = project();
  // (a project's own standalone agent is edited in the agent editor; its `extends:` override may be updated)
  if (name === p.extends && ws && base.file.startsWith(ws.uri.fsPath) && !base.extends) { return `${name} already has changes for this project (${vscode.workspace.asRelativePath(base.file)}): the user edits those in the agent editor.`; }
  if (name !== p.extends && getAgentDefinitions().has(name)) { return `There is already an agent called ${name}.`; }
  if (p.runner || p.model) {
    const runner = runnerChoices(directory).find(c => c.name === (p.runner || base.agent));
    if (!runner) { return `"${p.runner}" is not one of the user's runners.`; }
    if (p.model && runner.models.length && !runner.models.some(m => m.toLowerCase() === p.model!.toLowerCase())) { return `${runner.name} does not offer "${p.model}" (models: ${runner.models.join(', ')}).`; }
  }
  if (!p.instructions?.trim() && !p.handoffs?.length && !p.knowledge?.length && !p.model && !p.effort) { return 'Say what differs in this project (instructions to add, hand-offs, knowledge, model or effort).'; }
  return undefined;
}

/** The project's existing override file for an `extends:` proposal (undefined: none yet). */
export function projectOverrideFile(p: AgentProposal, root = project()?.uri.fsPath): string | undefined {
  if (!p.extends || !root) { return undefined; }
  const file = nodePath.join(root, '.relay', 'agents', `${(p.name ?? p.extends).trim() || p.extends}.agent.md`);
  return fs.existsSync(file) ? file : undefined;
}

/**
 * A proposed agent as the agent editor's form. An update to an existing project override
 * keeps that file's fields the proposal leaves out (its model, knowledge, hand-offs...).
 */
export function formOf(p: AgentProposal, root = project()?.uri.fsPath): AgentForm {
  const form = baseForm(p);
  const file = projectOverrideFile(p, root);
  const raw = file ? readRaw(fs.readFileSync(file, 'utf8'), file) : undefined;
  if (!raw || typeof raw === 'string') { return form; }
  const v = (k: string) => unquote(raw.meta[k] ?? '');
  const flag = (k: string): AgentForm['readOnly'] => { const x = v(k).toLowerCase(); return x === 'true' || x === 'false' ? x : ''; };
  return {
    ...form,
    description: form.description || v('description'), icon: form.icon || v('icon'), agent: form.agent || v('agent'),
    model: p.model ?? v('model'), effort: p.effort ?? v('effort'),
    fallbacks: p.fallbacks ?? parseList(raw.meta.fallbacks), handoffs: p.handoffs ?? parseList(raw.meta.handoffs),
    knowledge: p.knowledge ? form.knowledge : parseList(raw.meta.knowledge),
    maxRounds: v('max-rounds'), readOnly: p.readOnly !== undefined ? form.readOnly : flag('read-only'), nativeSubagents: flag('native-subagents'),
    instructions: form.instructions || raw.instructions,
  };
}

function baseForm(p: AgentProposal): AgentForm {
  return {
    name: (p.name ?? p.extends ?? '').trim(), description: (p.description ?? '').trim(), icon: p.icon ?? '', agent: p.runner ?? '', model: p.model ?? '', effort: p.effort ?? '', mode: '',
    fallbacks: p.fallbacks ?? [], handoffs: p.handoffs ?? [], knowledge: (p.knowledge ?? []).map(areaSlug),
    maxRounds: '', readOnly: p.readOnly ? 'true' : '', isDefault: '', nativeSubagents: '', instructions: (p.instructions ?? '').trim(),
  };
}

/** Areas an agent names that do not exist yet: made (empty) when it is created. */
function ensureAreas(names: string[]): void {
  const have = new Set(projectAreas().map(a => a.name));
  const parent = knowledgeParent();
  for (const n of names.map(areaSlug).filter(n => !have.has(n))) { createArea(parent.dir, n, '', parent.scope, parent.root); }
}

/** The review handlers for notes, agents and knowledge. */
export function registerProposalHandlers(inbox: ReviewInbox, deps: {
  createAgent(form: AgentForm, scope: 'project' | 'shared', base?: string): Promise<string | undefined>;
  openAgentForm(form: AgentForm, scope: 'project' | 'shared', reviewId: string, base?: string): void;
}): void {
  inbox.register('note', {
    labels: ['Keep', 'Edit…'],
    card: i => (i.payload as NoteProposal).text.split('\n').map(l => `> ${l}`).join('\n') + `\n\nFor knowledge area \`${(i.payload as NoteProposal).area}\`.`,
    keep: async i => keepNote(i),
    edit: async i => {
      const p = i.payload as NoteProposal;
      const text = await vscode.window.showInputBox({ title: `Edit ${i.agent}'s note for ${p.area}`, value: p.text, prompt: 'Enter keeps it as edited; Escape leaves it waiting' });
      return !!text?.trim() && !(await keepNote(i, text));
    },
  } satisfies ReviewHandler);

  inbox.register('agent', {
    labels: ['Create', 'Open in editor'],
    card: i => {
      const p = i.payload as AgentProposal;
      if (p.extends) {
        return [
          projectOverrideFile(p)
            ? `Updates **${p.extends}** for ${project()?.name ?? 'this project'} (\`.relay/agents/${nodePath.basename(projectOverrideFile(p)!)}\`): fields it leaves out are kept.`
            : `Changes **${p.extends}** for ${project()?.name ?? 'this project'} only (\`extends: ${p.extends}\`): the shared ${p.extends} is not edited.`, '',
          [p.runner, p.model, p.effort].some(Boolean) ? `- Runs on **${[p.runner, p.model, p.effort].filter(Boolean).join(' · ')}**` : '',
          p.handoffs?.length ? `- Also hands off to: ${p.handoffs.join(', ')}` : '',
          p.knowledge?.length ? `- Also given knowledge: ${p.knowledge.map(a => `\`${areaSlug(a)}\``).join(', ')}` : '',
        ].filter(Boolean).join('\n') + (p.instructions?.trim() ? `\n\n${projectOverrideFile(p) ? 'Its project instructions become' : 'Added after its instructions'}:\n\n${quote(p.instructions)}` : '');
      }
      return [
        `*${p.description}*`, '',
        `- Runs on **${[p.runner, p.model, p.effort].filter(Boolean).join(' · ')}**${p.fallbacks?.length ? `, falling back to ${p.fallbacks.join(', ')}` : ''}`,
        p.knowledge?.length ? `- Knowledge: ${p.knowledge.map(a => `\`${areaSlug(a)}\``).join(', ')}` : '',
        p.handoffs?.length ? `- Hands off to: ${p.handoffs.join(', ')}` : '',
        p.readOnly ? '- Read-only: advises, never edits' : '',
        p.scope === 'shared' ? '- ⚠ **Every project**: it joins the shared team in every workspace' : `- This project only${project() ? ` (${project()!.name})` : ''}: agents that hand off here can ask it`,
      ].filter(l => l !== '').join('\n') + `\n\nInstructions:\n\n${quote(p.instructions)}`;
    },
    keep: async i => {
      const p = i.payload as AgentProposal;
      ensureAreas(p.knowledge ?? []);
      return deps.createAgent(formOf(p), p.extends ? 'project' : p.scope ?? 'project', p.extends);
    },
    edit: async i => {
      const p = i.payload as AgentProposal;
      ensureAreas(p.knowledge ?? []);
      deps.openAgentForm(formOf(p), p.extends ? 'project' : p.scope ?? 'project', i.id, p.extends);
      return false; // kept when the editor saves it
    },
  } satisfies ReviewHandler);

  inbox.register('knowledge', {
    labels: ['Keep', 'Preview'],
    card: i => {
      const p = i.payload as KnowledgeProposal;
      const exists = projectAreas().some(a => a.name === areaSlug(p.area));
      const size = p.files.reduce((n, f) => n + tokens(f.content), 0)
        + (p.copy ?? []).reduce((n, c) => { try { return n + tokens(fs.readFileSync(inProject(c.from)!, 'utf8')); } catch { return n; } }, 0);
      return [
        `Area **${p.area}** (\`${areaSlug(p.area)}\`, ${exists ? 'adds to it' : 'new'}${p.everyone ? ', given to every agent' : ''}) · ${p.files.length + (p.copy?.length ?? 0)} file${p.files.length + (p.copy?.length ?? 0) === 1 ? '' : 's'} · ~${k(size)} tokens · ${p.sources?.length ?? 0} source${p.sources?.length === 1 ? '' : 's'}`,
        '', ...p.files.map(f => `- \`${fileName(f.name)}\`: ${(/^#{1,3}\s+(.+)$/m.exec(f.content)?.[1] ?? f.content.split('\n')[0] ?? '').trim().slice(0, 100)}`),
        ...(p.copy ?? []).map(c => `- \`${c.from}\` copied as \`${fileName(c.name ?? nodePath.basename(c.from))}\``),
        ...(p.sources?.length ? ['', 'Sources:', ...p.sources.slice(0, 8).map(s => `- [${s.title}](${s.url})`), p.sources.length > 8 ? `- and ${p.sources.length - 8} more` : ''] : []),
      ].join('\n');
    },
    keep: async i => keepKnowledge(i.payload as KnowledgeProposal),
    edit: async i => {
      const p = i.payload as KnowledgeProposal;
      const text = [`# ${p.area} (proposed by ${i.agent})`, p.description ?? '', ...p.files.map(f => `\n---\n\n<!-- ${fileName(f.name)} -->\n\n${f.content.trim()}`),
        ...(p.sources?.length ? ['\n---\n\n## Sources', ...p.sources.map(s => `- [${s.title}](${s.url})${s.read ? ` (read ${s.read})` : ''}`)] : [])].join('\n');
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'markdown', content: text }), { preview: true });
      return false; // still waiting: Keep or Drop from the card or the Team panel
    },
  } satisfies ReviewHandler);
}

async function keepNote(i: ReviewItem, text?: string): Promise<string | undefined> {
  const p = i.payload as NoteProposal;
  const area = projectAreas().find(a => a.name === p.area);
  if (!area) { return `the knowledge area "${p.area}" no longer exists.`; }
  appendNote(area, text ?? p.text, `${i.agent}, ${i.from}`);
  void vscode.window.setStatusBarMessage(`Relay: note kept in ${p.area}/notes.md`, 4000);
  return undefined;
}

/** Write proposed knowledge: the area (made if new), its files (never over an existing one), and its sources. */
async function keepKnowledge(p: KnowledgeProposal): Promise<string | undefined> {
  const parent = knowledgeParent();
  const slug = areaSlug(p.area);
  const area = projectAreas().find(a => a.name === slug) ?? createArea(parent.dir, p.area, p.description ?? '', parent.scope, parent.root);
  const skipped: string[] = [];
  for (const f of p.files) {
    const path = nodePath.join(area.dir, fileName(f.name));
    if (['README.md', 'notes.md'].includes(fileName(f.name)) || fs.existsSync(path)) { skipped.push(fileName(f.name)); continue; }
    fs.writeFileSync(path, `${f.content.trim()}\n`);
  }
  for (const c of p.copy ?? []) {
    const src = inProject(c.from);
    if (!src || !fs.existsSync(src)) { skipped.push(c.from); continue; }
    if (fs.statSync(src).isDirectory()) {
      for (const f of fs.readdirSync(src).filter(n => /\.(md|markdown|txt)$/i.test(n))) {
        const to = nodePath.join(area.dir, f);
        if (fs.existsSync(to)) { skipped.push(f); } else { fs.copyFileSync(nodePath.join(src, f), to); }
      }
      continue;
    }
    const to = nodePath.join(area.dir, fileName(c.name ?? nodePath.basename(c.from)));
    if (fs.existsSync(to)) { skipped.push(nodePath.basename(to)); } else { fs.copyFileSync(src, to); }
  }
  if (p.sources?.length) {
    const sources = nodePath.join(area.dir, 'sources.md');
    if (!fs.existsSync(sources)) { fs.writeFileSync(sources, '# Sources\n\nWhere this area\'s knowledge came from, with the date each was read.\n'); }
    const today = new Date().toISOString().slice(0, 10);
    fs.appendFileSync(sources, `\n${p.sources.map(s => `- [${s.title}](${s.url}) (read ${s.read ?? today})`).join('\n')}\n`);
  }
  if (p.everyone) { setEveryone(area.dir, true); }
  refreshContents(area.dir, area.scope, area.root);
  void vscode.window.setStatusBarMessage(`Relay: knowledge kept in ${area.name}${skipped.length ? ` (kept the existing ${skipped.join(', ')})` : ''}`, 5000);
  return undefined;
}

/**
 * The areas an agent may add notes to: its own first (the default for a specialist), then the
 * `everyone: true` areas every agent is given (so a general agent such as Lead can note there too).
 */
export function noteAreas(ownAreas: string[], everyoneAreas: string[]): string[] {
  const seen = new Set<string>();
  return [...ownAreas, ...everyoneAreas].filter(a => { const k = a.toLowerCase(); if (seen.has(k)) { return false; } seen.add(k); return true; });
}

/** `propose_*` from an agent: check it, then add it to the inbox (its card shows when the turn ends). */
export function propose(inbox: ReviewInbox, directory: ModelDirectory, kind: ProposalKind, agent: string,
  ownAreas: string[], args: Record<string, unknown>, from: string, stream?: vscode.ChatResponseStream): { ok: boolean; report: string } {
  if (kind === 'rules' || kind === 'skills' || kind === 'cleanup') { return proposeAdoption(inbox, kind, agent, args, from, stream); }
  if (kind === 'report' || kind === 'knowledge-update' || kind === 'verified') { return answer(false, 'Handled elsewhere.'); }
  if (kind === 'note') {
    const text = String(args.note ?? '').trim();
    if (!text) { return answer(false, 'The note is empty.'); }
    if (!ownAreas.length) { return answer(false, `${agent} has no knowledge areas, so there is nowhere to keep notes. Tell the user what you would note instead.`); }
    const area = args.area ? ownAreas.find(a => a.toLowerCase() === String(args.area).toLowerCase()) : ownAreas[0];
    if (!area) { return answer(false, `"${args.area}" is not one of your knowledge areas (${ownAreas.join(', ')}).`); }
    inbox.add({ kind, agent, title: `${agent} wants to remember`, summary: text, from, payload: { area, text } satisfies NoteProposal }, stream);
    return answer(true, `Proposed for ${area}. The user decides whether to keep it; carry on with your work.`);
  }
  if (kind === 'agent') {
    const p = args as unknown as AgentProposal;
    const pendingNames = inbox.list().filter(i => i.kind === 'agent').map(i => (i.payload as AgentProposal).name);
    const wrong = checkAgent(p, directory, pendingNames);
    if (wrong) { return answer(false, `Not proposed: ${wrong}`); }
    const title = p.extends ? `${p.extends}: changes for this project` : `New ${p.scope === 'shared' ? 'shared agent' : 'project agent'}: ${p.name}`;
    inbox.add({ kind, agent, title, summary: p.extends ? (p.instructions ?? '').trim().split('\n')[0] ?? '' : p.description, from, payload: p }, stream);
    return answer(true, `Proposed ${p.extends ? `changes to ${p.extends} for this project` : p.name}. The user creates it from the card (or edits it first); do not write its file yourself.`);
  }
  const p = args as unknown as KnowledgeProposal;
  if (!p.area?.trim()) { return answer(false, 'Name the knowledge area.'); }
  const files = (Array.isArray(p.files) ? p.files : []).filter(f => f?.name && f?.content?.trim());
  const copy = (Array.isArray(p.copy) ? p.copy : []).filter(c => c?.from);
  const missing = copy.filter(c => { const abs = inProject(c.from); return !abs || !fs.existsSync(abs); });
  if (missing.length) { return answer(false, `Not found in the project: ${missing.map(m => m.from).join(', ')}.`); }
  if (!files.length && !copy.length) { return answer(false, 'Give at least one file with content, or files to copy.'); }
  const payload: KnowledgeProposal = { area: p.area.trim(), description: p.description, files, copy, everyone: !!p.everyone, sources: Array.isArray(p.sources) ? p.sources.filter(s => s?.url) : [] };
  const count = files.length + copy.length;
  inbox.add({ kind, agent, title: `Knowledge for ${payload.area}`, summary: `${count} file(s), ${payload.sources?.length ?? 0} source(s)`, from, payload }, stream);
  return answer(true, `Proposed ${count} file(s) for the area "${payload.area}" (folder ${areaSlug(payload.area)}). The user keeps or drops them; do not write them yourself.`);
}
