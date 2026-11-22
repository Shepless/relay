import { Button } from '../Button';
import type { Dashboard, WorkNode, WorkState } from '../../../src/shared/contracts/dashboard';
import type { AgentSource, EditScope, Team, TeamAgent } from '../../../src/shared/contracts/team';
import { useQuery } from '../query';
import type { Bridge } from '../bridge';
import { Icon, STATE, StateMark } from '../ui';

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

/** What an agent runs on, in one line: "Claude Code · fable · medium". */
export const runsOnLine = (agent: Pick<TeamAgent, 'runsOn' | 'model' | 'effort'>) => [agent.runsOn, agent.model, agent.effort].filter(Boolean).join(' · ');

/** One agent as it is drawn in the team tree: who it is, what it runs on, where it comes from, and what it is doing now. */
export function AgentCard({ agent, state, onOpen }: { agent: TeamAgent; state: WorkState | undefined; onOpen(): void }) {
  return (
    <button type="button" className={`k-card agent-tile${agent.checks.length ? ' has-checks' : ''}${agent.isDefault ? ' is-lead' : ''}`} onClick={onOpen} title={`Change ${agent.name}`}>
      <span className="agent-face" aria-hidden="true">
        <Icon name={agent.icon ?? 'person'} />
      </span>
      <span className="agent-card-body">
        <span className="agent-card-head">
          <span className="node-agent">{agent.name}</span>
          {agent.readOnly ? (
            <span className="read-only" title="Read only">
              <Icon name="lock" />
            </span>
          ) : null}
          {agent.isDefault ? (
            <span className="k-chip" title="New chats start with this agent">
              starts new chats
            </span>
          ) : null}
          <span className="spacer" />
          {state ? (
            <span className={`k-chip tone-${STATE[state].tone}`}>
              <StateMark state={state} /> {STATE[state].word}
            </span>
          ) : null}
        </span>
        {agent.description ? <span className="agent-card-desc">{agent.description}</span> : null}
        <span className="agent-card-meta">
          {runsOnLine(agent)}
          {/* An agent as it is for every project is the baseline, however it came to be so: it carries no mark. Only what is particular to this project is said. */}
          {agent.source === 'project' || agent.source === 'project_change' ? <span className={`agent-source source-${agent.source}`}>{SOURCE_LABEL[agent.source]}</span> : null}
        </span>
        {agent.checks.map((check) => (
          <span key={check} className="team-check">
            <Icon name="warning" /> {check}
          </span>
        ))}
      </span>
    </button>
  );
}

export interface TreeNode {
  name: string;
  agent: TeamAgent | undefined;
  /** Already drawn higher up: shown as a pointer, not drawn twice. */
  again: boolean;
  children: TreeNode[];
}

/**
 * The team as a tree of who gives work to whom. It starts from the agents nobody gives work to
 * (the one new chats start with first). An agent is drawn in full once, where it is first reached,
 * and as a pointer anywhere else. Agents that take no part are returned on their own.
 */
export function teamTree(team: Team): { roots: TreeNode[]; loose: TeamAgent[] } {
  const byName = new Map(team.agents.map((agent) => [agent.name, agent]));
  const placed = new Set<string>();
  // Level by level, so an agent sits under the highest agent that gives it work, not the first one found going deep
  const grow = (root: TreeNode) => {
    let level = [root];
    while (level.length) {
      const next: TreeNode[] = [];
      for (const node of level) {
        for (const name of node.agent?.handoffs ?? []) {
          const again = placed.has(name);
          const child: TreeNode = { name, agent: byName.get(name), again, children: [] };
          node.children.push(child);
          if (!again) {
            placed.add(name);
            next.push(child);
          }
        }
      }
      level = next;
    }
  };
  const given = new Set(team.agents.flatMap((agent) => agent.handoffs));
  const givers = team.agents.filter((agent) => agent.handoffs.length);
  const roots: TreeNode[] = [];
  // (agents that only give work to each other, in a ring, still get a place: the first of them starts a tree)
  for (const agent of [...givers.filter((candidate) => !given.has(candidate.name)), ...givers]) {
    if (!placed.has(agent.name)) {
      placed.add(agent.name);
      const root: TreeNode = { name: agent.name, agent, again: false, children: [] };
      grow(root);
      roots.push(root);
    }
  }
  return { roots, loose: team.agents.filter((agent) => !placed.has(agent.name)) };
}

function Branch({ node, live, onOpen }: { node: TreeNode; live: Map<string, WorkState>; onOpen(agent: TeamAgent): void }) {
  if (!node.agent) {
    return (
      <div className="tree-ref missing">
        <Icon name="warning" /> {node.name}: there is no agent of that name
      </div>
    );
  }
  if (node.again) {
    return (
      <button type="button" className="tree-ref" title={`${node.name} is shown higher up`} onClick={() => onOpen(node.agent as TeamAgent)}>
        <Icon name={node.agent.icon ?? 'person'} /> {node.name} <span className="hint">also</span>
      </button>
    );
  }
  const agent = node.agent;
  return (
    <div className="tree-node">
      <AgentCard agent={agent} state={live.get(agent.name)} onOpen={() => onOpen(agent)} />
      {node.children.length ? (
        <div className="tree-children" aria-label={`${agent.name} may give work to`}>
          {node.children.map((child) => (
            <div key={child.name} className="tree-branch">
              <Branch node={child} live={live} onOpen={onOpen} />
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Who gives work to whom, drawn as one tree of agent cards. */
export function TeamTree({ team, live, onOpen }: { team: Team; live: Map<string, WorkState>; onOpen(agent: TeamAgent): void }) {
  const { roots, loose } = teamTree(team);
  return (
    <div className="team-tree">
      {roots.map((root) => (
        <Branch key={root.name} node={root} live={live} onOpen={onOpen} />
      ))}
      {loose.length ? (
        <div className="tree-loose">
          <h2>On their own</h2>
          <span className="hint">Nobody gives these agents work, and they give none out. Start a chat with one directly.</span>
          {loose.map((agent) => (
            <AgentCard key={agent.name} agent={agent} state={live.get(agent.name)} onOpen={() => onOpen(agent)} />
          ))}
        </div>
      ) : null}
      {!roots.length && !loose.length ? <span className="hint">No agents yet.</span> : null}
    </div>
  );
}

/** The Team tab: the team as one tree of who gives work to whom. */
export function TeamTab({ bridge, dashboard }: { bridge: Bridge; dashboard: Dashboard | undefined }) {
  const team = useTeam(bridge);
  if (!team) {
    return <p className="empty">Loading…</p>;
  }
  const live = liveStates(dashboard);
  const open = (agent: TeamAgent) => void bridge.host('host.openAgent', { name: agent.name, scope: scopeOf(agent.source) });
  return (
    <>
      <div className="top-actions">
        <Button variant="primary" onClick={() => void bridge.host('host.openAgent', {})}>
          <Icon name="add" /> New agent
        </Button>
      </div>
      {team.problems.map((problem) => (
        <div key={problem} className="team-check team-problem">
          <Icon name="warning" /> {problem}
        </div>
      ))}
      <TeamTree team={team} live={live} onOpen={open} />
    </>
  );
}
