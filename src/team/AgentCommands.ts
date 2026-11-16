import * as vscode from 'vscode';

import { getAgentDefinitions } from '../config/AgentConfig';
import type { AgentEditor } from './AgentEditor';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { rulesFiles, rulesTemplate } from './HouseRules';
import { adoptionPrompt, findAgentConfig } from './ProjectAdoption';

/** `relay.newAgent` and `relay.editAgent`: the agent editor, for a new agent or an existing one. */
export function registerAgentCommands(context: vscode.ExtensionContext, editor: AgentEditor): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('relay.newAgent', () => editor.openNew()),
    vscode.commands.registerCommand('relay.editAgent', (name?: unknown) => editAgent(editor, name)),
    vscode.commands.registerCommand('relay.newExpert', newExpert),
    vscode.commands.registerCommand('relay.editRules', editRules),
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

/** What the default agent (Lead) is asked when the user wants a new expert made for them. */
export const NEW_EXPERT_PROMPT = [
  'I want a new expert agent for this project.',
  'First ask me what it should know and do (ask_user, a few multiple-choice questions).',
  'Then research the subject: this project\'s own files first, then the web, starting from primary sources (official docs, papers, the official repository, release notes).',
  'Propose its starter knowledge with propose_knowledge (focused topic files, every source listed, anything uncertain marked), then the agent itself with propose_agent.',
  'Do not write any files yourself: I approve each proposal.',
].join(' ');

/** A chat with the default agent (Lead), asked to make a new expert with the user. */
async function newExpert(): Promise<void> {
  const defs = [...getAgentDefinitions().values()];
  const lead = defs.find(d => d.isDefault) ?? defs.find(d => d.handoffs.length) ?? defs[0];
  if (!lead) { void vscode.window.showInformationMessage('Relay: create an agent first (New Agent…), then it can make experts with you.'); return; }
  await vscode.commands.executeCommand('relay.openChat', lead.name);
  await new Promise(r => setTimeout(r, 1200)); // (the chat tab and its input appear first)
  await vscode.commands.executeCommand('workbench.action.chat.submit', { inputValue: NEW_EXPERT_PROMPT });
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
  await vscode.commands.executeCommand('relay.openChat', lead.name);
  await new Promise(r => setTimeout(r, 1200));
  await vscode.commands.executeCommand('workbench.action.chat.submit', { inputValue: adoptionPrompt(ws.name, files, shared, ws.uri.fsPath) });
}
