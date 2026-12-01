import type { Dashboard } from '../../../src/shared/contracts/dashboard';
import { useContext, useState } from 'react';
import type { WorkState } from '../../../src/shared/contracts/dashboard';
import type { Team, TeamAgent } from '../../../src/shared/contracts/team';
import type { Bridge } from '../bridge';
import { ActionBar, InsideRelay, PageTitle } from '../inside';
import { useView } from '../views';
import { Button } from '../Button';
import { Graph } from '../graph/Graph';
import { layoutGraph } from '../graph/layout';
import { Mark, statusOfWork, type Status } from '../next/status';
import { Icon } from '../ui';
import { liveStates, useTeam } from './TeamTab';

/** A box on the team map: an agent, an agent a hand-off names that does not exist, or (with fallbacks shown) an AI tool. */
export type TeamBox = { kind: 'agent'; agent: TeamAgent; status: Status; loose: boolean } | { kind: 'missing'; name: string } | { kind: 'tool'; name: string };

export interface TeamPicture {
  nodes: { id: string; data: TeamBox }[];
  edges: { from: string; to: string; kind: string }[];
  /** Agents nothing hands work to, other than the agent in charge. */
  loose: string[];
  /** Hand-offs to agents that do not exist, as "from → to". */
  missing: string[];
  /** Hand-off loops, each as "A → B → A". */
  loops: string[];
}

/** The AI tool a fallback names (`Tool/model`, or `Tool/` for the tool's own choice). */
const toolOf = (fallback: string) => fallback.split('/')[0].trim() || fallback;

/** Every hand-off loop, once each, as the names in order with the first again at the end. */
function loopsOf(agents: TeamAgent[]): string[][] {
  const byName = new Map(agents.map((agent) => [agent.name, agent]));
  const found = new Map<string, string[]>();
  const walk = (name: string, path: string[]) => {
    const at = path.indexOf(name);
    if (at >= 0) {
      const loop = path.slice(at);
      // (the same loop found from another of its agents is the same loop)
      const start = loop.indexOf([...loop].sort()[0]);
      const turned = [...loop.slice(start), ...loop.slice(0, start)];
      found.set(turned.join('\0'), [...turned, turned[0]]);
      return;
    }
    for (const next of byName.get(name)?.handoffs ?? []) {
      if (byName.has(next)) {
        walk(next, [...path, name]);
      }
    }
  };
  agents.forEach((agent) => walk(agent.name, []));
  return [...found.values()];
}

/**
 * The team as a picture: a box per agent with an arrow to each agent it hands work to, starting from the
 * agent in charge. Hand-offs to agents that do not exist are boxes of their own, so they are seen; loops
 * and agents nothing reaches are named. With fallbacks shown, each AI tool an agent falls back to is a
 * box too, with a dashed arrow to it.
 */
export function teamPicture(team: Pick<Team, 'agents'>, options: { live?: Map<string, WorkState>; fallbacks?: boolean } = {}): TeamPicture {
  const names = new Set(team.agents.map((agent) => agent.name));
  const reached = new Set(team.agents.flatMap((agent) => agent.handoffs.filter((name) => name !== agent.name)));
  const loose = team.agents.filter((agent) => !agent.isDefault && !reached.has(agent.name)).map((agent) => agent.name);
  const loops = loopsOf(team.agents);
  const inLoop = new Set(loops.flatMap((loop) => loop.slice(0, -1).map((name, index) => `${name}\0${loop[index + 1]}`)));
  const missing = team.agents.flatMap((agent) => agent.handoffs.filter((name) => !names.has(name)).map((name) => ({ from: agent.name, to: name })));
  const tools = options.fallbacks ? [...new Set(team.agents.flatMap((agent) => agent.fallbacks.map(toolOf)))] : [];
  // (the agent in charge first, so it is drawn first among its equals)
  const agents = [...team.agents].sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  return {
    nodes: [
      ...agents.map((agent) => ({ id: `agent:${agent.name}`, data: { kind: 'agent' as const, agent, status: options.live?.has(agent.name) ? statusOfWork(options.live.get(agent.name) as WorkState) : 'idle', loose: loose.includes(agent.name) } })),
      ...[...new Set(missing.map((edge) => edge.to))].map((name) => ({ id: `missing:${name}`, data: { kind: 'missing' as const, name } })),
      ...tools.map((name) => ({ id: `tool:${name}`, data: { kind: 'tool' as const, name } })),
    ],
    edges: [
      ...agents.flatMap((agent) => agent.handoffs.filter((name) => name !== agent.name).map((name) => ({ from: `agent:${agent.name}`, to: names.has(name) ? `agent:${name}` : `missing:${name}`, kind: inLoop.has(`${agent.name}\0${name}`) ? 'back' : 'then' }))),
      ...(options.fallbacks ? agents.flatMap((agent) => [...new Set(agent.fallbacks.map(toolOf))].map((tool) => ({ from: `agent:${agent.name}`, to: `tool:${tool}`, kind: 'fallback' }))) : []),
    ],
    loose,
    missing: missing.map((edge) => `${edge.from} → ${edge.to}`),
    loops: loops.map((loop) => loop.join(' → ')),
  };
}

const SIZE = { width: 220, height: 78 };

/** One box: an agent (its icon, name, status, what it runs on, and whether it is read only or asks first), a missing agent, or an AI tool. */
export function TeamNode({ box }: { box: TeamBox }) {
  if (box.kind === 'missing') {
    return (
      <span className="map-node team-node missing">
        <span className="map-node-title">
          <Icon name="warning" /> {box.name}
        </span>
        <span className="hint">No agent has this name. A hand-off to it cannot happen.</span>
      </span>
    );
  }
  if (box.kind === 'tool') {
    return (
      <span className="map-node team-node tool">
        <span className="map-node-title">
          <Icon name="plug" /> {box.name}
        </span>
        <span className="hint">AI tool, used when an agent's own usage runs out</span>
      </span>
    );
  }
  const { agent } = box;
  return (
    <span className={`map-node team-node${box.loose ? ' loose' : ''}${agent.isDefault ? ' lead' : ''}`}>
      <span className="job-node-top">
        <Mark of={box.status} />
        <Icon name={agent.icon ?? 'person'} />
        <span className="map-node-title">{agent.name}</span>
        <span className="spacer" />
        {agent.isDefault ? <span className="k-chip">In charge</span> : null}
        {agent.checks.length ? (
          <span className="k-chip k-chip-bad" title={agent.checks.join(' ')}>
            <Icon name="warning" />
          </span>
        ) : null}
      </span>
      <span className="hint">{[agent.runsOn, agent.model].filter(Boolean).join(' · ')}</span>
      <span className="hint">{agent.access === 'read' || agent.readOnly ? 'Read only' : agent.access === 'ask' ? 'Asks first' : box.loose ? 'Nothing hands work to it' : `${agent.handoffs.length ? `Hands work to ${agent.handoffs.length}` : 'Hands work to no one'}`}</span>
    </span>
  );
}

/** The team map page: who hands work to whom, kept up to date, with the picked agent's details below. */
export function TeamMap({ bridge, agentName }: { bridge: Bridge; agentName?: string }) {
  const inside = useContext(InsideRelay);
  const team = useTeam(bridge);
  const dashboard = useView<Dashboard>(bridge, 'dashboard');
  const [fallbacks, setFallbacks] = useState(false);
  const [picked, setPicked] = useState<string | undefined>(agentName ? `agent:${agentName}` : undefined);
  const openAgent = (name?: string) => (inside?.openAgent ? inside.openAgent(name) : void bridge.host('host.openAgent', name ? { name } : {}));
  if (!team) {
    return (
      <>
        <PageTitle>Team map</PageTitle>
        <p className="empty">Loading…</p>
      </>
    );
  }
  const picture = teamPicture(team, { live: liveStates(dashboard), fallbacks });
  const placed = layoutGraph(picture, { direction: 'TB', ...SIZE });
  const agent = picked?.startsWith('agent:') ? team.agents.find((candidate) => `agent:${candidate.name}` === picked) : undefined;
  const givers = agent ? team.agents.filter((other) => other.handoffs.includes(agent.name)).map((other) => other.name) : [];
  const notes = [
    ...picture.missing.map((text) => `A hand-off names an agent that does not exist: ${text}.`),
    ...picture.loops.map((text) => `These agents hand work round in a loop: ${text}.`),
    ...(picture.loose.length ? [`Nothing hands work to ${picture.loose.join(', ')}. ${picture.loose.length === 1 ? 'It is' : 'They are'} only used when picked for a chat yourself.`] : []),
  ];
  return (
    <div className="run map-page">
      <PageTitle after={<span className="hint">{team.agents.length} agent{team.agents.length === 1 ? '' : 's'}</span>}>Team map</PageTitle>
      <ActionBar>
        <Button icon="person-add" onClick={() => openAgent()}>
          New agent
        </Button>
      </ActionBar>
      <header className="run-head">
        {!inside ? (
          <>
            <h1>Team</h1>
            <span className="hint">
              {team.agents.length} agent{team.agents.length === 1 ? '' : 's'}
            </span>
          </>
        ) : null}
        <span className="spacer" />
        <label className="team-map-toggle">
          <input type="checkbox" checked={fallbacks} onChange={(event) => setFallbacks(event.target.checked)} /> Show fallbacks
        </label>
        {!inside ? (
          <Button icon="person-add" onClick={() => openAgent()}>
            New agent
          </Button>
        ) : null}
      </header>
      {notes.length ? (
        <ul className="team-map-notes">
          {notes.map((text) => (
            <li key={text}>
              <Icon name="warning" /> {text}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="job-legend hint">
        <span>
          <i className="job-key kind-then" /> hands work to
        </span>
        <span>
          <i className="job-key kind-back" /> part of a loop
        </span>
        {fallbacks ? (
          <span>
            <i className="job-key kind-fallback" /> falls back to, when its usage runs out
          </span>
        ) : null}
        <span>The agent in charge is at the top. Drag to move around, scroll to zoom. Click an agent.</span>
      </div>
      <Graph wheel="zoom" label="The team: who hands work to whom" placed={placed} picked={picked} onPick={(id) => setPicked(id === picked ? undefined : id)} render={(box) => <TeamNode box={box} />} />
      {agent ? (
        <div className="plan-map-picked">
          <div className="plan-map-milestone">
            <Icon name={agent.icon ?? 'person'} />
            <b>{agent.name}</b>
            {agent.isDefault ? <span className="k-chip">In charge</span> : null}
            <span className="spacer" />
            <Button variant="primary" icon="edit" onClick={() => openAgent(agent.name)}>
              Edit
            </Button>
          </div>
          {agent.description ? <div>{agent.description}</div> : null}
          <div className="hint">
            {[
              `Runs on ${[agent.runsOn, agent.model, agent.effort].filter(Boolean).join(' · ')}.`,
              agent.handoffs.length ? `Hands work to ${agent.handoffs.join(', ')}.` : 'Hands work to no one.',
              givers.length ? `Gets work from ${givers.join(', ')}.` : agent.isDefault ? 'It is in charge: chats start with it.' : 'Nothing hands work to it.',
              agent.fallbacks.length ? `If its usage runs out: ${agent.fallbacks.join(', ')}.` : '',
              agent.knowledge.length ? `Knows: ${agent.knowledge.join(', ')}.` : '',
            ]
              .filter(Boolean)
              .join(' ')}
          </div>
          {agent.checks.length ? <div className="hint bad">{agent.checks.join(' ')}</div> : null}
        </div>
      ) : (
        <p className="hint">Click an agent to see who it works with.</p>
      )}
    </div>
  );
}
