import { useEffect, useState } from 'react';
import type { KnowledgeMap, KnowledgeTopic } from '../../../src/shared/contracts/knowledge';
import type { Proposal } from '../../../src/shared/contracts/runtimeApi';
import type { Bridge } from '../bridge';
import { Icon, RelayMark, elapsed, useNow } from '../ui';

const tokens = (count: number) => (count >= 1000 ? `${(count / 1000).toFixed(count >= 10_000 ? 0 : 1)}k` : String(count));
const day = (at: number) => new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

export interface TopicActions {
  openChat(sessionId: string): void;
  /** Starts a quick check or deep research of a topic now. */
  refresh(name: string, kind: 'quick' | 'deep'): void;
  open(name: string): void;
  everyone(name: string, on: boolean): void;
}

/** One topic: a line until opened; then what it covers, who owns it, what needs checking and how much use it gets. */
export function TopicCard({ topic, actions, open = false, checking = false, now = 0 }: { topic: KnowledgeTopic; actions: TopicActions; open?: boolean; checking?: boolean; now?: number }) {
  const count = topic.toCheck.length;
  const running = topic.upkeep.state === 'running';
  const what = topic.upkeep.kind === 'deep' ? 'Being researched' : 'Being checked';
  return (
    <details className={`sub topic${count ? ' needs' : ''}`} open={open}>
      <summary>
        <Icon name="book" />
        <span className="sub-name" title={topic.description ?? topic.title}>
          {topic.title}
        </span>
        {topic.everyone ? (
          <span className="work-pill" title="Its essentials are given to every agent">
            everyone
          </span>
        ) : null}
        {topic.scope === 'shared' ? (
          <span className="work-pill" title="Shared by all your projects">
            shared
          </span>
        ) : null}
        <span className="spacer" />
        {running ? (
          <span className="pill tone-working" title={topic.upkeep.kind === 'deep' ? 'An agent is researching this topic and rewriting it' : 'An agent is confirming what was flagged'}>
            <RelayMark /> {what}
            {topic.upkeep.since && now ? ` · ${elapsed(topic.upkeep.since, now)}` : ''}
          </span>
        ) : checking ? (
          <span className="pill tone-working" title="Relay is looking for files this topic points to that are gone or changed. No AI is used.">
            <RelayMark /> Checking
          </span>
        ) : topic.upkeep.state === 'waiting' ? (
          <span className="pill tone-idle" title={topic.upkeep.why}>
            {topic.upkeep.kind === 'deep' ? 'Waiting for deep research' : 'Quick check waiting'}
          </span>
        ) : null}
        <span className={`pill tone-${count ? 'waiting' : 'done'}`}>{count ? `${count} to check` : 'Up to date'}</span>
      </summary>
      <div className="sub-body">
        {topic.description ? <div className="sub-note spaced">{topic.description}</div> : null}
        {count ? (
          <div className="sub-section">
            <div className="sub-label">To check</div>
            {topic.toCheck.map((item, index) => (
              <div key={index} className="team-check">
                <Icon name="warning" /> {item.text}
              </div>
            ))}
          </div>
        ) : null}
        <div className="sub-section">
          <div className="sub-label">What it is</div>
          <div className="sub-note">
            {topic.files} file{topic.files === 1 ? '' : 's'}, about {tokens(topic.tokens)} tokens in full{topic.verified ? `. Last confirmed correct on ${topic.verified}` : ''}.
          </div>
          {topic.covers.length ? (
            <div className="tags spaced">
              {topic.covers.map((covered) => (
                <span key={covered} className="tag" title="A task that names a file under this path starts with this topic">
                  {covered}
                </span>
              ))}
            </div>
          ) : (
            <div className="sub-note">It names no part of the project, so it is only given when a task or an agent names it. Add paths under "include:" on its front page to have it given automatically.</div>
          )}
        </div>
        <div className="sub-section">
          <div className="sub-label">Whose it is</div>
          {topic.owners.length ? (
            <div className="tags">
              {topic.owners.map((owner) => (
                <span key={owner} className="tag">
                  {owner}
                </span>
              ))}
            </div>
          ) : (
            <div className="sub-note">{topic.everyone ? 'Every agent gets its essentials.' : 'No agent has it as its own. Tick it under "What it knows" on an agent to make that agent start with it.'}</div>
          )}
        </div>
        <div className="sub-section">
          <div className="sub-label">Use</div>
          <div className="sub-note">
            {topic.given
              ? `Given to agents ${topic.given} time${topic.given === 1 ? '' : 's'} (about ${tokens(topic.tokensGiven)} tokens)${topic.saved ? `, and left out ${topic.saved} time${topic.saved === 1 ? '' : 's'} because the agent already had it` : ''}${topic.lastGivenAt ? `. Last on ${day(topic.lastGivenAt)}` : ''}.`
              : 'Not given to any agent yet.'}
          </div>
        </div>
        {running ? (
          <div className="upkeep-now">
            <RelayMark />
            <span>
              {topic.upkeep.kind === 'deep' ? 'An agent is researching this topic and rewriting it.' : 'An agent is confirming what was flagged.'}
              {topic.upkeep.since && now ? ` Started ${elapsed(topic.upkeep.since, now)} ago.` : ''} Its edits are yours to keep or undo when it finishes.
            </span>
            {topic.upkeep.sessionId ? (
              <button type="button" className="link" onClick={() => actions.openChat(topic.upkeep.sessionId as string)}>
                Open its chat
              </button>
            ) : null}
          </div>
        ) : null}
        {topic.upkeep.state === 'waiting' ? (
          <div className="sub-note spaced">
            {topic.upkeep.kind === 'deep' ? 'Waiting for deep research' : 'A quick check is waiting'}, because {topic.upkeep.why}. Relay starts it by itself when no agent is busy{topic.upkeep.kind === 'deep' ? ', within its daily limit' : ''}; or start it now below.
          </div>
        ) : null}
        <div className="sub-actions">
          {topic.scope === 'project' ? (
            <>
              <button type="button" className="btn sm" disabled={topic.upkeep.state === 'running'} title="An agent confirms or corrects what is flagged, on a fast model. A few minutes." onClick={() => actions.refresh(topic.name, 'quick')}>
                <Icon name="zap" /> Quick check
              </button>
              <button type="button" className="btn sm" disabled={topic.upkeep.state === 'running'} title="An agent reads the code this topic covers and rewrites the topic properly, on a strong model. Takes longer and uses more of your allowance." onClick={() => actions.refresh(topic.name, 'deep')}>
                <Icon name="telescope" /> Research in depth
              </button>
            </>
          ) : null}
          <button type="button" className="btn sm primary" title="Change what it covers, when agents get it and how it is kept right; and open its files" onClick={() => actions.open(topic.name)}>
            <Icon name="edit" /> Edit
          </button>
          <button type="button" className="btn sm" title={topic.everyone ? 'Stop giving its essentials to every agent' : 'Give its essentials to every agent, whatever their task'} onClick={() => actions.everyone(topic.name, !topic.everyone)}>
            <Icon name={topic.everyone ? 'circle-slash' : 'broadcast'} /> {topic.everyone ? 'Not for everyone' : 'Give to everyone'}
          </button>
        </div>
      </div>
    </details>
  );
}

/** How the topics stand, in a sentence that reads right for one topic or many. */
export function summaryLine(total: number, stale: number): string {
  if (total === 1) {
    return stale ? 'Your topic needs a look.' : 'Your topic is up to date.';
  }
  if (!stale) {
    return total === 2 ? 'Both topics are up to date.' : `All ${total} topics are up to date.`;
  }
  return stale === total ? (total === 2 ? 'Both topics need a look.' : `All ${total} topics need a look.`) : `${stale} of ${total} topics need${stale === 1 ? 's' : ''} a look.`;
}

/** The topics, those that need a look first, and what the map says overall. */
/** What agents suggest be added to the project's knowledge. Nothing is written until one is accepted. */
export function ToApprove({ proposals, onResolve }: { proposals: Proposal[]; onResolve(id: string, accept: boolean): void }) {
  if (!proposals.length) {
    return null;
  }
  return (
    <section className="dz dz-action" aria-label="To approve">
      <div className="dz-head">
        <h2>
          To approve <span className="count">{proposals.length}</span>
        </h2>
      </div>
      {proposals.map((proposal) => (
        <div key={proposal.id} className="proposal">
          <div className="proposal-head">
            <Icon name={proposal.kind === 'note' ? 'note' : 'new-folder'} />
            <span>
              <b>{proposal.agent}</b> suggests {proposal.kind === 'note' ? <>a note for <b>{proposal.topic}</b></> : <>a new topic, <b>{proposal.title}</b></>}
            </span>
          </div>
          <div className="proposal-text">{proposal.text}</div>
          {proposal.why ? <div className="hint">Why: {proposal.why}</div> : null}
          <div className="sub-actions">
            <button type="button" className="btn sm primary" title={proposal.kind === 'note' ? "Adds it to the topic's notes" : 'Creates the topic, ready to be written'} onClick={() => onResolve(proposal.id, true)}>
              <Icon name="check" /> Accept
            </button>
            <button type="button" className="btn sm" title="Nothing is written" onClick={() => onResolve(proposal.id, false)}>
              <Icon name="close" /> Reject
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}

const MODE: Record<KnowledgeMap['mode'], string> = {
  automatic: 'Relay keeps topics up to date by itself.',
  ask: 'Relay asks before an agent updates a topic.',
  off: 'Relay only reports what is out of date; nothing is updated by itself.',
};

/** How upkeep is set to run, in two lines, with the way to change it. */
export function UpkeepSettings({ map, onChange }: { map: KnowledgeMap; onChange(): void }) {
  return (
    <div className="knowledge-how">
      <div>
        <Icon name="sync" /> {MODE[map.mode]}
      </div>
      {map.runsOn.quick || map.runsOn.deep ? (
        <div className="hint">
          Quick checks run on {map.runsOn.quick || 'the agent\'s own model'}. Deep research runs on {map.runsOn.deep || 'the agent\'s own model'}.
        </div>
      ) : null}
      <button type="button" className="link" onClick={onChange}>
        Change
      </button>
    </div>
  );
}

export function KnowledgeList({ map, filter, actions, now = 0 }: { map: KnowledgeMap; filter: string; actions: TopicActions; now?: number }) {
  const wanted = filter.trim().toLowerCase();
  const topics = map.topics
    .filter((topic) => !wanted || `${topic.name} ${topic.title} ${topic.description ?? ''} ${topic.owners.join(' ')} ${topic.covers.join(' ')}`.toLowerCase().includes(wanted))
    .sort((a, b) => b.toCheck.length - a.toCheck.length || a.title.localeCompare(b.title));
  const stale = map.topics.filter((topic) => topic.toCheck.length).length;
  const busy = map.topics.filter((topic) => topic.upkeep.state === 'running');
  if (!map.topics.length) {
    return (
      <div className="empty-card">
        <div className="empty-card-head">
          <Icon name="book" /> No knowledge yet
        </div>
        <span>Knowledge is what your agents should know about this project without being told each time: how a part works, its rules, its pitfalls. Each topic is a folder of notes in .relay/knowledge.</span>
        <span>Relay gives a topic to an agent when its task touches what the topic covers, and only once.</span>
      </div>
    );
  }
  return (
    <>
      <div className="knowledge-sum">
        {map.checking ? (
          <>
            <RelayMark /> Checking {map.topics.length === 1 ? 'your topic' : `${map.topics.length} topics`} for anything out of date…
          </>
        ) : busy.length ? (
          <>
            <RelayMark /> {busy.length === 1 ? `${busy[0].title} is being ${busy[0].upkeep.kind === 'deep' ? 'researched' : 'checked'} by an agent.` : `${busy.length} topics are being worked on by agents.`}
          </>
        ) : (
          <>
            <Icon name={stale ? 'warning' : 'pass-filled'} />
            {summaryLine(map.topics.length, stale)}
            {map.checkedAt ? <span className="hint"> Checked {day(map.checkedAt)}.</span> : <span className="hint"> Not checked yet.</span>}
          </>
        )}
      </div>
      <div className="subs">
        {topics.map((topic) => (
          <TopicCard key={topic.name} topic={topic} actions={actions} checking={map.checking} now={now} />
        ))}
        {!topics.length ? <span className="hint">No topic matches "{filter}".</span> : null}
      </div>
    </>
  );
}

/** The Knowledge tab: what the project's agents know, what is out of date, and how much it is used. */
export function KnowledgeTab({ bridge, proposals }: { bridge: Bridge; proposals: Proposal[] }) {
  const [map, setMap] = useState<KnowledgeMap | undefined>();
  const [filter, setFilter] = useState('');
  const [note, setNote] = useState<string | undefined>();
  // (the clock ticks only while something is under way)
  const now = useNow(!!map?.topics.some((topic) => topic.upkeep.state === 'running'));
  useEffect(() => {
    const load = () => void bridge.host('host.knowledge.get', {}).then((answer) => answer.ok && setMap(answer.value));
    load();
    let waiting = 0;
    const offTeam = bridge.on(['knowledge', 'team'], load);
    const offChanges = bridge.onChanges((events) => {
      if (events.some((event) => event.table === 'knowledge_deliveries')) {
        waiting ||= window.setTimeout(() => {
          waiting = 0;
          load();
        }, 800);
      }
    });
    return () => {
      offTeam();
      offChanges();
    };
  }, [bridge]);
  if (!map) {
    return <p className="empty">Loading…</p>;
  }
  return (
    <>
      <div className="top-actions">
        <button type="button" className="btn sm primary" disabled={!map.hasProject} onClick={() => void bridge.host('host.knowledge.create', {})}>
          <Icon name="add" /> New topic
        </button>
        <button type="button" className="btn sm" disabled={map.checking} title="Looks for files a topic points to that are gone or changed, and topics past their review date. No AI is used." onClick={() => void bridge.host('host.knowledge.check', {})}>
          <Icon name="refresh" /> Check now
        </button>
        {map.topics.length > 4 ? <input className="filter" type="search" placeholder="Filter topics" aria-label="Filter topics" value={filter} onChange={(event) => setFilter(event.target.value)} /> : null}
      </div>
      <ToApprove proposals={proposals} onResolve={(id, accept) => void bridge.request('proposals.resolve', { id, accept }).then((answer) => setNote(answer.ok ? (answer.value.problem ?? undefined) : 'It could not be done.'))} />
      {map.topics.length ? <UpkeepSettings map={map} onChange={() => void bridge.host('host.knowledge.settings', {})} /> : null}
      {note ? (
        <div className="problem" role="status">
          {note}
        </div>
      ) : null}
      <KnowledgeList map={map} filter={filter} now={now} actions={{ openChat: (sessionId) => void bridge.host('host.openChat', { sessionId }), refresh: (name, kind) => void bridge.host('host.knowledge.refresh', { name, kind }).then((answer) => setNote(answer.ok ? (answer.value.problem ?? undefined) : 'It could not be started.')), open: (name) => void bridge.host('host.openTopic', { name }), everyone: (name, on) => void bridge.host('host.knowledge.everyone', { name, on }) }} />
    </>
  );
}
