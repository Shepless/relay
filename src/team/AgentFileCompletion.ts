import * as vscode from 'vscode';

import type { SessionManager } from '../core/SessionManager';
import type { ModelDirectory } from './ModelDirectory';
import { getAgentConfigs, getAgentDefinitions } from '../config/AgentConfig';
import { codiconNames } from '../ui/Codicons';
import { projectAreas } from './AgentKnowledge';

/** The front matter keys of an agent file, with what each does (shown in the completion list). */
const KEYS: Array<{ key: string; doc: string; snippet?: string }> = [
  { key: 'name', doc: 'The agent\'s name, as shown in the agent picker and the Team panel.' },
  { key: 'description', doc: 'One line on what it does (picker and Team panel; other agents see it when they hand off).' },
  { key: 'icon', doc: 'A codicon for the picker and Team panel, e.g. `code`, `eye`, `compass`.' },
  { key: 'agent', doc: 'The runner it runs on: an entry of `relay.agents` (Claude Code, Antigravity, ...).' },
  { key: 'model', doc: 'A model its runner offers (the picker\'s list for that runner).' },
  { key: 'effort', doc: 'Reasoning effort, from the levels its runner offers.' },
  { key: 'mode', doc: 'Its runner\'s own mode (default: the runner\'s auto mode when it has one).' },
  { key: 'fallbacks', doc: 'Models tried in order when the model\'s usage limit is used up or a turn hits a limit.', snippet: 'fallbacks: [$1]' },
  { key: 'handoffs', doc: 'Agents it may hand work to (the `handoff` and `handoff_parallel` tools).', snippet: 'handoffs: [$1]' },
  { key: 'max-rounds', doc: 'Hand-offs to the same agent within one turn (default 3).' },
  { key: 'read-only', doc: '`true`: Relay refuses its edits and permission requests, whatever the runner.' },
  { key: 'knowledge', doc: 'Knowledge areas it is given: folders in `.relay/knowledge/` (the project\'s, else `~/.relay/knowledge/`). Small areas are included in full, large ones as a contents page it reads from.', snippet: 'knowledge: [$1]' },
  { key: 'extends', doc: 'Builds on another agent: the fields set here replace its, hand-offs are added and this text comes after its instructions. In a project\'s `.relay/agents`, `extends: Lead` changes the shared Lead for that project only.' },
  { key: 'default', doc: '`true`: new chats start with this agent.' },
  { key: 'native-subagents', doc: '`false`: no subagents of its runner\'s own (Claude Code\'s Agent tool); only the team\'s hand-offs.' },
];
const BOOLEAN_KEYS = new Set(['read-only', 'default', 'native-subagents']);
const LIST_KEYS = new Set(['fallbacks', 'handoffs', 'knowledge']);

/**
 * Autocomplete in `*.agent.md` front matter: the keys (with what each does) and their
 * values from what Relay knows: runners, the models and effort levels the file's runner
 * offers, its modes (from its running sessions), other agents, codicons, true / false.
 */
export function registerAgentFileCompletion(extensionUri: vscode.Uri, sessionManager: SessionManager, directory: ModelDirectory): vscode.Disposable {
  const icons = () => codiconNames(extensionUri);

  return vscode.languages.registerCompletionItemProvider({ pattern: '**/*.agent.md' }, {
    provideCompletionItems(doc, pos) {
      const fm = frontMatterRange(doc);
      if (!fm || pos.line <= fm.start || pos.line >= fm.end) { return undefined; }
      const line = doc.lineAt(pos.line).text;
      const before = line.slice(0, pos.character);
      const keyMatch = /^([\w-]+)\s*:\s*(.*)$/.exec(before);
      // A key (no colon yet on this line)
      if (!keyMatch) {
        const used = new Set(fmKeys(doc, fm));
        return KEYS.filter(k => !used.has(k.key)).map((k, i) => {
          const item = new vscode.CompletionItem(k.key, vscode.CompletionItemKind.Property);
          item.insertText = new vscode.SnippetString(k.snippet ?? `${k.key}: $1`);
          item.documentation = new vscode.MarkdownString(k.doc);
          item.sortText = String(i).padStart(2, '0');
          item.command = { command: 'editor.action.triggerSuggest', title: 'Suggest values' };
          return item;
        });
      }
      const key = keyMatch[1];
      // (an extension without `agent:` runs on its base's runner)
      const base = fmValue(doc, fm, 'extends');
      const runner = fmValue(doc, fm, 'agent') ?? (base ? getAgentDefinitions().get(base)?.agent : undefined);
      const values = valuesFor(key, runner, doc, fm);
      if (!values.length) { return undefined; }
      // Inside a [list]: offer the ones not listed yet
      const listed = LIST_KEYS.has(key) ? new Set(keyMatch[2].replace(/[[\]]/g, '').split(',').map(s => s.trim()).filter(Boolean)) : new Set<string>();
      const word = doc.getWordRangeAtPosition(pos, /[\w.@#-]+/);
      return values.filter(v => !listed.has(v.value)).map((v, i) => {
        const item = new vscode.CompletionItem(v.value, v.kind ?? vscode.CompletionItemKind.Value);
        if (v.detail) { item.detail = v.detail; }
        if (word) { item.range = word; }
        item.sortText = String(i).padStart(4, '0');
        if (key === 'icon') { item.documentation = new vscode.MarkdownString(`$(${v.value}) ${v.value}`, true); }
        return item;
      });
    },
  }, ':', ' ', '[', ',', '-');

  function valuesFor(key: string, runner: string | undefined, doc: vscode.TextDocument, fm: { start: number; end: number }): Array<{ value: string; detail?: string; kind?: vscode.CompletionItemKind }> {
    if (BOOLEAN_KEYS.has(key)) { return [{ value: 'true' }, { value: 'false' }]; }
    if (key === 'max-rounds') { return ['1', '2', '3', '4', '5'].map(value => ({ value })); }
    if (key === 'icon') { return icons().map(value => ({ value, kind: vscode.CompletionItemKind.Color })); }
    if (key === 'agent') {
      return Object.entries(getAgentConfigs()).filter(([, c]) => !c.definition).map(([name, c]) => ({ value: name, detail: [c.command, ...(c.args ?? [])].join(' '), kind: vscode.CompletionItemKind.Module }));
    }
    if (key === 'knowledge') {
      return projectAreas().map(a => ({ value: a.name, detail: `${a.title} · ${a.scope === 'shared' ? 'shared' : 'this project'} · ~${a.tokens} tokens`, kind: vscode.CompletionItemKind.Folder }));
    }
    if (key === 'extends') {
      return [...getAgentDefinitions().values()].map(d => ({ value: d.name, detail: d.description, kind: vscode.CompletionItemKind.Class }));
    }
    if (key === 'handoffs') {
      const self = fmValue(doc, fm, 'name');
      return [...getAgentDefinitions().values()].filter(d => d.name !== self).map(d => ({ value: d.name, detail: d.description, kind: vscode.CompletionItemKind.Class }));
    }
    if (!runner) { return []; }
    if (key === 'model' || key === 'fallbacks') {
      return directory.catalogOf(runner).map(e => ({ value: e.id, detail: e.name, kind: vscode.CompletionItemKind.EnumMember }));
    }
    if (key === 'effort') { return directory.effortsOf(runner).map(value => ({ value })); }
    if (key === 'mode') {
      // The modes its runner reported in a running session (any agent on that runner)
      const names = Object.entries(getAgentConfigs()).filter(([n, c]) => n === runner || c.definition?.agent === runner).map(([n]) => n);
      const modes = new Set<string>();
      for (const n of names) {
        for (const id of sessionManager.sessionIdsOf(n)) {
          const opt = sessionManager.getSession(id)?.configOptions?.find(o => o.category === 'mode') as { options?: Array<{ value: string; name?: string } | { options: Array<{ value: string }> }> } | undefined;
          for (const o of opt?.options ?? []) { for (const v of 'options' in o ? o.options : [o]) { modes.add(v.value); } }
        }
      }
      return [...modes].map(value => ({ value }));
    }
    return [];
  }
}

/** Lines of the front matter's opening and closing `---`, if the file has front matter. */
function frontMatterRange(doc: vscode.TextDocument): { start: number; end: number } | undefined {
  if (!/^﻿?---\s*$/.test(doc.lineAt(0).text)) { return undefined; }
  for (let i = 1; i < Math.min(doc.lineCount, 200); i++) {
    if (/^---\s*$/.test(doc.lineAt(i).text)) { return { start: 0, end: i }; }
  }
  return { start: 0, end: doc.lineCount };
}

function fmKeys(doc: vscode.TextDocument, fm: { start: number; end: number }): string[] {
  const keys: string[] = [];
  for (let i = fm.start + 1; i < fm.end; i++) {
    const m = /^([\w-]+)\s*:/.exec(doc.lineAt(i).text);
    if (m) { keys.push(m[1]); }
  }
  return keys;
}

function fmValue(doc: vscode.TextDocument, fm: { start: number; end: number }, key: string): string | undefined {
  for (let i = fm.start + 1; i < fm.end; i++) {
    const m = new RegExp(`^${key}\\s*:\\s*(.+?)\\s*(#.*)?$`).exec(doc.lineAt(i).text);
    if (m) { return m[1].replace(/^["']|["']$/g, ''); }
  }
  return undefined;
}
