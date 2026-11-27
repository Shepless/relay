import { useState, type ReactNode } from 'react';
import type { Work } from '../../../src/shared/contracts/dashboard';
import { AskDialog, Button, Label } from '../kit';
import type { InboxRow } from '../next/Needs';
import { ACTION_WORD, actionOf, inGroup, type ActionKind, type SliceEntry } from './model';
import { ChatItem, SliceItem } from './Slices';

/** One thing the owner has to do: of which kind, about what, why, and the buttons that do it right there. */
export interface HomeAction {
  key: string;
  kind: ActionKind;
  /** Where it belongs, small: "M4 · 02", or the milestone. */
  where: string;
  title: string;
  why: string;
  buttons: { label: string; primary?: boolean; run?(): void; /** Asks for the owner's words first (Ask for changes). */ ask?: { title: string; prompt: string; run(text: string): void } }[];
  open?(): void;
}

/** The order the kinds are shown in: what is stuck first, then what an agent waits on, then the owner's yes. */
const ORDER: ActionKind[] = ['failed', 'question', 'review', 'plan'];

/**
 * Everything that needs the owner as one list of actions (the owner, 2026-11-27: "Actions required"), from the one
 * list of what needs them: each slice that waits for them, then the rest (a milestone to review or merge, a chat's
 * question, work to add). The buttons are the ones its own page has.
 */
export function homeActions(
  entries: SliceEntry[],
  others: InboxRow[],
  act: { agree(specPath: string): void; refine?(specPath: string): void; approve(specPath: string): void; requestChanges(specPath: string, text: string): void; fix?(specPath: string): void; retry(specPath: string): void; open(specPath: string): void },
): HomeAction[] {
  const out: HomeAction[] = [];
  for (const entry of entries) {
    const kind = actionOf(entry);
    if (!kind) {
      continue;
    }
    const { slice } = entry;
    const base = { key: `slice:${slice.specPath}`, kind, where: `${entry.milestone.id} · ${entry.n}`, title: slice.title, open: () => act.open(slice.specPath) };
    if (kind === 'question' && entry.question) {
      out.push({ ...base, why: entry.question.title, buttons: entry.question.actions.map((button, index) => ({ label: button.label, primary: index === 0, run: button.run })) });
    } else if (kind === 'plan') {
      out.push({ ...base, why: slice.status === 'drifted' ? 'Its plan changed after you agreed it.' : 'Are its checks the right ones? Agreeing does not start a build.', buttons: [{ label: 'Agree the plan', primary: true, run: () => act.agree(slice.specPath) }, ...(act.refine ? [{ label: 'Review plan', run: () => act.refine?.(slice.specPath) }] : [])] });
    } else if (kind === 'failed') {
      const found = slice.record?.failure?.tried[0];
      out.push({ ...base, why: `${sentence(slice.record?.reason ?? 'It could not be finished')}${found ? ` ${found.agent} looked first: ${sentence(found.said)}` : ''}`, buttons: [...(act.fix ? [{ label: 'Fix it with Lead', primary: true, run: () => act.fix?.(slice.specPath) }] : []), { label: 'Try again', primary: !act.fix, run: () => act.retry(slice.specPath) }] });
    } else if (entry.phase === 'yours') {
      out.push({
        ...base,
        why: 'Its checks are proven and its tests pass on this code.',
        buttons: [
          { label: 'Approve', primary: true, run: () => act.approve(slice.specPath) },
          { label: 'Ask for changes', ask: { title: `Ask for changes to ${entry.n} · ${slice.title}?`, prompt: 'Say what should be different. It goes back to its builder, and comes back to you when proven.', run: (text) => act.requestChanges(slice.specPath, text) } },
        ],
      });
    } else {
      // (approved, and merging by itself is turned off in Settings)
      out.push({ ...base, why: 'Approved, and waiting to be merged: merging by itself is turned off in Settings.', buttons: [] });
    }
  }
  for (const row of others) {
    const kind: ActionKind = row.key.startsWith('add:') ? 'review' : row.key.startsWith('milestone:') ? (row.status === 'prob' ? 'failed' : 'review') : 'question';
    out.push({ key: row.key, kind, where: row.key.startsWith('milestone:') ? 'Milestone' : 'Chat', title: row.title, why: row.meta ?? '', buttons: row.actions.map((button, index) => ({ label: button.label, primary: index === 0, run: button.run })), open: row.open });
  }
  return out.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
}

const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}`;

/**
 * Home (the owner, 2026-11-27): Actions required as cards, each in its kind's colour with its buttons at its foot,
 * done right there; then what is working now (slices, the queue, plain chats at work) and what was done last.
 * A card's title, or a row, opens it in the panel over the right.
 */
export function HomePage({ actions, entries, chats, now, onSlice, onChat, onNewChat, empty }: { actions: HomeAction[]; entries: SliceEntry[]; chats: Work[]; now: number; onSlice(specPath: string): void; onChat(sessionId: string): void; onNewChat?(): void; /** Shown when there is no roadmap yet. */ empty?: ReactNode }) {
  const [asking, setAsking] = useState<NonNullable<HomeAction['buttons'][number]['ask']> | null>(null);
  const working = [...inGroup(entries, 'active'), ...entries.filter((entry) => entry.slice.queued && entry.group !== 'active')];
  const done = inGroup(entries, 'done').slice(0, 5);
  return (
    <div className="k-home">
      {onNewChat ? (
        <div className="k-home-top">
          <Button icon="add" onClick={onNewChat}>
            New chat
          </Button>
        </div>
      ) : null}
      {empty}
      <Label end={actions.length ? <span className="k-home-count">{actions.length}</span> : undefined}>Actions required</Label>
      {actions.length ? (
        <div className="k-acards">
          {actions.map((action) => (
            <article key={action.key} className={`k-acard k-act k-act-${action.kind}`} aria-label={`${ACTION_WORD[action.kind]}: ${action.title}`}>
              <div className="k-acard-head">
                <span className={`k-actpill k-act-${action.kind}`}>{ACTION_WORD[action.kind]}</span>
                <span className="k-acard-where">{action.where}</span>
              </div>
              {action.open ? (
                <button type="button" className="k-acard-title" onClick={action.open}>
                  {action.title}
                </button>
              ) : (
                <b className="k-acard-title">{action.title}</b>
              )}
              {action.why ? <p className="k-acard-why">{action.why}</p> : null}
              {action.buttons.length ? (
                <div className="k-acard-do">
                  {action.buttons.map((button) => (
                    <Button key={button.label} size="sm" variant={button.primary ? 'primary' : 'secondary'} onClick={() => (button.ask ? setAsking(button.ask) : button.run?.())}>
                      {button.label}
                    </Button>
                  ))}
                </div>
              ) : null}
            </article>
          ))}
        </div>
      ) : (
        <p className="k-empty">Nothing needs you. Relay carries on by itself.</p>
      )}
      <Label end={<span className="k-home-n">{working.length + chats.length}</span>}>Working now</Label>
      {working.length || chats.length ? (
        <div className="k-home-list">
          {working.map((entry) => (
            <SliceItem key={entry.slice.specPath} entry={entry} onPick={onSlice} now={now} />
          ))}
          {chats.map((work) => (
            <ChatItem key={work.sessionId} work={work} onPick={onChat} now={now} />
          ))}
        </div>
      ) : (
        <p className="k-empty">Nothing is being worked on.</p>
      )}
      {done.length ? (
        <>
          <Label>Recently done</Label>
          <div className="k-home-list">
            {done.map((entry) => (
              <SliceItem key={entry.slice.specPath} entry={entry} onPick={onSlice} now={now} />
            ))}
          </div>
        </>
      ) : null}
      {asking ? (
        <AskDialog
          title={asking.title}
          prompt={asking.prompt}
          placeHolder="What should change"
          onAnswer={(text) => {
            const ask = asking;
            setAsking(null);
            if (text) {
              ask.run(text);
            }
          }}
        />
      ) : null}
    </div>
  );
}
