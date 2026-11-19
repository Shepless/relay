import { useEffect, useState } from 'react';
import type { KnowledgeMap, KnowledgeTopic } from '../../../src/shared/contracts/knowledge';
import type { Bridge } from '../bridge';
import { Icon, RelayMark } from '../ui';

const tokens = (count: number) => (count >= 1000 ? `${(count / 1000).toFixed(count >= 10_000 ? 0 : 1)}k` : String(count));
const day = (at: number) => new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

export interface TopicActions {
  open(name: string): void;
  everyone(name: string, on: boolean): void;
}

/** One topic: a line until opened; then what it covers, who owns it, what needs checking and how much use it gets. */
export function TopicCard({ topic, actions, open = false }: { topic: KnowledgeTopic; actions: TopicActions; open?: boolean }) {
  const count = topic.toCheck.length;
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
        <div className="sub-actions">
          <button type="button" className="btn sm" onClick={() => actions.open(topic.name)}>
            <Icon name="go-to-file" /> Open
          </button>
          <button type="button" className="btn sm" title={topic.everyone ? 'Stop giving its essentials to every agent' : 'Give its essentials to every agent, whatever their task'} onClick={() => actions.everyone(topic.name, !topic.everyone)}>
            <Icon name={topic.everyone ? 'circle-slash' : 'broadcast'} /> {topic.everyone ? 'Not for everyone' : 'Give to everyone'}
          </button>
        </div>
      </div>
    </details>
  );
}

/** The topics, those that need a look first, and what the map says overall. */
export function KnowledgeList({ map, filter, actions }: { map: KnowledgeMap; filter: string; actions: TopicActions }) {
  const wanted = filter.trim().toLowerCase();
  const topics = map.topics
    .filter((topic) => !wanted || `${topic.name} ${topic.title} ${topic.description ?? ''} ${topic.owners.join(' ')} ${topic.covers.join(' ')}`.toLowerCase().includes(wanted))
    .sort((a, b) => b.toCheck.length - a.toCheck.length || a.title.localeCompare(b.title));
  const stale = map.topics.filter((topic) => topic.toCheck.length).length;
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
            <RelayMark /> Checking…
          </>
        ) : (
          <>
            <Icon name={stale ? 'warning' : 'pass-filled'} />
            {stale ? `${stale} of ${map.topics.length} topic${map.topics.length === 1 ? '' : 's'} need${stale === 1 ? 's' : ''} a look.` : `All ${map.topics.length} topic${map.topics.length === 1 ? ' is' : 's are'} up to date.`}
            {map.checkedAt ? <span className="hint"> Checked {day(map.checkedAt)}.</span> : <span className="hint"> Not checked yet.</span>}
          </>
        )}
      </div>
      <div className="subs">
        {topics.map((topic) => (
          <TopicCard key={topic.name} topic={topic} actions={actions} />
        ))}
        {!topics.length ? <span className="hint">No topic matches "{filter}".</span> : null}
      </div>
    </>
  );
}

/** The Knowledge tab: what the project's agents know, what is out of date, and how much it is used. */
export function KnowledgeTab({ bridge }: { bridge: Bridge }) {
  const [map, setMap] = useState<KnowledgeMap | undefined>();
  const [filter, setFilter] = useState('');
  useEffect(() => {
    const load = () => void bridge.host('host.knowledge.get', {}).then((answer) => answer.ok && setMap(answer.value));
    load();
    let waiting = 0;
    const offTeam = bridge.onTeam(load);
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
      <KnowledgeList map={map} filter={filter} actions={{ open: (name) => void bridge.host('host.knowledge.open', { name }), everyone: (name, on) => void bridge.host('host.knowledge.everyone', { name, on }) }} />
    </>
  );
}
