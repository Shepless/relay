import { useClock } from '../ui';
import type { Dashboard } from '../../../src/shared/contracts/dashboard';
import type { KnowledgeTopic } from '../../../src/shared/contracts/knowledge';
import type { Proposal } from '../../../src/shared/contracts/runtimeApi';
import type { Team, TeamAgent } from '../../../src/shared/contracts/team';
import { Button } from '../Button';
import { TIER_LABEL, liveStates } from '../team/TeamTab';
import { Num, StatusDot } from './Slices';
import { Chip, About, Label, PaneBar } from '../kit';
import { PageTitle } from '../inside';
import type { ChatRow } from './model';

/**
 * Earlier chats (Approach B): the old chats, newest first, under Today, Yesterday and Earlier, in the drawer over the
 * Project page; a row is its name and when and nothing else (the owner, 2026-11-27, chat.html), and opens its chat to
 * read and carry on. A row has no state ("is working", "asks you"): those are in Needs you and Working now. At
 * its foot, "Delete chats older than a week", when there are any.
 */
export function EarlierChats({ rows, onPick, now: given, old, onDeleteOld }: { rows: ChatRow[]; onPick(id: string): void; /** The time now; left out, the shared clock's (`useClock`). */ now?: number; old: number; onDeleteOld(): void }) {
  const now = useClock(given);
  const today = new Date(now).toDateString();
  const yesterday = new Date(now - 24 * 60 * 60 * 1000).toDateString();
  const groupOf = (at: number) => {
    const day = new Date(at).toDateString();
    return day === today ? 'Today' : day === yesterday ? 'Yesterday' : 'Earlier';
  };
  const groups = (['Today', 'Yesterday', 'Earlier'] as const).map((label) => ({ label, rows: rows.filter((row) => groupOf(row.at) === label) })).filter((group) => group.rows.length);
  return (
    <>
      <div className="k-chatlist">
        {groups.map((group) => (
          <section key={group.label} className="k-cl-day" aria-label={group.label}>
            <Label>{group.label}</Label>
            <div className="k-cl-rows">
              {group.rows.map((row) => (
                <button type="button" key={row.id} className="k-ci" onClick={() => onPick(row.id)}>
                  <span className="k-ci-dot" aria-hidden="true" />
                  <b>{row.title}</b>
                  <span className="k-ci-at">{dayOf(row.at, now)}</span>
                </button>
              ))}
            </div>
          </section>
        ))}
        {!rows.length ? <p className="k-empty">No earlier chats.</p> : null}
      </div>
      {old ? (
        <button type="button" className="k-ghost k-cl-old" onClick={onDeleteOld}>
          Delete chats older than a week · {old}
        </button>
      ) : null}
    </>
  );
}

/** When, as a chat list says it: the time today, else the day ("24 Nov"). */
export function dayOf(at: number, now: number): string {
  const when = new Date(at);
  return new Date(now).toDateString() === when.toDateString() ? when.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : when.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

/**
 * Agents (Approach B): one full-bleed list of hairline rows, no boxes. A row is a dot for whether it is at work (or asks
 * the owner something), its name with what it is for on one line under it, and its tier (the tiers alone decide what it
 * runs on). One that asks the owner something first, then those at work, then the rest, each in the team's own order.
 */
export function AgentList({ agents, dashboard, asking, selected, onPick, onNew, onMap }: { /** Undefined until the team has been read. */ agents: TeamAgent[] | undefined; /** What each AI tool offers (no longer read here: the line says the tier). */ catalog: Team['catalog']; dashboard: Dashboard | undefined; /** The agents that ask the owner something, from the one list of what needs them (src/shared/needs.ts). */ asking: ReadonlySet<string>; selected: string | undefined; onPick(name: string): void; onNew(): void; onMap(): void }) {
  const live = liveStates(dashboard);
  const standing = (agent: TeamAgent): 'needs' | 'work' | null => (asking.has(agent.name) ? 'needs' : live.get(agent.name) === 'working' || live.get(agent.name) === 'starting' ? 'work' : null);
  const rank = { needs: 0, work: 1 } as const;
  const ordered = (agents ?? []).map((agent, index) => ({ agent, index, now: standing(agent) })).sort((a, b) => (a.now ? rank[a.now] : 2) - (b.now ? rank[b.now] : 2) || a.index - b.index);
  return (
    <>
      <PaneBar
        title="Agents"
        action={
          <>
            <Button onClick={onMap}>Team map</Button>
            <Button onClick={onNew}>New agent</Button>
          </>
        }
      />
      <div className="ag-list">
        {ordered.map(({ agent, now }) => (
          <button type="button" key={agent.name} className="ag-row" aria-current={selected === agent.name ? 'true' : undefined} title={[now === 'needs' ? 'Asks you something' : now === 'work' ? 'Working' : '', agent.description ?? ''].filter(Boolean).join(': ') || agent.name} onClick={() => onPick(agent.name)}>
            <StatusDot tone={now ?? 'idle'} />
            <span className="ag-row-t">
              <b>{agent.name}</b>
              {agent.description ? <span>{agent.description}</span> : null}
            </span>
            {agent.tier ? <Chip>{`${TIER_LABEL[agent.tier]} tier`}</Chip> : null}
          </button>
        ))}
        {/* (never "no agents" before the team has been read: the engine may be busy starting) */}
        {!agents ? <p className="k-empty">Reading the team…</p> : !agents.length ? <p className="k-empty">No agents yet. New agent makes one.</p> : null}
      </div>
    </>
  );
}

/** Beside an agent: what it is working on now, as hairline rows under a label (who it hands work to and what it knows are on its page). */
export function AgentSide({ working }: { working: string[] }) {
  return (
    <section className="ag-side">
      <div className="k-label">
        <span>Working on</span>
        <b>{working.length || ''}</b>
      </div>
      {working.length ? (
        <div className="ag-side-rows">
          {working.map((item) => (
            <div key={item} className="ag-side-row">
              <span>{item}</span>
            </div>
          ))}
        </div>
      ) : (
        <p className="k-empty">Nothing right now.</p>
      )}
    </section>
  );
}

/** When a topic was last confirmed, as other times are said: "today", "1d ago". */
const checkedAgo = (day: string) => {
  const days = Math.round((new Date(new Date().toDateString()).getTime() - new Date(`${day}T00:00:00`).getTime()) / 86_400_000);
  return days <= 0 ? 'today' : `${days}d ago`;
};

/** Where a topic stands, in a few words and a tone: being checked, out of date (with what), or up to date and since when. */
export function topicStanding(topic: KnowledgeTopic): { word: string; tone: 'done' | 'needs' | 'work'; why?: string } {
  return topic.upkeep.state === 'running'
    ? { word: `Being ${topic.upkeep.kind === 'deep' ? 'researched' : 'checked'}`, tone: 'work' }
    : topic.toCheck.length
      ? { word: 'Out of date', tone: 'needs', why: topic.toCheck.map((issue) => issue.text).join(' ') }
      : { word: `Up to date${topic.verified ? ` · ${checkedAgo(topic.verified)}` : ''}`, tone: 'done' };
}

export function TopicList({ topics, selected, onPick, onNew, suggestions }: { /** Undefined until the knowledge has been read. */ topics: KnowledgeTopic[] | undefined; selected: string | undefined; onPick(name: string): void; onNew(): void; suggestions: number }) {
  return (
    <>
      <PaneBar title="Knowledge" action={<Button onClick={onNew}>New topic</Button>} />
      {suggestions ? (
        <button type="button" className="rl-item" aria-current={selected === '' ? 'true' : undefined} onClick={() => onPick('')}>
          <Num>{suggestions}</Num>
          <b>Suggested by agents</b>
          <span className="rl-ago" />
          <span className="rl-sub rl-needs-text">To add, or dismiss</span>
        </button>
      ) : null}
      {/* (one line each: how it stands as a dot, its name, and since when; the owner, 2026-11-29) */}
      {(topics ?? []).map((topic) => {
        const stands = topicStanding(topic);
        return (
          <button type="button" key={topic.name} className="rl-item rl-item-one" aria-current={selected === topic.name ? 'true' : undefined} title={stands.why ?? stands.word} onClick={() => onPick(topic.name)}>
            <StatusDot tone={stands.tone === 'needs' ? 'needs' : stands.tone === 'work' ? 'work' : 'done'} />
            <b>{topic.title}</b>
            <span className={`rl-ago${stands.tone === 'needs' ? ' rl-needs-text' : ''}`}>{stands.tone === 'done' ? stands.word.replace(/^Up to date · /, '').replace(/^Up to date$/, '') : stands.word}</span>
          </button>
        );
      })}
      {!topics ? <p className="k-empty">Reading the knowledge…</p> : !topics.length ? <p className="k-empty">No knowledge yet. A topic is what agents are told about a part of the project.</p> : null}
    </>
  );
}

/** What agents suggested for knowledge, each to add or dismiss. */
export function Suggestions({ proposals, onResolve }: { proposals: Proposal[]; onResolve(id: string, accept: boolean): void }) {
  if (!proposals.length) {
    return null;
  }
  return (
    <div className="k-stack" style={{ minWidth: 0, maxWidth: '100%' }}>
      <PageTitle>Suggested by agents</PageTitle>
      <About>What agents learned while working that they think is worth keeping. Add it to the knowledge, or dismiss it.</About>
      {proposals.map((proposal) => (
        <div key={proposal.id} className="k-box" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
          <b>{proposal.kind === 'note' ? `A note for ${proposal.topic}` : `A new topic: ${proposal.title}`}</b>
          <span className="rl-muted">
            {proposal.text} · suggested by {proposal.agent}
          </span>
          <div className="k-line" style={{ flexWrap: 'wrap' }}>
            <Button variant="primary" size="sm" onClick={() => onResolve(proposal.id, true)}>
              Add it
            </Button>
            <Button size="sm" onClick={() => onResolve(proposal.id, false)}>
              Dismiss
            </Button>
          </div>
        </div>
      ))}
    </div>
  );
}
