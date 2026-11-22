import type { Dashboard, WorkNode, WorkState } from '../../../src/shared/contracts/dashboard';
import type { AgentSource, EditScope, Team } from '../../../src/shared/contracts/team';
import { useQuery } from '../query';
import type { Bridge } from '../bridge';

export const SOURCE_LABEL: Record<AgentSource, string> = {
  builtin: 'Built-in',
  builtin_changed: 'Built-in, changed by you',
  yours: 'Yours',
  project: 'This project only',
  project_change: 'Changed for this project',
};
/** Which of an agent's files a click on its card edits. */
export const scopeOf = (source: AgentSource): EditScope => (source === 'project' ? 'project' : source === 'project_change' ? 'project_change' : 'shared');

/** The team, read from the agent files, and read again whenever one changes. */
export function useTeam(bridge: Bridge): Team | undefined {
  return useQuery(bridge, async () => {
    const answer = await bridge.host('host.team.get', {});
    return answer.ok ? answer.value : undefined;
  }, { topics: ['team', 'subs'] }).value;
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
