import type { RelayActions } from '../runtime/orchestration/relayActions';
import type { EditScope, TeamAgent } from '../shared/contracts/team';
import type { AgentWhere } from '../shared/relayChanged';
import { defaultTierOf } from '../team/ModelTiers';
import type { PutCard, Step } from './leadCards';
import { names, refused, said, type LeadShared } from './leadTypes';

/** What Lead may never remove: Relay runs the project with them (Lead leads, Coder builds every slice, Reviewer checks it). */
export const KEPT_AGENTS = ['Lead', 'Coder', 'Reviewer'];

// (where an agent runs is its tier's pool alone: no AI tool, model or fallbacks of its own, the owner, 2026-12-04)
const AGENT_FIELDS: Record<string, string> = { instructions: 'instructions', description: 'description', icon: 'icon', effort: 'effort', access: 'access', tier: 'model tier', handoffs: 'hand-offs', knowledge: 'knowledge', max_rounds: 'tries', default: 'default', native_subagents: 'own helpers' };
const AGENT_KEYS: Record<string, string> = { description: 'description', icon: 'icon', effort: 'effort', access: 'access', tier: 'tier', handoffs: 'handoffs', knowledge: 'knowledge', max_rounds: 'max-rounds', default: 'default', native_subagents: 'native-subagents' };
const legacyWhereProblem = (where: string | undefined): string | null =>
  where && where !== 'app' ? `agents are global across every project; per-project agent scope "${where}" is retired` : null;

/** A model tier's pool is checked entry by entry: each an AI tool this computer has set up, and a model. */
export function fallbacksProblem(entries: string[], runners: string[] | undefined): string | null {
  const wrong = entries.find((entry) => !/^([\w .-]+\/)?[\w.:[\]-]{1,80}$/.test(entry) || (entry.includes('/') && runners && !runners.includes(entry.slice(0, entry.indexOf('/')).trim())));
  return !entries.length || wrong ? `${wrong ? `"${wrong}" is not` : 'that is not'} an AI tool and a model this computer has set up, as "Antigravity/gemini-4-argon"${runners ? ` (set up: ${runners.join(', ')})` : ''}` : null;
}

/** Lead's tools for the Agents page: each acts as the page's button does. */
export function agentActions({ parts, tell, team, agentOf }: LeadShared, card: PutCard): Pick<RelayActions, 'agents' | 'saveAgent' | 'removeAgents' | 'resetAgent'> {
  const builtIn = (agent: TeamAgent) => agent.source === 'builtin' || agent.source === 'builtin_changed';
  const noAgent = (name: string) => refused(`there is no agent called ${name}. The agents: ${names(team()?.agents.map((agent) => agent.name) ?? [])}`);
  const agentLine = (agent: TeamAgent) => `- ${agent.name}${agent.isDefault ? ' (in charge)' : ''}: ${builtIn(agent) ? `built in${agent.source === 'builtin_changed' ? ', changed' : ''}` : 'every project'}. Tier ${agent.tier ?? 'standard'}, effort ${agent.effort ?? 'the tier\'s'}; access ${agent.access === 'read' ? 'read only' : agent.access === 'ask' ? 'asks' : agent.access === 'auto' ? 'auto' : 'Relay\'s own'}${agent.handoffs.length ? `; hands to ${names(agent.handoffs)}` : ''}${agent.knowledge.length ? `; knowledge ${names(agent.knowledge)}` : ''}.${agent.description ? ` ${agent.description}` : ''}${agent.checks.length ? ` Will not work as written: ${agent.checks.join(' ')}` : ''}`;

  return {
    async agents(_who, input) {
      const now = team();
      if (!now) {
        return refused('the Agents page cannot be read here');
      }
      if (!input.name) {
        return said([`The agents (${now.agents.length}):`, ...now.agents.map(agentLine), ...(now.problems.length ? ['', `Problems: ${now.problems.join(' ')}`] : []), '', `AI tools set up: ${names(now.runners)}.`].join('\n'));
      }
      const agent = agentOf(input.name);
      if (!agent) {
        return noAgent(input.name);
      }
      const read = parts?.team?.read(agent.name, 'shared');
      const edit = read && read.problem === null ? read.edit : undefined;
      return said([agentLine(agent), '', 'Its instructions:', '', edit?.instructions || '(none)'].join('\n'));
    },
    async saveAgent(who, input) {
      if (!parts?.team?.get || !parts.team.remove) {
        return refused('agents cannot be changed from a chat here');
      }
      const scopeProblem = legacyWhereProblem(input.where);
      if (scopeProblem) {
        return refused(scopeProblem);
      }
      const name = input.name.trim();
      const existing = agentOf(name);
      if (input.new && existing) {
        return refused(`there is already an agent called ${existing.name}. Leave "new" out to change it`);
      }
      if (!input.new && !existing) {
        return refused(`there is no agent called ${name}. Give new: true to make one. The agents: ${names(team()?.agents.map((agent) => agent.name) ?? [])}`);
      }
      const where: AgentWhere = 'app';
      const scope: EditScope = 'shared';
      const real = existing?.name ?? name;
      if (input.rename_to !== undefined) {
        if (existing && (builtIn(existing) || KEPT_AGENTS.includes(existing.name))) {
          return refused(`${existing.name} is built in: Relay knows it by that name, so it cannot be renamed. Make a new agent instead`);
        }
        if (agentOf(input.rename_to)) {
          return refused(`there is already an agent called ${input.rename_to}`);
        }
      }
      const read = parts.team.read(real, scope);
      if (read.problem !== null) {
        return refused(read.problem);
      }
      const values: Record<string, string> = { ...read.edit.own };
      const fields: string[] = [];
      for (const [key, file] of Object.entries(AGENT_KEYS)) {
        const given = (input as unknown as Record<string, unknown>)[key];
        if (given === undefined) {
          continue;
        }
        if (key === 'tier') {
          // (a global model tier, or "none": the step decides again)
          const word = String(given).trim().toLowerCase();
          if (!['fast', 'standard', 'deep', 'none'].includes(word)) {
            return refused(`the model tier is fast, standard or deep, or none to clear it, not "${String(given)}"`);
          }
          values[file] = word === 'none' ? '' : word;
          fields.push(AGENT_FIELDS[key]);
          continue;
        }
        if ((key === 'handoffs' || key === 'knowledge') && team()) {
          const known = key === 'handoffs' ? team()?.agents.map((agent) => agent.name) : team()?.topics.map((topic) => topic.name);
          const wrong = (given as string[]).find((entry) => known && !known.includes(entry.trim()) && entry.trim() !== input.rename_to);
          if (wrong) {
            return refused(`"${wrong}" is not ${key === 'handoffs' ? 'an agent' : 'a knowledge topic'} of this project. ${key === 'handoffs' ? 'The agents' : 'The topics'}: ${names(known ?? [])}`);
          }
        }
        values[file] = Array.isArray(given) ? given.map((entry) => String(entry).trim()).filter(Boolean).join(', ') : String(given);
        fields.push(AGENT_FIELDS[key]);
      }
      if (input.instructions !== undefined) {
        fields.unshift('instructions');
      }
      if (!fields.length && input.rename_to === undefined && !input.new) {
        return refused('say what changes: instructions, tier, effort, access, handoffs, knowledge, description, icon, max_rounds, default or native_subagents');
      }
      if (input.new && !values.tier) {
        // (a new agent's file says its tier, its default one when none is given: it needs no AI tool, and its file is never empty)
        values.tier = defaultTierOf({ name: real, isDefault: !!input.default });
      }
      const instructions = input.instructions ?? read.edit.instructions;
      if (input.rename_to !== undefined) {
        const to = input.rename_to.trim();
        const made = parts.team.save({ name: to, scope, values, instructions, isNew: true });
        if (made.problem) {
          return refused(made.problem);
        }
        const gone = parts.team.remove(real, scope);
        if (gone.problem) {
          return refused(`${to} is made, but ${real} could not be removed: ${gone.problem}`);
        }
        const handing = team()?.agents.filter((agent) => agent.handoffs.includes(real)).map((agent) => agent.name) ?? [];
        return said(`${tell(who.sessionId, { kind: 'agent_saved', name: to, where, added: false, fields, renamedFrom: real })}${handing.length ? ` ${names(handing)} still hand${handing.length === 1 ? 's' : ''} work to ${real} by that name: change their handoffs with agent_save.` : ''}`);
      }
      const saved = parts.team.save({ name: real, scope, values, instructions, ...(input.new ? { isNew: true } : {}) });
      if (saved.problem) {
        return refused(saved.problem);
      }
      return said(tell(who.sessionId, { kind: 'agent_saved', name: real, where, added: !!input.new, fields }));
    },
    async removeAgents(who, input) {
      if (!parts?.team?.get || !parts.team.remove) {
        return refused('agents cannot be removed from a chat here');
      }
      const scopeProblem = legacyWhereProblem(input.where);
      if (scopeProblem) {
        return refused(scopeProblem);
      }
      const steps: Step[] = [];
      const removedNames: string[] = [];
      for (const asked of [...new Set(input.agents.map((name) => name.trim()).filter(Boolean))]) {
        const agent = agentOf(asked);
        if (!agent) {
          return noAgent(asked);
        }
        if (KEPT_AGENTS.includes(agent.name) || agent.isDefault) {
          return refused(`${agent.name} is never removed: Relay runs every project with Lead, Coder and Reviewer (Lead leads, Coder builds each slice, Reviewer checks it). Nothing was asked`);
        }
        if (builtIn(agent)) {
          return refused(`${agent.name} is built in, so it is not removed: it can be put back to the file Relay ships with agent_reset. Nothing was asked`);
        }
        steps.push({ do: 'agent_remove', name: agent.name, scope: 'shared' });
        removedNames.push(agent.name);
      }
      if (!steps.length) {
        return refused('say which agents to remove');
      }
      const one = steps.length === 1;
      const what = `remove the agent${one ? '' : 's'} ${names(removedNames)} from every project`;
      const did = `The agent${one ? '' : 's'} ${names(removedNames)} ${one ? 'is' : 'are'} removed from every project`;
      return card(who, { steps, what, did, yes: one ? 'Remove it' : 'Remove them', no: one ? 'Keep it' : 'Keep them' }, `${what.charAt(0).toUpperCase()}${what.slice(1)}?`);
    },
    async resetAgent(who, input) {
      const agent = agentOf(input.name);
      if (!agent) {
        return noAgent(input.name);
      }
      if (!builtIn(agent)) {
        return refused(`${agent.name} is not built in, so there is no file Relay ships to put it back to`);
      }
      const shared = parts?.team?.read(agent.name, 'shared');
      const sharedChanged = !!shared && shared.problem === null && shared.edit.canReset;
      if (!sharedChanged) {
        return refused(`${agent.name} is already as Relay ships it`);
      }
      const what = `put ${agent.name} back to the file Relay ships (your changes to it are lost)`;
      return card(who, { steps: [{ do: 'agent_reset', name: agent.name }], what, did: `${agent.name} is back to the file Relay ships`, yes: 'Reset it', no: 'Keep it as it is' }, `Put ${agent.name} back to the file Relay ships? Your changes to it are lost.`);
    },
  };
}
