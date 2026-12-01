import type { Dashboard, WorkNode, WorkState } from '../../../src/shared/contracts/dashboard';
import type { AgentSource, EditScope, Team } from '../../../src/shared/contracts/team';
import type { Bridge } from '../bridge';
import { useView } from '../views';

export const SOURCE_LABEL: Record<AgentSource, string> = {
  builtin: 'Built-in',
  builtin_changed: 'Built-in, changed by you',
  yours: 'Yours',
  project: 'This project only',
  project_change: 'Changed for this project',
};
/**
 * A model by the name its AI tool gives it ("Fable 5.2" for `fable`), from what the tool offers (the team's catalog):
 * the one rule for a model's name on the Agents list and an agent's page, fallbacks included. A model the tool
 * offers no name for is shown as written.
 */
export function modelName(catalog: Team['catalog'], runner: string, model: string): string {
  const models = catalog[runner]?.models ?? [];
  const wanted = model.toLowerCase();
  return (models.find((option) => option.id === model) ?? models.find((option) => option.id.toLowerCase() === wanted || option.label.toLowerCase() === wanted))?.label ?? model;
}

/** Which of an agent's files a click on its card edits. */
export const scopeOf = (source: AgentSource): EditScope => (source === 'project' ? 'project' : source === 'project_change' ? 'project_change' : 'shared');

/** The team, read from the agent files, and read again whenever one changes. */
export function useTeam(bridge: Bridge, active = true): Team | undefined {
  return useView<Team>(bridge, active ? 'team' : 'none');
}

/** What each agent is doing right now, from the Dashboard's trees: the busiest state wins. */
export function liveStates(dashboard: Dashboard | undefined): Map<string, WorkState> {
  const rank: WorkState[] = ['waiting', 'working', 'starting'];
  const live = new Map<string, WorkState>();
  const walk = (node: WorkNode) => {
    const current = live.get(node.agent);
    if (rank.includes(node.state) && (!current || rank.indexOf(node.state) < rank.indexOf(current))) {
      live.set(node.agent, node.state);
    }
    node.children.forEach(walk);
  };
  // (every chat that is not done: an agent that asks the owner something, with nothing else at work, is live too)
  [...(dashboard?.now ?? []), ...(dashboard?.yourTurn ?? [])].forEach((work) => walk(work.root));
  return live;
}
