import { useState, type ReactNode } from 'react';
import type { Work, WorkNode } from '../../../../src/shared/contracts/dashboard';
import { Button } from '../../Button';
import { PaneBar } from '../../kit';
import { Panel, useHolding } from '../../kit/Panel';
import type { InboxRow } from '../../next/Needs';
import { Icon, useClock } from '../../ui';
import { agoOf, detailOf, inGroup, standingOf, tagOf, type SliceEntry } from '../model';

const TICK = (
  <svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5 12.5l4.2 4.2L19 7" />
  </svg>
);

/**
 * The small round mark of a step, a task or a check: done, under way, failed, not yet, or a number. The same
 * shapes as the Roadmap's marks (see `Mark`): a green tick, a blue turning ring, a red cross, a grey ring.
 */
export function Dot({ of, children }: { of: 'ok' | 'wk' | 'bd' | 'no' | 'num'; children?: ReactNode }) {
  const word = { ok: 'Done', wk: 'Under way', bd: 'Failed', no: 'Not yet', num: '' }[of];
  return (
    <span className={`rl-st rl-st-${of}`} {...(word ? { role: 'img', 'aria-label': word, title: word } : { 'aria-hidden': true })}>
      {of === 'ok' ? TICK : of === 'bd' ? <Icon name="close" /> : of === 'wk' ? <i className="k-spin" /> : children}
    </span>
  );
}

/** A slice's number in its square (an agent's or a chat's initial in a round one). */
export function Num({ children, bad, big, round }: { children: ReactNode; bad?: boolean; big?: boolean; round?: boolean }) {
  return <span className={`rl-ico${bad ? ' rl-bad' : ''}${big ? ' rl-big' : ''}${round ? ' rl-round' : ''}`}>{children}</span>;
}


/** How something in a list stands, as its mark: a coloured dot, or a spinner while it is worked on (the approved design). */
export function StatusDot({ tone }: { tone: string }) {
  return tone === 'work' ? <span className="k-spin rl-dot" aria-hidden="true" /> : <span className={`rl-dot rl-dot-${tone}`} aria-hidden="true" />;
}

/**
 * A slice as an item of a list (the approved design): how it stands as a coloured dot, its title and how long ago
 * it moved, then one quiet line: its milestone, and what is happening or how it stands in words.
 */
export function SliceItem({ entry, current, onPick, now }: { entry: SliceEntry; current?: boolean; onPick(specPath: string): void; now: number }) {
  const standing = standingOf(entry);
  const said = entry.question && entry.phase !== 'done' ? entry.question.title : detailOf(entry);
  return (
    <button type="button" className={`rl-item rl-item-slice rl-is-${standing.tone}`} aria-current={current ? 'true' : undefined} onClick={() => onPick(entry.slice.specPath)} title={`${standing.word}: ${entry.slice.title}`}>
      <StatusDot tone={standing.tone} />
      <b>{entry.slice.title}</b>
      <span className="rl-ago">{entry.at ? agoOf(entry.at, now) : ''}</span>
      <span className={`rl-sub${standing.tone === 'bad' ? ' rl-bad-text' : ''}`}>
        {tagOf(entry.milestone)} · {said ? `${standing.word.toLowerCase()}, ${said}` : standing.word}
      </span>
    </button>
  );
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Who in a chat is at work, and on what, in a line: the first agent working, deepest first ("Coder: Editing src/a.ts"). */
export function workingLine(node: WorkNode): string | undefined {
  for (const child of node.children) {
    const deeper = workingLine(child);
    if (deeper) {
      return deeper;
    }
  }
  return node.state === 'working' || node.state === 'starting' ? `${node.agent}: ${node.activity || 'working'}` : undefined;
}

/** A plain chat with an agent at work, on Home beside the slices being built: its name, who is at work and on what. */
export function ChatItem({ work, current, onPick, now }: { work: Work; current?: boolean; onPick(sessionId: string): void; now: number }) {
  return (
    <button type="button" className="rl-item rl-item-slice rl-is-work" aria-current={current ? 'true' : undefined} onClick={() => onPick(work.sessionId)}>
      <StatusDot tone="work" />
      <b>{work.title}</b>
      <span className="rl-ago">{agoOf(work.startedAt, now)}</span>
      <span className="rl-sub">Chat · {workingLine(work.root) ?? `${work.root.agent}: working`}</span>
    </button>
  );
}

/** The groups of Home, by the name each is remembered under. Up next and Done start closed. */
export const HOME_CLOSED = ['home:next', 'home:done'];

/**
 * Home: Run the product, then what needs the owner, what is being worked on, what can be started and what is
 * done, each a panel that opens and closes (see Panel). Other things that need the owner (a question in a chat, a
 * milestone waiting on "commit first") are under "Needs you" too: it is the one list of what waits on them.
 */
export function SliceList({ entries, selected, onPick, closed, onToggle, top, others, need, onNeed, onNewChat, now: given, empty, chats = [], chat, onChat }: { /** Plain chats with an agent at work: under Active, beside the slices being built (the one rule chatsAtWork). */ chats?: Work[]; /** The chat open beside the list. */ chat?: string; onChat?(sessionId: string): void;  entries: SliceEntry[]; /** New chat, in the heading (left out when the layout already has one above). */ onNewChat?(): void; selected: string | undefined; onPick(specPath: string): void; /** The panels that are closed, by name ("home:done"); left out, Up next and Done are. */ closed?: ReadonlySet<string>; onToggle?(id: string): void; top?: ReactNode; others: InboxRow[]; /** The other thing that needs the owner which is open in the middle, by its key. */ need?: string; onNeed?(key: string): void; /** The time now; left out, the shared clock's (`useClock`). */ now?: number; empty?: ReactNode }) {
  const now = useClock(given);
  const needs = inGroup(entries, 'needs');
  const active = inGroup(entries, 'active');
  const next = inGroup(entries, 'next');
  const done = inGroup(entries, 'done');
  const doneTimes = done.map((entry) => entry.at).filter((at): at is number => !!at);
  const [own, setOwn] = useState<ReadonlySet<string>>(() => new Set(HOME_CLOSED));
  const shut = closed ?? own;
  const toggle = (id: string) => (onToggle ? onToggle(id) : setOwn((current) => new Set(current.has(id) ? [...current].filter((other) => other !== id) : [...current, id])));
  // (a group is opened for the slice that is open beside the list, so it can be seen there; it can still be closed)
  const holding = useHolding(need ? undefined : selected);
  const holds = (list: SliceEntry[]) => !need && list.some((entry) => entry.slice.specPath === selected);
  const isOpen = (id: string, list: SliceEntry[]) => holding.isOpen(id, shut.has(id), holds(list));
  const item = (entry: SliceEntry) => <SliceItem key={entry.slice.specPath} entry={entry} current={!need && entry.slice.specPath === selected} onPick={onPick} now={now} />;
  const problems = others.filter((row) => row.status === 'prob').length;
  const group = (id: string, title: string, ring: 'needs' | 'work' | 'next' | 'done', list: SliceEntry[], hint: string, none: string, more?: ReactNode) => (
    <Panel plain title={title} open={isOpen(id, list)} onToggle={() => holding.toggle(id, shut.has(id), holds(list), () => toggle(id))} hint={hint}>
      {list.map(item)}
      {more}
      {!list.length && !more ? <p className="k-empty">{none}</p> : null}
    </Panel>
  );
  return (
    <>
      <PaneBar
        title="Home"
        action={
          onNewChat ? (
            <Button icon="add" onClick={onNewChat}>
              New chat
            </Button>
          ) : null
        }
      />
      {top}
      {empty}
      {group(
        'home:needs',
        'Needs you',
        'needs',
        needs,
        [...(needs.length + others.length - problems ? [`${needs.length + others.length - problems} to decide`] : []), ...(problems ? [plural(problems, 'problem')] : [])].join(' · ') || 'none',
        'Nothing needs you.',
        // (each is one plain item: what it says in full, and what can be done about it, open in the middle)
        others.length
          ? others.map((row) => (
              <button type="button" key={row.key} className="rl-item rl-item-need" aria-current={need === row.key ? 'true' : undefined} onClick={() => onNeed?.(row.key)}>
                <StatusDot tone={row.status === 'prob' ? 'bad' : 'needs'} />
                <b>{row.title}</b>
                <span className="rl-ago" />
                {row.meta ? <span className="rl-sub">{row.meta}</span> : null}
              </button>
            ))
          : undefined,
      )}
      {group(
        'home:active',
        'Working',
        'work',
        active,
        active.length + chats.length ? `${active.length + chats.length} at work` : 'nothing at work',
        'Nothing is being worked on.',
        chats.length ? chats.map((work) => <ChatItem key={work.sessionId} work={work} current={chat === work.sessionId} onPick={(id) => onChat?.(id)} now={now} />) : undefined,
      )}
      {next.length ? group('home:next', 'Up next', 'next', next, `${next.length} ready`, '') : null}
      {/* (a slice ticked off before Relay kept a record of each has no time: the line says how many instead) */}
      {done.length ? group('home:done', 'Done', 'done', done, doneTimes.length ? `last one ${agoOf(Math.max(...doneTimes), now)}` : `${done.length} ${done.length === 1 ? 'slice' : 'slices'}`, '') : null}
    </>
  );
}
