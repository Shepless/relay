// The one way the engine finds a host agent (`snapshot.agents`): names and roles compared trimmed and ignoring case, as the host stores them.
import type { Snapshots } from '../views/session';

export type Agent = NonNullable<Snapshots['agents']>[number];

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The host's agents; throws while it has not sent them. */
export function sentAgents(agents: Snapshots['agents']): readonly Agent[] {
  if (agents === null) throw new Error('the host has not sent its agents yet');
  return agents;
}

/** Agent `name`, if any. */
export const agentNamed = (agents: Snapshots['agents'], name: string): Agent | undefined => agents?.find((agent) => same(agent.name, name));

/** The agent playing `role`, if any. */
export const agentWithRole = (agents: Snapshots['agents'], role: string): Agent | undefined => agents?.find((agent) => same(agent.role, role));

/** The agent named `nameOrRole`, else the one playing it; throws, listing the agents, when there is none. */
export function agentFor(agents: Snapshots['agents'], nameOrRole: string): Agent {
  const known = sentAgents(agents);
  const agent = agentNamed(known, nameOrRole) ?? agentWithRole(known, nameOrRole);
  if (!agent) throw new Error(`No agent ${nameOrRole.trim()}. Agents: ${known.map((each) => each.name).join(', ') || 'none'}`);
  return agent;
}
