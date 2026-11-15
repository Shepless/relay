import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as nodePath from 'node:path';

import { getAgentConfigs, getAgentDefinitions } from '../config/AgentConfig';

/** `relay.newAgent` (agent file from a template) and `relay.editAgent` (open one). */
export function registerAgentCommands(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('relay.newAgent', newAgent),
    vscode.commands.registerCommand('relay.editAgent', editAgent),
  );
}

async function newAgent(): Promise<void> {
  const existing = getAgentDefinitions();
  const name = (await vscode.window.showInputBox({
    title: 'New Agent',
    prompt: 'Name shown in the agent picker',
    placeHolder: 'Tester',
    validateInput: v => !v.trim() ? 'Give the agent a name'
      : /[\\/:*?"<>|]/.test(v) ? 'No / \\ : * ? " < > | in the name'
      : existing.has(v.trim()) ? `There is already an agent called ${v.trim()}` : undefined,
  }))?.trim();
  if (!name) { return; }

  const ws = vscode.workspace.workspaceFolders?.[0];
  const where = await vscode.window.showQuickPick([
    { label: 'Every project', description: '~/.relay/agents', dir: nodePath.join(os.homedir(), '.relay', 'agents') },
    ...(ws ? [{ label: 'This project', description: `${ws.name}/.relay/agents`, dir: nodePath.join(ws.uri.fsPath, '.relay', 'agents') }] : []),
  ], { title: `New Agent: ${name}`, placeHolder: 'Where should the agent live?' });
  if (!where) { return; }

  // The providers an agent can run on: relay.agents entries, not other agent files
  const providers = Object.entries(getAgentConfigs()).filter(([, c]) => !c.definition).map(([n]) => n);
  const provider = await vscode.window.showQuickPick(providers, { title: `New Agent: ${name}`, placeHolder: 'Which agent does it run on?' });
  if (!provider) { return; }

  const others = [...existing.keys()];
  const file = nodePath.join(where.dir, `${name}.agent.md`);
  const text = [
    '---',
    `name: ${name}`,
    'description: What this agent is for, in one line',
    'icon: hubot                 # a codicon: code, eye, compass, beaker, book, ...',
    `agent: ${provider}`,
    'model:                      # optional: a model this agent offers',
    'effort:                     # optional: low, medium, high',
    'fallbacks: []               # optional: models to try on usage limits',
    `handoffs: []                # optional: agents it may hand work to${others.length ? ` (${others.join(', ')})` : ''}`,
    '---',
    `You are ${name}. Describe the job, how to do it well, and what to report back.`,
    '',
  ].join('\n');
  await fs.mkdir(where.dir, { recursive: true });
  try {
    await fs.writeFile(file, text, { flag: 'wx' });
  } catch {
    void vscode.window.showErrorMessage(`Relay: ${file} already exists.`);
    return;
  }
  await vscode.window.showTextDocument(vscode.Uri.file(file));
}

async function editAgent(name?: unknown): Promise<void> {
  const defs = [...getAgentDefinitions().values()];
  const named = typeof name === 'string' ? defs.find(d => d.name === name) : undefined;
  if (named) { await vscode.window.showTextDocument(vscode.Uri.file(named.file)); return; }
  if (!defs.length) {
    void vscode.window.showInformationMessage('Relay: no agents yet. Create one with New Agent….');
    return;
  }
  const picked = await vscode.window.showQuickPick(
    defs.map(d => ({ label: d.name, description: d.description, detail: vscode.workspace.asRelativePath(d.file), file: d.file })),
    { title: 'Edit Agent', placeHolder: 'Open an agent file' },
  );
  if (picked) { await vscode.window.showTextDocument(vscode.Uri.file(picked.file)); }
}
