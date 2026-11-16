import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';

import { loadWorkflows, matchWorkflow, Workflow, workflowDirs } from './WorkflowDefinitions';
import { getAgentDefinitions } from '../config/AgentConfig';
import { log } from '../utils/Logger';

const reported = new Set<string>();
let shownCommands = '';

/** The open workspace's workflows (shared ones, then the project's), by command. */
export function getWorkflows(): Map<string, Workflow> {
  const { workflows, errors } = loadWorkflows(workflowDirs((vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath)));
  // The declared slash commands (/feature, /bugfix, ...) show only for workflows that exist
  const names = `,${[...workflows.keys()].join(',')},`;
  if (names !== shownCommands) { shownCommands = names; void vscode.commands.executeCommand('setContext', 'relay.workflows', names); }
  for (const e of errors.filter(e => !reported.has(e))) {
    reported.add(e);
    log(`workflows: ${e}`);
    void vscode.window.showWarningMessage(`Relay workflow: ${e}`);
  }
  return workflows;
}

/** A prompt that starts a workflow (`/feature add dark mode`), if it is one. */
export function workflowOf(prompt: string): ReturnType<typeof matchWorkflow> {
  return /^\s*\//.test(prompt) ? matchWorkflow(prompt, getWorkflows()) : undefined;
}

/**
 * The built-in workflows (Feature, Bug fix, Research, Paid run), written to
 * ~/.relay/workflows the first time: from then on they are the user's to edit or delete.
 */
export function installBuiltinWorkflows(extensionUri: vscode.Uri, home = os.homedir()): void {
  const dir = nodePath.join(home, '.relay', 'workflows');
  if (fs.existsSync(dir)) { return; }
  const src = vscode.Uri.joinPath(extensionUri, 'resources', 'workflows').fsPath;
  try {
    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(src).filter(n => n.endsWith('.md'))) { fs.copyFileSync(nodePath.join(src, f), nodePath.join(dir, f)); }
    log(`workflows: built-in workflows written to ${dir}`);
  } catch (e) {
    log(`workflows: could not write the built-in workflows: ${e}`);
  }
}

/** `Relay: Run Workflow…`: pick one, say what it is for, and it starts in a chat with the default agent. */
export async function pickAndRunWorkflow(command?: string): Promise<void> {
  const workflows = [...getWorkflows().values()];
  if (!workflows.length) { void vscode.window.showInformationMessage('Relay: no workflows yet (~/.relay/workflows or .relay/workflows).'); return; }
  const given = typeof command === 'string' ? workflows.find(w => w.command === command) : undefined;
  const picked = given ? { w: given } : await vscode.window.showQuickPick(workflows.map(w => ({
    label: w.name, description: `/${w.command}`, detail: `${w.stages.map(s => s.name).join(' → ')}${w.description ? ` · ${w.description}` : ''}`, w,
  })), { title: 'Run a workflow', placeHolder: 'Which workflow?' });
  if (!picked) { return; }
  const request = await vscode.window.showInputBox({ title: `${picked.w.name}`, prompt: 'What is it for? (the request every stage works on)' });
  if (!request?.trim()) { return; }
  const defs = [...getAgentDefinitions().values()];
  const lead = defs.find(d => d.isDefault) ?? defs[0];
  await vscode.commands.executeCommand('relay.openChat', lead?.name);
  await new Promise(r => setTimeout(r, 1200));
  await vscode.commands.executeCommand('workbench.action.chat.submit', { inputValue: `/${picked.w.command} ${request.trim()}` });
}

/** `Relay: Edit Workflow…`: pick one (or New Workflow…) to open in the workflow editor. */
export async function pickWorkflowToEdit(editor: { openWorkflow(command: string): void; openNew(): void }): Promise<void> {
  const items = [...getWorkflows().values()].map(w => ({
    label: w.name, description: `/${w.command} · ${w.scope === 'shared' ? 'every project' : 'this project'}`, detail: w.stages.map(s => `${s.name} (${s.agent})`).join(' → '), command: w.command,
  }));
  const picked = await vscode.window.showQuickPick([...items, { label: '$(add) New Workflow…', description: '', detail: undefined, command: '' }], { title: 'Workflows', placeHolder: 'Open a workflow in the editor' });
  if (!picked) { return; }
  if (picked.command) { editor.openWorkflow(picked.command); } else { editor.openNew(); }
}
