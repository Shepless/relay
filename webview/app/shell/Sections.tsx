import { useEffect, useState, type ReactNode } from 'react';
import type { Dashboard } from '../../../src/shared/contracts/dashboard';
import type { HealthReport } from '../../../src/shared/contracts/health';
import type { KnowledgeTopic } from '../../../src/shared/contracts/knowledge';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import type { ProjectSetup } from '../../../src/shared/contracts/projectSetup';
import type { Proposal } from '../../../src/shared/contracts/runtimeApi';
import type { TeamAgent } from '../../../src/shared/contracts/team';
import type { Bridge } from '../bridge';
import { Button } from '../Button';
import type { PlanActions } from '../cockpit/Plan';
import { GitGraph } from '../next/GitGraph';
import { leftBehind, gitLog, type GitActions } from '../next/GitPanel';
import type { RoadmapActions } from '../next/Roadmap';
import type { GitActivityView, GitCommit } from '../../../src/shared/contracts/git';
import { useQuery } from '../query';
import { Viewer } from '../viewer/Viewer';
import type { PanelSubject } from '../next/SidePanel';
import { liveStates } from '../team/TeamTab';
import { Dot, FailureCard, Num, SliceItem, ReviewCard } from './Slices';
import { Panel } from '../kit/Panel';
import { About, Code, Delta, FileRow, Label, Line, Menu } from '../kit';
import { ActionBar, PageTitle } from '../inside';
import { agoOf, type ChatRow, type SliceEntry } from './model';

/** A page in the middle column made of a title, its buttons and its sections (Git, Usage, an agent, a topic). */
export function SubjectPage({ subject, lead }: { subject: PanelSubject; lead?: ReactNode }) {
  return (
    <>
      <PageTitle>{subject.title}</PageTitle>
      <About>{subject.kind}</About>
      {/* (its buttons are in the page bar: two with words at most, the main one last; what is left, or cannot be undone, under More) */}
      {subject.actions.length ? (
        <ActionBar>
          <Menu items={[...subject.actions.slice(2), ...subject.actions.slice(0, 2).filter((action) => action.danger)].map((action) => ({ label: action.label, danger: action.danger, run: action.run }))} />
          {subject.actions
            .slice(0, 2)
            .filter((action) => !action.danger)
            .reverse()
            .map((action, index, shown) => (
              <Button key={action.label} variant={index === shown.length - 1 ? 'primary' : 'secondary'} icon={action.icon} onClick={action.run}>
                {action.label}
              </Button>
            ))}
        </ActionBar>
      ) : null}
      {lead}
      <div className="rl-subject">{subject.body}</div>
    </>
  );
}

/** How many chats are "Recent" in the Chats list. */
export const RECENT_CHATS = 10;

const CHAT_WORD: Record<ChatRow['state'], string> = { needs: 'Needs you', work: 'Working', done: 'Done', open: '' };

/** Chats: every conversation, slice chats and free ones, newest first. */
export function ChatList({ rows, selected, onPick, onNew, now, old, onDeleteOld }: { rows: ChatRow[]; selected: string | undefined; onPick(id: string): void; onNew(): void; now: number; old: number; onDeleteOld(): void }) {
  // The ten that moved last are "Recent"; the rest are "Older", closed until asked for
  const recent = rows.slice(0, RECENT_CHATS);
  const older = rows.slice(RECENT_CHATS);
  const [shut, setShut] = useState<ReadonlySet<string>>(() => new Set(['older']));
  const toggle = (id: string) => setShut((current) => new Set(current.has(id) ? [...current].filter((other) => other !== id) : [...current, id]));
  const said = (list: ChatRow[]) => {
    const needs = list.filter((row) => row.state === 'needs').length;
    const work = list.filter((row) => row.state === 'work').length;
    return [needs ? `${needs} need${needs === 1 ? 's' : ''} you` : '', work ? `${work} working` : ''].filter(Boolean).join(' · ') || `${list.length} chat${list.length === 1 ? '' : 's'}`;
  };
  const item = (row: ChatRow) => (
    <button type="button" key={row.id} className="rl-item" aria-current={selected === row.id ? 'true' : undefined} onClick={() => onPick(row.id)}>
      <Num round>{row.agent.charAt(0)}</Num>
      <b>{row.title}</b>
      <span className="rl-ago">{agoOf(row.at, now)}</span>
      {/* (how it stands is a chip, the same word and colour as everywhere else) */}
      <span className="rl-sub rl-sub-line">
        {CHAT_WORD[row.state] ? (
          <span className={`k-chip k-chip-${row.state === 'needs' ? 'needs' : row.state === 'work' ? 'work' : 'done'}`}>
            {row.state === 'work' ? <span className="k-spin" aria-hidden="true" /> : null}
            {CHAT_WORD[row.state]}
          </span>
        ) : null}
        {[row.slice ? `Slice ${row.slice.n}` : 'Chat', row.agent].join(' · ')}
      </span>
    </button>
  );
  return (
    <>
      <div className="rl-lh">
        <h2>Chats</h2>
        <Button variant="primary" onClick={onNew}>
          New chat
        </Button>
      </div>
      {/* (the last ten, then the rest folded away; the same panels as Home) */}
      {rows.length ? (
        <Panel title="Recent" mark={<span className={`k-mark k-mark-${recent.some((row) => row.state === 'needs') ? 'needs' : recent.some((row) => row.state === 'work') ? 'work' : 'next'}`} aria-hidden="true" />} open={!shut.has('recent')} onToggle={() => toggle('recent')} hint={said(recent)}>
          {recent.map(item)}
        </Panel>
      ) : null}
      {older.length ? (
        <Panel title="Older" mark={<span className="k-mark k-mark-next" aria-hidden="true" />} open={!shut.has('older') || older.some((row) => row.id === selected)} onToggle={() => toggle('older')} hint={`${older.length} more`}>
          {older.map(item)}
        </Panel>
      ) : null}
      {!rows.length ? <p className="k-empty">No chats yet. New chat starts one with Lead.</p> : null}
      <span className="k-grow" />
      {old ? (
        <button type="button" className="k-btn" onClick={onDeleteOld}>
          Delete chats older than a week · {old}
        </button>
      ) : null}
    </>
  );
}

/** Agents, by what they are doing now. */
export function AgentList({ agents, dashboard, selected, onPick, onNew, onMap }: { agents: TeamAgent[]; dashboard: Dashboard | undefined; selected: string | undefined; onPick(name: string): void; onNew(): void; onMap(): void }) {
  const live = liveStates(dashboard);
  // (its groups open and close like every other panel; all start open)
  const [shut, setShut] = useState<ReadonlySet<string>>(() => new Set());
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
          <Panel key={name} title={name} mark={<span className={`k-mark k-mark-${name === 'Needs you' ? 'needs' : name === 'Running' ? 'work' : 'next'}`} aria-hidden="true" />} open={!shut.has(name)} onToggle={() => setShut((current) => new Set(current.has(name) ? [...current].filter((other) => other !== name) : [...current, name]))} hint={list.length ? list.slice(0, 3).map((agent) => agent.name).join(', ') + (list.length > 3 ? ` and ${list.length - 3} more` : '') : 'none'}>
            {list.map((agent) => (
              <button type="button" key={agent.name} className="rl-item" aria-current={selected === agent.name ? 'true' : undefined} onClick={() => onPick(agent.name)}>
                <Num round>{agent.name.charAt(0)}</Num>
                <b>{agent.name}</b>
                <span className="rl-ago" />
                <span className="rl-sub">{agent.description ?? agent.runsOn}</span>
              </button>
            ))}
            {!list.length ? <p className="k-empty">None.</p> : null}
          </Panel>
        ) : null,
      )}
      <span className="k-grow" />
      <button type="button" className="k-btn" onClick={onMap}>
        Team map: who hands work to whom
      </button>
    </>
  );
}

const ACCESS = { read: 'Read only', ask: 'Asks before it changes anything', auto: 'Changes files without asking' } as const;

/** One agent: what it does, what it runs on and what it may do. Editing it, and the team map, open here in its place. */
export function AgentPage({ agent, onEdit, onMap }: { agent: TeamAgent; onEdit(): void; onMap(): void }) {
  return (
    <>
      <PageTitle>{agent.name}</PageTitle>
      <About>{agent.description ?? 'An agent of this team.'}</About>
      <dl className="k-facts">
        <dt>Runs on</dt>
        <dd>{[agent.runsOn, agent.model, agent.effort].filter(Boolean).join(' · ')}</dd>
        <dt>May</dt>
        <dd>{agent.access ? ACCESS[agent.access] : agent.readOnly ? ACCESS.read : "As Relay's own setting says"}</dd>
        {agent.fallbacks.length ? (
          <>
            <dt>When its allowance runs low</dt>
            <dd>{agent.fallbacks.join(', ')}</dd>
          </>
        ) : null}
      </dl>
      <div className="k-line">
        <Button variant="primary" onClick={onEdit}>
          Edit this agent
        </Button>
        <Button onClick={onMap}>Show on the team map</Button>
      </div>
    </>
  );
}

const listed = (title: string, items: string[], none: string) => (
  <section>
    <div className="k-label">
      <span>{title}</span>
      <b>{items.length || ''}</b>
    </div>
    {items.map((item) => (
      <div key={item} className="rl-task">
        <span>{item}</span>
      </div>
    ))}
    {!items.length ? <p className="k-empty">{none}</p> : null}
  </section>
);

/** Beside an agent: what it is working on now, who it hands work to, and what it knows. */
export function AgentSide({ agent, working }: { agent: TeamAgent; working: string[] }) {
  return (
    <>
      {listed('Working on', working, 'Nothing right now.')}
      {listed('Hands work to', agent.handoffs, 'Nobody.')}
      {listed('Knows', agent.knowledge, 'No topic of its own.')}
    </>
  );
}

/** Beside a knowledge topic: who it is given to, how much it is used, and where it is kept. */
export function TopicSide({ topic }: { topic: KnowledgeTopic }) {
  return (
    <>
      {listed('Given to', topic.everyone ? ['Every agent'] : topic.owners, 'Agents whose task touches what it covers.')}
      {listed('Used', [`${topic.given} time${topic.given === 1 ? '' : 's'}`, `${topic.files} file${topic.files === 1 ? '' : 's'}`], '')}
      {listed('Kept in', [topic.scope === 'project' ? 'This project' : 'Every project'], '')}
      {listed('Covers', topic.covers, 'No paths named.')}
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
      {!topics.length ? <p className="k-empty">No knowledge yet. A topic is what agents are told about a part of the project.</p> : null}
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
        <div key={proposal.id} className="k-box">
          <b>{proposal.kind === 'note' ? `A note for ${proposal.topic}` : `A new topic: ${proposal.title}`}</b>
          <span className="rl-muted">
            {proposal.text} · suggested by {proposal.agent}
          </span>
          <div className="k-line">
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
      <PageTitle>{topic.title}</PageTitle>
      <About>{topicLine(topic)}</About>
      <dl className="k-facts">
        {topic.description ? (
          <>
            <dt>What it covers</dt>
            <dd>{topic.description}</dd>
          </>
        ) : null}
        <dt>Where it stands</dt>
        <dd>{topic.toCheck.length ? topic.toCheck.map((issue) => issue.text).join(' ') : `Up to date${topic.verified ? `, checked ${topic.verified}` : ''}.`}</dd>
      </dl>
      <div className="k-line">
        <Button variant="primary" onClick={onOpen}>
          Read and edit it
        </Button>
        <Button onClick={onCheck}>Quick check</Button>
        <Button onClick={onResearch}>Research it</Button>
      </div>
    </>
  );
}

/** Settings: how Relay sits in the window, what is left to set up in this project, what Relay noticed about itself, then the rest. */
export function SettingsSection({ bridge, setup, health, onSetupFix, onSetupHide, onCopyHealth, onClearHealth, onAgent, onTopic, known }: { bridge: Bridge; setup: ProjectSetup | undefined; health: HealthReport | undefined; onSetupFix(id: string): void; onSetupHide(): void; onCopyHealth(): void; onClearHealth(): void; /** An agent or a topic picked in its tab: opened in its own section. */ onAgent?(name: string): void; onTopic?(name: string): void; /** The agents and topics that have a page of their own to open. */ known?: { agents: string[]; topics: string[] } }) {
  const [openFull, setOpenFull] = useState<boolean | undefined>();
  const [review, setReview] = useState<'required' | 'off' | undefined>();
  const [outcome, setOutcome] = useState<'never' | 'slice' | 'milestone' | undefined>();
  useEffect(() => {
    void bridge.host('host.window.get', {}).then((answer) => answer.ok && (setOpenFull(answer.value.openFull), setReview(answer.value.planReview), setOutcome(answer.value.outcomeReview)));
  }, [bridge]);
  const chooseReview = (value: 'required' | 'off') => (setReview(value), void bridge.host('host.plan.setReview', { review: value }));
  const chooseOutcome = (value: 'never' | 'slice' | 'milestone') => (setOutcome(value), void bridge.host('host.plan.setOutcomeReview', { review: value }));
  const choose = (value: boolean) => (setOpenFull(value), void bridge.host('host.window.setOpenFull', { openFull: value }));
  const todo = setup?.root ? setup.items.filter((item) => item.state === 'todo') : [];
  const [tab, setTab] = useState<SettingsTab>('general');
  // What the tables are made from: read when its tab is opened, and again as things change
  const data = useQuery(
    bridge,
    async () => {
      const [answers, agents, packs, worktrees, usage] = await Promise.all([bridge.request('answers.list', {}), bridge.request('agents.list', {}), bridge.request('knowledge.list', {}), bridge.request('worktrees.list', {}), bridge.request('usage.get', {})]);
      return { answers: answers.ok ? answers.value : [], agents: agents.ok ? agents.value : [], packs: packs.ok ? packs.value : [], worktrees: worktrees.ok ? worktrees.value.filter((worktree) => worktree.state !== 'removed') : [], usage: usage.ok ? usage.value.limits : [] };
    },
    { tables: 'all' },
  ).value;
  const noted = todo.length + (health?.now.length ?? 0);
  return (
    <>
      <PageTitle>Settings</PageTitle>
      <div className="k-tabs" role="tablist">
        {SETTINGS_TABS.map(([id, label]) => (
          <button type="button" key={id} role="tab" className="k-tab" aria-selected={tab === id} onClick={() => setTab(id)}>
            {label}
            {id === 'general' && noted ? <span className="k-tab-n">{noted}</span> : null}
          </button>
        ))}
      </div>
      {tab === 'general' ? (
        <div className="k-stack rl-narrowcol">
          <div className="k-label">
            <span>Window</span>
          </div>
          <div role="radiogroup" aria-label="How Relay opens" className="k-stack">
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
          {todo.length ? (
            <>
              <div className="k-label">
                <span>Left to set up in this project</span>
                <b>{todo.length}</b>
              </div>
              {todo.map((item) => (
                <div key={item.id} className="k-box">
                  <b>{item.title}</b>
                  <span className="rl-muted">{item.detail}</span>
                  <div className="k-line">
                    {item.actions.slice(0, 2).map((action, index) => (
                      <Button key={action.id} variant={index === 0 ? 'primary' : 'secondary'} onClick={() => onSetupFix(action.id)}>
                        {action.label}
                      </Button>
                    ))}
                  </div>
                </div>
              ))}
              {!setup?.hidden ? (
                <div className="k-line">
                  <Button variant="link" onClick={onSetupHide}>
                    Not now: stop counting these
                  </Button>
                </div>
              ) : null}
            </>
          ) : null}
          {health?.now.length ? (
            <>
              <div className="k-label">
                <span>Relay noticed about itself</span>
                <b>{health.now.length}</b>
              </div>
              {health.now.map((finding) => (
                <div key={`${finding.kind}:${finding.ids.join(',')}`} className={`k-box${finding.severity === 'problem' ? ' k-box-bad' : ''}`}>
                  <b>{finding.what}</b>
                  <span className="rl-muted">
                    {finding.count > 1 ? `${finding.count} times · ` : ''}
                    {finding.ids.join(', ')} · kept on this computer only
                  </span>
                </div>
              ))}
              <div className="k-line">
                <Button onClick={onCopyHealth}>Copy report</Button>
                <Button variant="link" onClick={onClearHealth}>
                  Dismiss
                </Button>
              </div>
            </>
          ) : null}
        </div>
      ) : null}
      {tab === 'approvals' ? (
        <div className="k-stack rl-narrowcol">
          <div className="k-label">
            <span>Do you agree each plan?</span>
          </div>
          <div role="radiogroup" aria-label="Whether you agree each slice's plan before it is built" className="k-stack">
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
          <div className="k-label">
            <span>When do you approve?</span>
          </div>
          <div role="radiogroup" aria-label="When you review an outcome yourself before it is merged" className="k-stack">
            {(
              [
                ['never', 'Auto', "Nothing waits for you. A slice is merged by itself once Relay's reviewers approve it, and a finished milestone is merged into your branch by itself."],
                ['slice', 'Each slice and each milestone', 'Each slice waits for you once the reviewers approve it: you approve its outcome from the evidence, or ask for changes. The finished milestone then waits for you again before it is merged into your branch. You are not asked to read code.'],
                ['milestone', 'Each milestone', 'Slices are merged into their milestone by themselves. Only the finished milestone waits for you, before it is merged into your branch.'],
              ] as const
            ).map(([value, title, detail]) => (
              <button type="button" key={value} className="rl-opt" role="radio" aria-checked={outcome === value} onClick={() => chooseOutcome(value)}>
                <span className="rl-radio" aria-hidden="true" />
                <b>{title}</b>
                <span className="rl-d">{detail}</span>
              </button>
            ))}
          </div>
          <div className="k-label">
            <span>Things you have allowed</span>
            <b>{data?.answers.length || ''}</b>
          </div>
          <p className="rl-muted">Allowed once for this workspace, so Relay does not ask each time. Remove one and it asks again next time.</p>
          {data?.answers.length ? (
            <div className="rl-rows">
              {data.answers.map((answer) => (
                <div key={answer.key} className="rl-rowline">
                  <span className="k-grow">{answer.label}</span>
                  <span className="k-chip k-chip-quiet">{answer.value === 'allow' ? 'Allowed' : answer.value}</span>
                  <Button variant="link" onClick={() => void bridge.request('answers.remove', { key: answer.key })}>
                    Remove
                  </Button>
                </div>
              ))}
            </div>
          ) : (
            <p className="k-empty">Nothing yet.</p>
          )}
        </div>
      ) : null}
      {tab === 'usage' ? <UsageTable limits={data?.usage} now={Date.now()} onRead={() => void bridge.request('usage.refresh', {})} /> : null}
      {tab === 'agents' ? (
        <div className="k-stack rl-narrowcol">
          <p className="rl-muted">Who is on the team and what each runs on. Pick one to open it in Agents, where it is read and edited.</p>
          <div className="rl-rows">
            {(data?.agents ?? []).map((agent) => {
              const inside = (
                <>
                  <Num round>{agent.name.charAt(0).toUpperCase()}</Num>
                  <span className="k-grow rl-rowtext">
                    <b>{agent.name}</b>
                    <span className="rl-muted">{agent.description || 'No description.'}</span>
                  </span>
                  <span className="k-chip k-chip-quiet">{agent.runnerKind}</span>
                </>
              );
              // (one of the team has a page to open; an AI tool listed as itself has none)
              return onAgent && known?.agents.includes(agent.name) ? (
                <button type="button" key={agent.name} className="rl-rowline rl-rowline-top rl-rowline-pick" title={`Open ${agent.name}`} onClick={() => onAgent(agent.name)}>
                  {inside}
                </button>
              ) : (
                <div key={agent.name} className="rl-rowline rl-rowline-top">
                  {inside}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
      {tab === 'knowledge' ? (
        <div className="k-stack rl-narrowcol">
          <p className="rl-muted">What agents are given to read about this project, by topic. Pick one to open it in Knowledge, where it is read, checked and edited.</p>
          {data?.packs.length ? (
            <div className="rl-rows">
              {data.packs.map((pack) => {
                const inside = (
                  <>
                    <span className="k-grow rl-rowtext">
                      <b>{pack.name}</b>
                      <span className="rl-muted">{pack.summary}</span>
                    </span>
                    <span className="k-chip k-chip-quiet" title={`${pack.characters.toLocaleString()} characters`}>{sizeOf(pack.characters)}</span>
                  </>
                );
                return onTopic && known?.topics.includes(pack.name) ? (
                  <button type="button" key={pack.name} className="rl-rowline rl-rowline-top rl-rowline-pick" title={`Open ${pack.name}`} onClick={() => onTopic(pack.name)}>
                    {inside}
                  </button>
                ) : (
                  <div key={pack.name} className="rl-rowline rl-rowline-top">
                    {inside}
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="k-empty">This project has no knowledge yet, or no chat has been started.</p>
          )}
        </div>
      ) : null}
      {tab === 'worktrees' ? (
        <div className="k-stack rl-narrowcol">
          <p className="rl-muted">Each slice and each milestone is built in a folder of its own, on its own branch, so nothing touches your project until it is merged. They are removed by themselves once merged; what is left over is on the Git page.</p>
          {data?.worktrees.length ? (
            <div className="rl-rows">
              {data.worktrees.map((worktree) => (
                <div key={worktree.id} className="rl-rowline rl-rowline-top">
                  <span className="k-grow rl-rowtext">
                    <b>
                      <code>{worktree.branch}</code>
                    </b>
                    <span className="rl-muted rl-path">{worktree.path}</span>
                  </span>
                  <span className={`k-chip ${worktree.state === 'ready' ? 'k-chip-work' : 'k-chip-quiet'}`}>{worktree.state === 'ready' ? 'In use' : worktree.state}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="k-empty">None: nothing is being built.</p>
          )}
        </div>
      ) : null}
    </>
  );
}

type SettingsTab = 'general' | 'approvals' | 'usage' | 'agents' | 'knowledge' | 'worktrees';
const SETTINGS_TABS: [SettingsTab, string][] = [['general', 'General'], ['approvals', 'Approvals'], ['usage', 'Usage'], ['agents', 'Agents'], ['knowledge', 'Knowledge'], ['worktrees', 'Worktrees']];

/** A size a person can weigh: "4.6k characters". */
const sizeOf = (characters: number) => `${characters >= 1000 ? `${(characters / 1000).toFixed(1)}k` : characters} characters`;

/** How long until a moment, in a few words: "in 3h 20m", "in 6 days", "now". */
export function untilOf(at: number, now: number): string {
  const minutes = Math.round((at - now) / 60_000);
  if (minutes <= 0) {
    return 'now';
  }
  if (minutes < 60) {
    return `in ${minutes}m`;
  }
  if (minutes < 48 * 60) {
    return `in ${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`;
  }
  return `in ${Math.round(minutes / (24 * 60))} days`;
}

/** Usage, one card per AI tool: each of its limits as a bar, how much is used, and when it starts again. */
export function UsageTable({ limits, now, onRead }: { limits: { runnerKind: string; label: string; usedPercent: number; resetsAt?: number | null }[] | undefined; now: number; onRead(): void }) {
  const tools = [...new Set((limits ?? []).map((limit) => limit.runnerKind))];
  return (
    <div className="k-stack rl-narrowcol">
      <p className="rl-muted">How much of each AI tool's allowance is used, as the tool itself reports it. Amber from 75%, red from 90%. The Usage page, on the left, has more.</p>
      {tools.map((tool) => (
        <section key={tool} className="k-box rl-usage">
          <b className="rl-usage-tool">{tool}</b>
          {(limits ?? [])
            .filter((limit) => limit.runnerKind === tool)
            .map((limit) => {
              const used = Math.max(0, Math.min(100, Math.round(limit.usedPercent)));
              return (
                <div key={limit.label} className={`rl-meter${used >= 90 ? ' rl-meter-bad' : used >= 75 ? ' rl-meter-warn' : ''}`}>
                  <span className="rl-meter-name">{limit.label}</span>
                  <span className="rl-meter-n">{used}%</span>
                  <span className="rl-track" role="img" aria-label={`${used}% used`}>
                    <i style={{ width: `${used}%` }} />
                  </span>
                  <span className="rl-meter-when">{limit.resetsAt ? `Starts again ${untilOf(limit.resetsAt, now)} · ${new Date(limit.resetsAt).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}` : 'No reset time given'}</span>
                </div>
              );
            })}
        </section>
      ))}
      {!tools.length ? <p className="k-empty">Nothing heard yet. Usage appears after an agent has replied once.</p> : null}
      <div className="k-line">
        <Button onClick={onRead}>Read usage again now</Button>
      </div>
    </div>
  );
}

/**
 * A milestone's own page: what it is for, its branch and how far it is, the one step when something is
 * asked of the owner (plan its slices, commit first, retry), and its slices, each opening in its place.
 */
export function MilestonePage({ milestone, entries, actions, more, onSlice, now }: { milestone: PlanMilestone; entries: SliceEntry[]; actions: Pick<PlanActions, 'planMilestone' | 'openChat' | 'build'>; more: RoadmapActions; onSlice(specPath: string): void; now: number }) {
  const record = milestone.record;
  const done = entries.filter((entry) => entry.phase === 'done').length;
  const into = record?.baseBranch ?? 'your branch';
  const commitFirst = /^commit first\b/i.test(record?.reason ?? '');
  // (what can be started now, here as well as on its row in the list)
  const ready = entries.filter((entry) => milestone.ready.includes(entry.slice.specPath) && entry.phase === 'plan');
  return (
    <>
      <PageTitle>{milestone.title}</PageTitle>
      <ActionBar>
        <Menu items={[more.deleteMilestone && record?.state !== 'merging' && { label: 'Delete', danger: true, title: 'Removes it from the roadmap with its slice plans, after asking once', run: () => more.deleteMilestone?.(milestone.id) }]} />
      </ActionBar>
      <About chip={<span className={`k-chip k-chip-lg k-chip-accent${record?.state === 'failed' ? (commitFirst ? ' k-chip-needs' : ' k-chip-bad') : record?.state === 'done' ? ' k-chip-done' : ''}`}>{record?.state === 'done' ? 'Merged' : record?.state === 'merging' ? 'Merging' : record?.state === 'failed' ? (commitFirst ? 'Commit first' : 'Not merged') : milestone.status}</span>} where={record ? <code className="k-code">{record.branch}</code> : null}>
        {milestone.summary[0] ?? milestone.hint}
      </About>
      {entries.length ? (
        <div>
          <div className="k-label">Slices done</div>
          <div className="rl-bar">
            <span>
              {done} / {entries.length}
            </span>
            <div className="rl-track" role="img" aria-label={`${done} of ${entries.length} done`}>
              <i style={{ width: `${Math.round((done / entries.length) * 100)}%` }} />
            </div>
          </div>
        </div>
      ) : null}
      {!entries.length ? (
        <section className="k-box">
          <h3>{milestone.planning ? 'Being broken into slices now' : 'Not broken into slices yet'}</h3>
          <p className="rl-muted">Lead and the Architect write its slices, each with what it is for and its checks. They appear here by themselves; nothing is built until you agree a slice and start it.</p>
          <div className="k-line">
            {milestone.planning ? (
              <Button onClick={() => actions.openChat(milestone.planning as string)}>Open its chat</Button>
            ) : milestone.canPlan ? (
              <Button variant="primary" onClick={() => actions.planMilestone(milestone.id, milestone.title)}>
                Plan its slices
              </Button>
            ) : null}
          </div>
        </section>
      ) : record?.state === 'awaiting' ? (
        <>
          <h2 className="rl-s">Waiting on you</h2>
          <ReviewCard title="Does the milestone do what you asked?" approve="Approve the milestone" onApprove={() => more.approveMilestone?.(milestone.id)} onChanges={(text) => more.milestoneChanges?.(milestone.id, milestone.title, text)} sendTo="Lead">
            <p className="rl-muted">
              Every slice is done and merged into <code>{record.branch}</code>. Approving merges the milestone into <code>{into}</code> by itself, once it is brought up to date with it and the tests pass. Asking for changes has Lead plan them as new slices of this milestone. Each slice below has its own evidence; run the product from this milestone to try it.
            </p>
          </ReviewCard>
        </>
      ) : record?.state === 'failed' ? (
        <>
          <h2 className="rl-s">Waiting on you</h2>
          <FailureCard
            reason={record.reason ?? 'it could not be merged'}
            failure={record.failure ?? (commitFirst ? { owner: 'commit', branch: null, again: '', output: null, tried: [] } : null)}
            onAgain={() => more.retryMilestone(milestone.id)}
            onFix={more.fixMilestone ? () => more.fixMilestone?.(milestone.id) : undefined}
            onSettle={more.settleMilestone ? (action) => more.settleMilestone?.(milestone.id, action) : undefined}
            onCommit={{ label: 'Commit and carry on', title: 'Asks for a commit message, commits your uncommitted changes with it, and the merge carries on by itself', run: more.commitFirst }}
          >
            <p className="rl-muted">
              Every slice is done, but the milestone is not merged into <code>{into}</code> yet.
            </p>
          </FailureCard>
        </>
      ) : (
        <section className="k-box">
          <div className="k-line">
            {record?.state === 'done' ? <Dot of="ok" /> : record?.state === 'merging' ? <span className="k-spin" aria-hidden="true" /> : <Dot of="no" />}
            <b>
              {record?.state === 'done' ? (
                <>
                  Merged into <code>{into}</code>
                  {record.mergeCommit ? (
                    <>
                      {' '}
                      as <code>{record.mergeCommit}</code>
                    </>
                  ) : null}
                  .
                </>
              ) : record?.state === 'merging' ? (
                <>
                  Being merged into <code>{into}</code>: brought up to date with it and tested first.
                </>
              ) : (
                done === entries.length ? (
                  <>
                    Every slice is done. It is merged into <code>{into}</code> by itself, once it is brought up to date with it and the tests pass on the whole of it.
                  </>
                ) : (
                  <>
                    When all {entries.length} are done and the tests pass, it is merged into <code>{into}</code> by itself.
                  </>
                )
              )}
            </b>
          </div>
        </section>
      )}
      {ready.length ? (
        <section className="k-box">
          <h3>{ready.length === 1 ? 'One slice can be built now' : `${ready.length} slices can be built now`}</h3>
          <p className="rl-muted">Its plan is agreed and nothing it waits for is still to come. Each is built on its own branch, tested, reviewed and merged into this milestone by itself.</p>
          <div className="rl-answers">
            {ready.map((entry, index) => (
              <Button key={entry.slice.specPath} variant={index === 0 ? 'primary' : 'secondary'} size="lg" onClick={() => actions.build(entry.slice.specPath, false)}>
                Build {entry.n} {entry.slice.title}
              </Button>
            ))}
          </div>
        </section>
      ) : null}
      {entries.length ? (
        <>
          <h2 className="rl-s">Its slices</h2>
          <div className="k-stack">
            {entries.map((entry) => (
              <SliceItem key={entry.slice.specPath} entry={entry} onPick={onSlice} now={now} />
            ))}
          </div>
        </>
      ) : null}
    </>
  );
}

/** A file, shown inside Relay: a slice's plan, a receipt, a file an agent names. A file it links to opens the same way. */
export function FileView({ bridge, path, cwd, sessionId, line, onFile }: { bridge: Bridge; path: string; cwd?: string; sessionId?: string; line?: number; onFile(path: string, from: { cwd?: string; line?: number; sessionId?: string }): void }) {
  const found = useQuery(bridge, async () => {
    const answer = await bridge.host('host.viewer.inRelay', { path, ...(cwd ? { cwd } : {}), ...(sessionId ? { sessionId } : {}) });
    return answer.ok ? answer.value : null;
  }, { key: [path, cwd, sessionId] }).value;
  if (found === undefined) {
    return <p className="rl-muted rl-mid">Opening {path}…</p>;
  }
  if (found === null) {
    return <p className="rl-muted rl-mid">{path} could not be opened.</p>;
  }
  if (found.external) {
    return <p className="rl-muted rl-mid">{path} is a web page: it is shown live, in a tab of its own.</p>;
  }
  return (
    <div className="rl-embed rl-embed-fill">
      <Viewer bridge={bridge} file={found.file} src={found.src} line={line} sessionId={sessionId} pdfWorker={found.pdfWorker} onFile={onFile} />
    </div>
  );
}

/** What starting the product printed, read again every few seconds while it is looked at. */
export function LogView({ bridge }: { bridge: Bridge }) {
  const log = useQuery(bridge, async () => {
    const answer = await bridge.host('host.run.logText', {});
    return answer.ok ? answer.value.log : undefined;
  }, { tables: ['product_runs'], everyMs: 2000 }).value;
  return (
    <>
      <PageTitle>The log of the running product</PageTitle>
      <pre className="rl-log">{log ?? 'Reading it…'}</pre>
    </>
  );
}

/**
 * Git: the project's branches as a picture (main, each milestone's branch, each slice's, and where they
 * merged), what was left behind for the owner to decide, then everything Relay did, folded.
 */
export function GitSection({ bridge, git, act, now, selected, onPick, onCommits }: { bridge: Bridge; git: GitActivityView | undefined; act: GitActions; now: number; selected?: string; onPick?(hash: string): void; onCommits?(commits: GitCommit[]): void }) {
  return (
    <>
      <PageTitle>Git</PageTitle>
      <About>{git?.branch ? `Your branch is ${git.branch}. Relay never commits your own work, and never pushes.` : 'Relay never commits your own work, and never pushes.'}</About>
      {!git ? (
        <p className="rl-muted">Loading…</p>
      ) : !git.repoRoot ? (
        <p className="rl-muted">This project is not in git, so Relay does nothing with git here.</p>
      ) : (
        <>
          {git.leftovers.length ? <div className="rl-subject">{leftBehind(git, act)}</div> : null}
          <h2 className="rl-s">Branches</h2>
          <p className="rl-muted">Click a commit to see what it changed.</p>
          <GitGraph bridge={bridge} now={now} selected={selected} onPick={onPick} onCommits={onCommits} />
          <details className="k-fold">
            <summary>Everything Relay did with git, step by step</summary>
            <div className="rl-subject">{gitLog(git, now)}</div>
          </details>
        </>
      )}
    </>
  );
}

/** A path as git writes a move ("a/{old => new}/b", or "old => new"): where the file is now, and where it was. */
export function movedFrom(path: string): { path: string; from?: string } {
  const braced = /^(.*)\{(.*) => (.*)\}(.*)$/.exec(path);
  const tidy = (text: string) => text.replace(/\/\/+/g, '/');
  if (braced) {
    return { path: tidy(`${braced[1]}${braced[3]}${braced[4]}`), from: tidy(`${braced[1]}${braced[2]}${braced[4]}`) };
  }
  const plain = /^(.+) => (.+)$/.exec(path);
  return plain ? { path: plain[2], from: plain[1] } : { path };
}

/**
 * Beside the picture of the branches: what the commit that was clicked changed, file by file, and the
 * slice or milestone it belongs to, one click away.
 */
export function CommitSide({ bridge, hash, owner, now }: { bridge: Bridge; hash: string; owner?: { label: string; open(): void }; now: number }) {
  const detail = useQuery(bridge, async () => {
    const answer = await bridge.host('host.git.commit', { hash });
    return answer.ok ? answer.value : null;
  }, { key: [hash] }).value;
  if (detail === undefined) {
    return (
      <section>
        <p className="k-empty">Reading it…</p>
      </section>
    );
  }
  if (detail === null) {
    return (
      <section>
        <p className="k-empty">This commit could not be read.</p>
      </section>
    );
  }
  const added = detail.files.reduce((sum, file) => sum + (file.added ?? 0), 0);
  const removed = detail.files.reduce((sum, file) => sum + (file.removed ?? 0), 0);
  return (
    <>
      <section>
        <Label end={agoOf(detail.at, now)}>{detail.merge ? 'A merge' : 'A commit'}</Label>
        <b className="rl-commit-subject">{detail.subject}</b>
        <Line>
          <Code>{detail.hash.slice(0, 7)}</Code>
        </Line>
        {detail.body ? <p className="rl-commit-body">{detail.body}</p> : null}
        {owner ? (
          <Line>
            <Button to onClick={owner.open}>
              {owner.label}
            </Button>
          </Line>
        ) : null}
      </section>
      <section>
        {/* (lines added and taken away are green and red, here as everywhere) */}
        <Label end={detail.files.length ? <Delta added={added} removed={removed} /> : undefined}>
          {detail.merge ? 'What it brought in' : 'What it changed'}
          {detail.files.length ? ` · ${detail.files.length} file${detail.files.length === 1 ? '' : 's'}` : ''}
        </Label>
        {detail.files.length ? (
          <Panel title="Files" open>
            {detail.files.slice(0, 60).map((file) => {
              const where = movedFrom(file.path);
              return <FileRow key={file.path} path={where.path} from={where.from} added={file.added ?? 0} removed={file.removed ?? 0} />;
            })}
          </Panel>
        ) : null}
        {detail.files.length > 60 ? <p className="k-empty">and {detail.files.length - 60} more</p> : null}
        {!detail.files.length ? <p className="k-empty">No file was changed by it.</p> : null}
      </section>
    </>
  );
}
