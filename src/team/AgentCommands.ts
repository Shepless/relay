import * as vscode from 'vscode';

import { getAgentDefinitions, invalidateAgentConfigs } from '../config/AgentConfig';
import { listBuiltinAgentStatuses, resetBuiltinAgent, type BuiltinAgentStatus } from '../config/Builtins';
import type { AgentEditor } from './AgentEditor';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { rulesFiles, rulesTemplate } from './HouseRules';
import { adoptionPrompt, findAgentConfig } from './ProjectAdoption';
import { openChatAndSend } from '../chat/OpenChatAndSend';
import { logError } from '../utils/Logger';

/**
 * `relay.newAgent` and `relay.editAgent`: the agent editor, for a new agent or an existing one.
 * `relay.resetAgent`: put shipped built-in agents in the shared folder back to their defaults.
 */
export function registerAgentCommands(context: vscode.ExtensionContext, editor: AgentEditor, onReset: () => void = () => undefined): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('relay.newAgent', () => editor.openNew()),
    vscode.commands.registerCommand('relay.editAgent', (name?: unknown) => editAgent(editor, name)),
    vscode.commands.registerCommand('relay.editRules', editRules),
    vscode.commands.registerCommand('relay.resetAgent', (name?: unknown) => resetAgents(context.extensionUri, editor, onReset, name)),
  );
}

async function editAgent(editor: AgentEditor, name?: unknown): Promise<void> {
  if (typeof name === 'string' && getAgentDefinitions().has(name)) { editor.openAgent(name); return; }
  const defs = [...getAgentDefinitions().values()];
  if (!defs.length) {
    void vscode.window.showInformationMessage('Relay: no agents yet. Create one with New Agent….');
    return;
  }
  const picked = await vscode.window.showQuickPick(
    defs.map(d => ({
      label: d.name,
      description: d.scope === 'project' ? 'this project' : d.extends ? 'shared, changed for this project' : 'shared',
      detail: d.description,
    })),
    { title: 'Edit Agent', placeHolder: 'Pick an agent' },
  );
  if (picked) { editor.openAgent(picked.label); }
}

const STATE_LABEL: Record<BuiltinAgentStatus['state'], string> = { default: 'default', modified: 'modified', deleted: 'deleted' };

/**
 * Reset built-in agents in the SHARED folder (never a project's `.relay/agents`): the one
 * named, else those picked (modified and deleted ones preselected). Overwriting a modified
 * file is confirmed first; a deleted one is just restored. Returns the agents reset.
 */
async function resetAgents(extensionUri: vscode.Uri, editor: AgentEditor, onReset: () => void, name?: unknown): Promise<string[]> {
  const all = listBuiltinAgentStatuses(extensionUri);
  let chosen: BuiltinAgentStatus[];
  if (typeof name === 'string') {
    const one = all.find(s => s.name === name);
    if (!one) { void vscode.window.showWarningMessage(`Relay: ${name} is not one of Relay's built-in agents.`); return []; }
    chosen = [one];
  } else {
    if (!all.length) { void vscode.window.showInformationMessage('Relay: no built-in agents found in this install.'); return []; }
    const picked = await vscode.window.showQuickPick(
      all.map(s => ({ label: s.name, description: STATE_LABEL[s.state], picked: s.state !== 'default', status: s })),
      { title: 'Reset Agent to Default', placeHolder: 'Built-in agents to put back as shipped (shared folder only)', canPickMany: true },
    );
    if (!picked?.length) { return []; }
    chosen = picked.map(p => p.status);
  }
  if (chosen.every(s => s.state === 'default')) {
    const names = chosen.map(s => s.name);
    void vscode.window.showInformationMessage(`Relay: ${names.join(', ')} already match${names.length > 1 ? '' : 'es'} the shipped default.`);
    return [];
  }
  const modified = chosen.filter(s => s.state === 'modified').map(s => s.name);
  if (modified.length) {
    const go = await vscode.window.showWarningMessage(
      `Reset ${modified.join(', ')} to the shipped default? Your settings (runner, model, effort, ...) and instructions in the shared file${modified.length > 1 ? 's' : ''} are replaced, in every project.`,
      { modal: true }, 'Reset');
    if (go !== 'Reset') { return []; }
  }
  const done: string[] = [];
  const reset: string[] = [];
  const errors: string[] = [];
  for (const s of chosen) {
    if (s.state === 'default') { continue; }
    const r = resetBuiltinAgent(extensionUri, s.name);
    if (typeof r === 'string') { errors.push(r); } else { done.push(r.name); reset.push(r.sharedFile); }
  }
  if (done.length) {
    invalidateAgentConfigs();
    try { onReset(); } catch (e) { logError('reset agent: old runner processes not retired', e); }
  }
  // (an open editor of a reset file shows it as it is now: no stale form to save over it)
  for (const file of reset) { await editor.reloadFile(file, { reset: true }).catch(e => logError(`agent editor: ${file} not redrawn`, e)); }
  // (a project's own file of the same name still wins over the shared one)
  const overridden = done.filter(n => (vscode.workspace.workspaceFolders ?? [])
    .some(f => fs.existsSync(nodePath.join(f.uri.fsPath, '.relay', 'agents', `${n}.agent.md`))));
  const parts = [
    done.length ? `reset ${done.join(', ')} to the shipped default.` : 'nothing was reset.',
    overridden.length ? `This project's own ${overridden.join(', ')} file${overridden.length > 1 ? 's' : ''} still override${overridden.length > 1 ? '' : 's'} the shared one${overridden.length > 1 ? 's' : ''}.` : '',
    errors.join(' '),
  ].filter(Boolean);
  const text = `Relay: ${parts.join(' ')}`;
  if (errors.length) { void vscode.window.showWarningMessage(text); } else { void vscode.window.showInformationMessage(text); }
  return done;
}

/** Open the house rules (this project's, or the shared ones), made from a template the first time. */
async function editRules(): Promise<void> {
  const files = rulesFiles((vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath));
  const picked = files.length === 1 ? files[0] : (await vscode.window.showQuickPick(
    [...files].reverse().map(f => ({
      label: f.scope === 'shared' ? 'Every project' : `This project: ${f.project}`,
      description: f.scope === 'shared' ? '~/.relay/rules.md · applies in every workspace' : `${f.project}/.relay/rules.md · wins where it differs from the shared rules`,
      file: f,
    })),
    { title: 'House rules', placeHolder: 'Rules every agent follows, on any runner. Which ones?' },
  ))?.file;
  if (!picked) { return; }
  if (!fs.existsSync(picked.path)) {
    fs.mkdirSync(nodePath.dirname(picked.path), { recursive: true });
    fs.writeFileSync(picked.path, rulesTemplate(picked.scope, picked.project));
  }
  const doc = await vscode.window.showTextDocument(vscode.Uri.file(picked.path));
  doc.selection = new vscode.Selection(doc.document.lineCount - 1, 0, doc.document.lineCount - 1, 0);
}

/**
 * Adopt the open project: find the agent setup other AI tools keep (CLAUDE.md, AGENTS.md,
 * .claude/, .codex/, .gemini/, .agents/, ...) and ask the default agent to move it into
 * .relay/ as cards to approve: rules, agents, skills, knowledge, then the clean-up.
 */
export async function adoptProject(): Promise<void> {
  const ws = vscode.workspace.workspaceFolders?.[0];
  if (!ws) { void vscode.window.showInformationMessage('Relay: open a project folder first.'); return; }
  const files = findAgentConfig(ws.uri.fsPath);
  if (!files.length) { void vscode.window.showInformationMessage(`Relay: ${ws.name} has no other AI tools' agent setup to adopt.`); return; }
  const defs = [...getAgentDefinitions().values()];
  const lead = defs.find(d => d.isDefault) ?? defs.find(d => d.handoffs.length) ?? defs[0];
  if (!lead) { void vscode.window.showInformationMessage('Relay: create an agent first (New Agent…): it reads the files and proposes the move.'); return; }
  const go = await vscode.window.showInformationMessage(
    `Adopt ${ws.name}? ${lead.name} reads ${files.length} agent setup file(s) from other AI tools and proposes the move to .relay/ (rules, agents, skills, knowledge, then the clean-up). You approve every change.`,
    { modal: true }, 'Adopt');
  if (go !== 'Adopt') { return; }
  const shared = defs.filter(d => d.scope === 'shared').map(d => d.name);
  await openChatAndSend(lead.name, adoptionPrompt(ws.name, files, shared, ws.uri.fsPath));
}
