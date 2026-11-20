import { useEffect, useState, type ReactNode } from 'react';
import type { Dashboard } from '../../../src/shared/contracts/dashboard';
import type { HealthReport } from '../../../src/shared/contracts/health';
import type { KnowledgeTopic } from '../../../src/shared/contracts/knowledge';
import type { Plan, PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import type { ProjectSetup } from '../../../src/shared/contracts/projectSetup';
import type { Proposal } from '../../../src/shared/contracts/runtimeApi';
import type { TeamAgent } from '../../../src/shared/contracts/team';
import { SettingsView } from '../board/SettingsView';
import type { Bridge } from '../bridge';
import { Button } from '../Button';
import type { PlanActions } from '../cockpit/Plan';
import { RoadmapList, type RoadmapActions } from '../next/Roadmap';
import type { PanelSubject } from '../next/SidePanel';
import { liveStates } from '../team/TeamTab';
import { Num } from './Slices';
import { agoOf, type ChatRow } from './model';

/** A page in the middle column made of a title, its buttons and its sections (Git, Usage, an agent, a topic). */
export function SubjectPage({ subject, icon, lead }: { subject: PanelSubject; icon?: ReactNode; lead?: ReactNode }) {
  return (
    <>
      <div className="rl-head">
        {icon}
        <div className="rl-grow">
          <h1>{subject.title}</h1>
          <p>{subject.kind}</p>
        </div>
      </div>
      {subject.actions.length ? (
        <div className="rl-row">
          {subject.actions.map((action, index) => (
            <Button key={action.label} variant={action.danger ? 'danger' : index === 0 ? 'primary' : 'secondary'} icon={action.icon} onClick={action.run}>
              {action.label}
            </Button>
          ))}
        </div>
      ) : null}
      {lead}
      <div className="rl-subject">{subject.body}</div>
    </>
  );
}

/** The Roadmap: every milestone with its branch and how far it is, and one row per slice. A slice opens on its own page, under Slices. */
export function RoadmapSection({ plan, actions, more, onSlice }: { plan: Plan | undefined; actions: PlanActions; more: RoadmapActions; onSlice(slice: PlanSlice, milestone: PlanMilestone): void }) {
  return (
    <>
      <div className="rl-top">
        <h1 className="rl-title">Roadmap</h1>
        {plan?.hasRoadmap ? (
          <span className="rl-muted">
            {plan.done} of {plan.total} slices done
          </span>
        ) : null}
      </div>
      {plan ? <RoadmapList plan={plan} actions={actions} more={more} onSlice={onSlice} /> : <p className="rl-muted">Loading…</p>}
    </>
  );
}

const CHAT_WORD: Record<ChatRow['state'], string> = { needs: 'Needs you', work: 'Working', done: 'Done', open: '' };

/** Chats: every conversation, slice chats and free ones, newest first. */
export function ChatList({ rows, selected, onPick, onNew, now, old, onDeleteOld }: { rows: ChatRow[]; selected: string | undefined; onPick(id: string): void; onNew(): void; now: number; old: number; onDeleteOld(): void }) {
  return (
    <>
      <div className="rl-lh">
        <h2>Chats</h2>
        <Button variant="primary" onClick={onNew}>
          New chat
        </Button>
      </div>
      {rows.map((row) => (
        <button type="button" key={row.id} className="rl-item" aria-current={selected === row.id ? 'true' : undefined} onClick={() => onPick(row.id)}>
          <Num round>{row.agent.charAt(0)}</Num>
          <b>{row.title}</b>
          <span className="rl-ago">{agoOf(row.at, now)}</span>
          <span className={`rl-sub${row.state === 'needs' ? ' rl-needs-text' : ''}`}>
            {[row.slice ? `Slice ${row.slice.n}` : 'Chat', row.agent, CHAT_WORD[row.state]].filter(Boolean).join(' · ')}
          </span>
        </button>
      ))}
      {!rows.length ? <p className="rl-none">No chats yet. New chat starts one with Lead.</p> : null}
      <span className="rl-grow" />
      {old ? (
        <button type="button" className="rl-btn" onClick={onDeleteOld}>
          Delete chats older than a week · {old}
        </button>
      ) : null}
    </>
  );
}

/** Agents, by what they are doing now. */
export function AgentList({ agents, dashboard, selected, onPick, onNew, onMap }: { agents: TeamAgent[]; dashboard: Dashboard | undefined; selected: string | undefined; onPick(name: string): void; onNew(): void; onMap(): void }) {
  const live = liveStates(dashboard);
  const groups: [string, TeamAgent[]][] = [
    ['Needs you', agents.filter((agent) => live.get(agent.name) === 'waiting')],
    ['Running', agents.filter((agent) => live.has(agent.name) && live.get(agent.name) !== 'waiting')],
    ['Idle', agents.filter((agent) => !live.has(agent.name))],
  ];
  return (
    <>
      <div className="rl-lh">
        <h2>Agents</h2>
        <Button onClick={onNew}>New agent</Button>
      </div>
      {groups.map(([name, list]) =>
        list.length || name !== 'Needs you' ? (
          <div key={name} className="rl-group">
            <div className="rl-sec">
              <span className="rl-grow">{name}</span>
              <span className="rl-c">{list.length}</span>
            </div>
            {list.map((agent) => (
              <button type="button" key={agent.name} className="rl-item" aria-current={selected === agent.name ? 'true' : undefined} onClick={() => onPick(agent.name)}>
                <Num round>{agent.name.charAt(0)}</Num>
                <b>{agent.name}</b>
                <span className="rl-ago" />
                <span className="rl-sub">{agent.description ?? agent.runsOn}</span>
              </button>
            ))}
          </div>
        ) : null,
      )}
      <span className="rl-grow" />
      <button type="button" className="rl-btn" onClick={onMap}>
        Team map: who hands work to whom
      </button>
    </>
  );
}

const ACCESS = { read: 'Read only', ask: 'Asks before it changes anything', auto: 'Changes files without asking' } as const;

/** One agent: what it does, what it runs on, what it may do, who it hands work to. */
export function AgentPage({ agent, working, onEdit, onMap }: { agent: TeamAgent; working: string[]; onEdit(): void; onMap(): void }) {
  return (
    <>
      <div className="rl-head">
        <Num big round>
          {agent.name.charAt(0)}
        </Num>
        <div>
          <h1>{agent.name}</h1>
          <p>{agent.description ?? 'An agent of this team.'}</p>
        </div>
      </div>
      <dl className="rl-kv">
        <dt>Runs on</dt>
        <dd>{[agent.runsOn, agent.model, agent.effort].filter(Boolean).join(' · ')}</dd>
        <dt>May</dt>
        <dd>{agent.access ? ACCESS[agent.access] : agent.readOnly ? ACCESS.read : "As Relay's own setting says"}</dd>
        <dt>Working on</dt>
        <dd>{working.length ? working.join(', ') : 'Nothing right now'}</dd>
        {agent.handoffs.length ? (
          <>
            <dt>Hands work to</dt>
            <dd>{agent.handoffs.join(', ')}</dd>
          </>
        ) : null}
        {agent.knowledge.length ? (
          <>
            <dt>Knows</dt>
            <dd>{agent.knowledge.join(', ')}</dd>
          </>
        ) : null}
        {agent.fallbacks.length ? (
          <>
            <dt>When its allowance runs low</dt>
            <dd>{agent.fallbacks.join(', ')}</dd>
          </>
        ) : null}
      </dl>
      <div className="rl-row">
        <Button variant="primary" onClick={onEdit}>
          Edit this agent
        </Button>
        <Button onClick={onMap}>Show on the team map</Button>
      </div>
    </>
  );
}

export const topicLine = (topic: KnowledgeTopic) =>
  topic.upkeep.state === 'running' ? `Being ${topic.upkeep.kind === 'deep' ? 'researched' : 'checked'}` : topic.toCheck.length ? `Out of date: ${topic.toCheck[0].text}` : `Up to date${topic.verified ? ` · checked ${topic.verified}` : ''}`;

export function TopicList({ topics, selected, onPick, onNew, suggestions }: { topics: KnowledgeTopic[]; selected: string | undefined; onPick(name: string): void; onNew(): void; suggestions: number }) {
  return (
    <>
      <div className="rl-lh">
        <h2>Knowledge</h2>
        <Button onClick={onNew}>New topic</Button>
      </div>
      {suggestions ? (
        <button type="button" className="rl-item" aria-current={selected === '' ? 'true' : undefined} onClick={() => onPick('')}>
          <Num>{suggestions}</Num>
          <b>Suggested by agents</b>
          <span className="rl-ago" />
          <span className="rl-sub rl-needs-text">To add, or dismiss</span>
        </button>
      ) : null}
      {topics.map((topic) => (
        <button type="button" key={topic.name} className="rl-item" aria-current={selected === topic.name ? 'true' : undefined} onClick={() => onPick(topic.name)}>
          <Num>{topic.title.charAt(0)}</Num>
          <b>{topic.title}</b>
          <span className="rl-ago" />
          <span className={`rl-sub${topic.toCheck.length ? ' rl-needs-text' : ''}`}>{topicLine(topic)}</span>
        </button>
      ))}
      {!topics.length ? <p className="rl-none">No knowledge yet. A topic is what agents are told about a part of the project.</p> : null}
    </>
  );
}

/** What agents suggested for knowledge, each to add or dismiss. */
export function Suggestions({ proposals, onResolve }: { proposals: Proposal[]; onResolve(id: string, accept: boolean): void }) {
  if (!proposals.length) {
    return null;
  }
  return (
    <>
      <h2 className="rl-s">Suggested by agents</h2>
      {proposals.map((proposal) => (
        <div key={proposal.id} className="rl-box">
          <b>{proposal.kind === 'note' ? `A note for ${proposal.topic}` : `A new topic: ${proposal.title}`}</b>
          <span className="rl-muted">
            {proposal.text} · suggested by {proposal.agent}
          </span>
          <div className="rl-row">
            <Button variant="primary" onClick={() => onResolve(proposal.id, true)}>
              Add it
            </Button>
            <Button onClick={() => onResolve(proposal.id, false)}>Dismiss</Button>
          </div>
        </div>
      ))}
    </>
  );
}

export function TopicPage({ topic, onOpen, onCheck, onResearch }: { topic: KnowledgeTopic; onOpen(): void; onCheck(): void; onResearch(): void }) {
  return (
    <>
      <div className="rl-head">
        <Num big>{topic.title.charAt(0)}</Num>
        <div>
          <h1>{topic.title}</h1>
          <p>{topicLine(topic)}</p>
        </div>
      </div>
      <dl className="rl-kv">
        {topic.description ? (
          <>
            <dt>What it covers</dt>
            <dd>{topic.description}</dd>
          </>
        ) : null}
        <dt>Where it stands</dt>
        <dd>{topic.toCheck.length ? topic.toCheck.map((issue) => issue.text).join(' ') : `Up to date${topic.verified ? `, checked ${topic.verified}` : ''}.`}</dd>
        <dt>Given to</dt>
        <dd>{topic.everyone ? 'Every agent' : topic.owners.length ? topic.owners.join(', ') : 'Agents whose task touches what it covers'}</dd>
        <dt>Used</dt>
        <dd>{`${topic.given} time${topic.given === 1 ? '' : 's'} · ${topic.files} file${topic.files === 1 ? '' : 's'} · ${topic.scope === 'project' ? 'this project' : 'every project'}`}</dd>
      </dl>
      <div className="rl-row">
        <Button variant="primary" onClick={onOpen}>
          Open it
        </Button>
        <Button onClick={onCheck}>Quick check</Button>
        <Button onClick={onResearch}>Research it</Button>
      </div>
    </>
  );
}

/** Settings: how Relay sits in the window, what is left to set up in this project, what Relay noticed about itself, then the rest. */
export function SettingsSection({ bridge, setup, health, onSetupFix, onSetupHide, onCopyHealth, onClearHealth }: { bridge: Bridge; setup: ProjectSetup | undefined; health: HealthReport | undefined; onSetupFix(id: string): void; onSetupHide(): void; onCopyHealth(): void; onClearHealth(): void }) {
  const [openFull, setOpenFull] = useState<boolean | undefined>();
  const [review, setReview] = useState<'required' | 'off' | undefined>();
  useEffect(() => {
    void bridge.host('host.window.get', {}).then((answer) => answer.ok && (setOpenFull(answer.value.openFull), setReview(answer.value.planReview)));
  }, [bridge]);
  const chooseReview = (value: 'required' | 'off') => (setReview(value), void bridge.host('host.plan.setReview', { review: value }));
  const choose = (value: boolean) => (setOpenFull(value), void bridge.host('host.window.setOpenFull', { openFull: value }));
  const todo = setup?.root ? setup.items.filter((item) => item.state === 'todo') : [];
  return (
    <>
      <div className="rl-top">
        <h1 className="rl-title">Settings</h1>
      </div>
      <div className="rl-stack rl-narrowcol">
        <div className="rl-h">
          <span>Window</span>
        </div>
        <div role="radiogroup" aria-label="How Relay opens" className="rl-stack">
          {(
            [
              [true, 'Open Relay filling the window', 'Collapse puts it beside your code.'],
              [false, 'Open Relay beside your code', 'Open full view fills the window.'],
            ] as const
          ).map(([value, title, detail]) => (
            <button type="button" key={title} className="rl-opt" role="radio" aria-checked={openFull === value} onClick={() => choose(value)}>
              <span className="rl-radio" aria-hidden="true" />
              <b>{title}</b>
              <span className="rl-d">{detail}</span>
            </button>
          ))}
        </div>
        <div className="rl-h">
          <span>Do you agree each plan?</span>
        </div>
        <div role="radiogroup" aria-label="Whether you agree each slice's plan before it is built" className="rl-stack">
          {(
            [
              ['required', 'Yes, before it is built', "You agree a slice's outcome and its checks before it can be built. You start each build yourself, from the Roadmap."],
              ['off', 'No', 'A slice can be built from its plan as written. You still start each build yourself, from the Roadmap.'],
            ] as const
          ).map(([value, title, detail]) => (
            <button type="button" key={value} className="rl-opt" role="radio" aria-checked={review === value} onClick={() => chooseReview(value)}>
              <span className="rl-radio" aria-hidden="true" />
              <b>{title}</b>
              <span className="rl-d">{detail}</span>
            </button>
          ))}
        </div>
        {todo.length ? (
          <>
            <div className="rl-h">
              <span>Left to set up in this project</span>
              <b>{todo.length}</b>
            </div>
            {todo.map((item) => (
              <div key={item.id} className="rl-box">
                <b>{item.title}</b>
                <span className="rl-muted">{item.detail}</span>
                <div className="rl-row">
                  {item.actions.slice(0, 2).map((action, index) => (
                    <Button key={action.id} variant={index === 0 ? 'primary' : 'secondary'} onClick={() => onSetupFix(action.id)}>
                      {action.label}
                    </Button>
                  ))}
                </div>
              </div>
            ))}
            {!setup?.hidden ? (
              <div className="rl-row">
                <Button variant="link" onClick={onSetupHide}>
                  Not now: stop counting these
                </Button>
              </div>
            ) : null}
          </>
        ) : null}
        {health?.now.length ? (
          <>
            <div className="rl-h">
              <span>Relay noticed about itself</span>
              <b>{health.now.length}</b>
            </div>
            {health.now.map((finding) => (
              <div key={`${finding.kind}:${finding.ids.join(',')}`} className={`rl-box${finding.severity === 'problem' ? ' rl-box-bad' : ''}`}>
                <b>{finding.what}</b>
                <span className="rl-muted">
                  {finding.count > 1 ? `${finding.count} times · ` : ''}
                  {finding.ids.join(', ')} · kept on this computer only
                </span>
              </div>
            ))}
            <div className="rl-row">
              <Button onClick={onCopyHealth}>Copy report</Button>
              <Button variant="link" onClick={onClearHealth}>
                Dismiss
              </Button>
            </div>
          </>
        ) : null}
      </div>
      <div className="rl-settings">
        <SettingsView bridge={bridge} />
      </div>
    </>
  );
}
