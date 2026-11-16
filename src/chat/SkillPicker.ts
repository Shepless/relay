import * as vscode from 'vscode';
import * as os from 'node:os';

import type { SessionManager } from '../core/SessionManager';
import type { PickedSkill, SkillSelection } from './SkillSelection';
import { loadSkills } from './SkillLibrary';
import { configuredSkillPaths } from './SkillCommands';

/** Multi-select for the agent's next prompt: markdown skills (any agent) and the agent's own commands. */
export async function chooseSkills(agentName: string, sessionManager: SessionManager, skills: SkillSelection): Promise<void> {
  const fileSkills = await loadSkills(configuredSkillPaths());
  const commands = sessionManager.getAgentSession(agentName)?.availableCommands ?? [];
  const current = skills.get(agentName);
  const isPicked = (s: PickedSkill) => current.some(c => c.name === s.name && c.path === s.path);

  type SkillItem = vscode.QuickPickItem & { skill?: PickedSkill };
  const item = (skill: PickedSkill, description?: string, detail?: string): SkillItem =>
    ({ label: skill.name, description, detail, picked: isPicked(skill), skill });
  const items: SkillItem[] = [];
  if (fileSkills.length) {
    items.push({ label: 'Skills · every agent', kind: vscode.QuickPickItemKind.Separator });
    items.push(...fileSkills.map(s => item({ name: s.name, path: s.path }, s.description, s.path.replace(os.homedir(), '~'))));
  }
  if (commands.length) {
    items.push({ label: `${agentName} commands`, kind: vscode.QuickPickItemKind.Separator });
    items.push(...commands.map(c => item({ name: c.name }, c.description)));
  }
  if (!items.length) {
    const action = await vscode.window.showInformationMessage(
      `Relay: no skills yet. Create one, or add markdown files you already have.`, 'New Skill…', 'Add Skill Files…',
    );
    if (action) { await vscode.commands.executeCommand(action === 'New Skill…' ? 'relay.skills.new' : 'relay.skills.addPath'); }
    return;
  }
  const picks = await vscode.window.showQuickPick(items, {
    canPickMany: true, matchOnDescription: true, title: `Skills for the next prompt to ${agentName}`, placeHolder: 'Pick one or more skills',
  });
  if (picks) { skills.set(agentName, picks.flatMap(p => p.skill ? [p.skill] : [])); }
}
