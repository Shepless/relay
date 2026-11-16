import * as vscode from 'vscode';

import { getAgentDefinitions } from '../config/AgentConfig';
import type { AgentEditor } from './AgentEditor';

/** `relay.newAgent` and `relay.editAgent`: the agent editor, for a new agent or an existing one. */
export function registerAgentCommands(context: vscode.ExtensionContext, editor: AgentEditor): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('relay.newAgent', () => editor.openNew()),
    vscode.commands.registerCommand('relay.editAgent', (name?: unknown) => editAgent(editor, name)),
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
