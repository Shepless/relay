import { useEffect, useState } from 'react';
import type { Dashboard, WorkNode, WorkState } from '../../../src/shared/contracts/dashboard';
import type { AgentSource, EditScope, Team, TeamAgent } from '../../../src/shared/contracts/team';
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
  const [team, setTeam] = useState<Team | undefined>();
  useEffect(() => {
    const load = () => void bridge.host('host.team.get', {}).then((answer) => answer.ok && setTeam(answer.value));
    load();
    return bridge.onTeam(load);
  }, [bridge]);
  return team;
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
  dashboard?.now.forEach((work) => walk(work.root));
  return live;
}

/** What an agent runs on, in one line: "Claude Code · fable · medium". */
export const runsOnLine = (agent: Pick<TeamAgent, 'runsOn' | 'model' | 'effort'>) => [agent.runsOn, agent.model, agent.effort].filter(Boolean).join(' · ');

export function AgentCard({ agent, state, onOpen }: { agent: TeamAgent; state: WorkState | undefined; onOpen(): void }) {
  return (
    <button type="button" className={`agent-card${agent.checks.length ? ' has-checks' : ''}`} onClick={onOpen} title={`Open ${agent.name}`}>
      <span className="agent-card-head">
        <Icon name={agent.icon ?? 'person'} />
        <span className="node-agent">{agent.name}</span>
        {agent.isDefault ? (
          <span className="work-pill" title="New chats start with this agent">
            starts new chats
          </span>
        ) : null}
        {agent.readOnly ? (
          <span className="read-only" title="Can look, cannot change">
            <Icon name="lock" />
          </span>
        ) : null}
        <span className="spacer" />
        {state ? (
          <span className={`pill tone-${STATE[state].tone}`}>
            <StateMark state={state} /> {STATE[state].word}
          </span>
        ) : null}
      </span>
      <span className="agent-card-meta">{runsOnLine(agent)}</span>
      {agent.description ? <span className="agent-card-desc">{agent.description}</span> : null}
      <span className={`agent-source source-${agent.source}`}>{SOURCE_LABEL[agent.source]}</span>
      {agent.checks.map((check) => (
        <span key={check} className="team-check">
          <Icon name="warning" /> {check}
        </span>
      ))}
    </button>
  );
}

/** Who may give work to whom: each agent that gives work out, with the agents it may give it to under a bracket. */
export function Structure({ team, onOpen }: { team: Team; onOpen(agent: TeamAgent): void }) {
  const byName = new Map(team.agents.map((agent) => [agent.name, agent]));
  const givers = team.agents.filter((agent) => agent.handoffs.length);
  const placed = new Set(givers.flatMap((agent) => [agent.name, ...agent.handoffs]));
  const loose = team.agents.filter((agent) => !placed.has(agent.name));
  const small = (agent: TeamAgent | undefined, name: string) => (
    <button type="button" key={name} className="fl-card" disabled={!agent} onClick={() => agent && onOpen(agent)}>
      <span className="fl-card-head">
        <Icon name={agent?.icon ?? 'question'} />
        <span className="fl-card-name">{name}</span>
      </span>
      <span className="fl-card-meta">{agent ? [agent.model, agent.effort].filter(Boolean).join(' · ') || agent.runsOn : 'no such agent'}</span>
    </button>
  );
  return (
    <div className="flow">
      {givers.map((agent) => (
        <div key={agent.name} className="fl-node">
          {small(agent, agent.name)}
          <div className="fl-targets" aria-label={`${agent.name} may give work to`}>
            {agent.handoffs.map((name) => small(byName.get(name), name))}
          </div>
        </div>
      ))}
      {loose.length ? (
        <div className="fl-node">
          <span className="hint">Work on their own: nobody gives them work, and they give none out.</span>
          <div className="fl-loose">{loose.map((agent) => small(agent, agent.name))}</div>
        </div>
      ) : null}
      {!givers.length && !loose.length ? <span className="hint">No agents yet.</span> : null}
    </div>
  );
}

/** The Team tab: the roster, then who may give work to whom. */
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
        <button type="button" className="btn sm primary" onClick={() => void bridge.host('host.openAgent', {})}>
          <Icon name="add" /> New agent
        </button>
        <span className="hint">Click an agent to change it.</span>
      </div>
      {team.problems.map((problem) => (
        <div key={problem} className="team-check team-problem">
          <Icon name="warning" /> {problem}
        </div>
      ))}
      <section className="dz" aria-label="Agents">
        <div className="dz-head">
          <h2>
            Agents <span className="count">{team.agents.length}</span>
          </h2>
        </div>
        <div className="roster">
          {team.agents.map((agent) => (
            <AgentCard key={agent.name} agent={agent} state={live.get(agent.name)} onOpen={() => open(agent)} />
          ))}
        </div>
      </section>
      <section className="dz" aria-label="Who gives work to whom">
        <div className="dz-head">
          <h2>Who gives work to whom</h2>
        </div>
        <Structure team={team} onOpen={open} />
      </section>
    </>
  );
}
