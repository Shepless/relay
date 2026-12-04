import { useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useClock } from '../ui';
import type { Work } from '../../../src/shared/contracts/dashboard';
import type { CoreView } from '../../../src/shared/contracts/core';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import { movingSaid, readySaid } from '../../../src/shared/core';
import { milestoneProgress, milestoneStanding } from '../../../src/shared/needs';
import { Button, Disclosure, SlideOver, Spinner } from '../kit';
import { questionOf, sentKeyOf, type HomeAction, type ProjectTag } from './Home';
import { QuestionDrawer } from './Questions';
import { doneThisWeek, inGroup, milestoneDone, milestoneLine, projectLine, runSaid, standingOf, tagOf, type SliceEntry } from './model';
import { workingLine } from './Slices';

export { runSaid };

/** How many slices "Done in the last 7 days" shows before "Show all". */
export const DONE_SHOWN = 5;

const StripChevron = ({ className = 'k-st-chev' }: { className?: string }) => (
  <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
    <path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

const progressPercent = (entry: SliceEntry): number => {
  switch (entry.phase) {
    case 'plan':
      return 15;
    case 'build':
      return 50;
    case 'test':
      return 75;
    case 'review':
      return 88;
    case 'merging':
      return 95;
    default:
      return 50;
  }
};

export interface ProjectPageProps {
  project: ProjectTag;
  milestones: PlanMilestone[];
  entries: SliceEntry[];
  /** What needs the owner, as cards: only decisions (`needsOf`). */
  actions: HomeAction[];
  /** Plain chats with an agent at work (never the project's own: that is the conversation). */
  chats: Work[];
  /** The product: running and where, or not. */
  product?: { state: string; url: string | null; /** Up, though Relay did not start it. */ outside?: boolean; /** Relay's own run, found stopped outside Relay: when it was last seen up. */ goneAt?: number };
  /** The new core as the plan tells it: while Relay moves the project to it, the line at the top says so (`movingSaid`). */
  core?: CoreView;
  /** The agent in charge, whose conversation this is. */
  lead: string;
  /** The conversation itself: the project's own chat, with its message box at its foot. */
  conversation: ReactNode;
  /** The helpers pill for the conversation (chat/HelpersPill.tsx), in its head before "Earlier chats"; it draws nothing while it is not shown. */
  pill?: ReactNode;
  /** The time now; left out, the shared clock's (`useClock`). */
  now?: number;
  onEarlier(): void;
  onSlice(specPath: string): void;
  onChat(sessionId: string): void;
  onMilestone(id: string): void;
  onRoadmap(): void;
  onBoard(): void;
  onRun(): void;
  /** Shown when there is no roadmap yet. */
  empty?: ReactNode;
  /** Controlled open need key (from URL `?need=...`). */
  needKey?: string | null;
  onOpenNeed?(key: string | null): void;
  /** Question keys optimistically answered while waiting for the next snapshot. */
  sentNeedKeys?: readonly string[];
  /** A window too narrow for two columns: single-scroller conversation with status bar opening a bottom sheet. */
  narrow?: boolean;
}

/**
 * The Lead page (Approach B Spatial Focus): the conversation with the agent in charge centered in a 720px column,
 * beside a toggleable 296px right context strip showing only *Needs you* and *Building now* (with an *Open more…*
 * disclosure for *Done this week*, *Milestones*, and *Earlier chats*). On narrow/mobile viewports (<900px), the strip
 * collapses into a 40px single-line status bar that opens a bottom sheet so the conversation stays the sole vertical scroller.
 */
export function ProjectPage(props: ProjectPageProps) {
  const { project, milestones, entries, actions, chats, lead } = props;
  const now = useClock(props.now);
  const [moreOpen, setMoreOpen] = useState(false);
  const [allDone, setAllDone] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [askingKey, setAskingKey] = useState<string | null>(null);
  const [localSent, setLocalSent] = useState<string[]>([]);
  const [prevProjectId, setPrevProjectId] = useState(project.id);
  const [prevNarrow, setPrevNarrow] = useState(Boolean(props.narrow));

  if (project.id !== prevProjectId) {
    setPrevProjectId(project.id);
    setMoreOpen(false);
    setAllDone(false);
    setSheetOpen(false);
    setAskingKey(null);
    setLocalSent([]);
  }
  if (Boolean(props.narrow) !== prevNarrow) {
    setPrevNarrow(Boolean(props.narrow));
    if (!props.narrow && sheetOpen) {
      setSheetOpen(false);
    }
  }

  const hidden = new Set([...(props.sentNeedKeys ?? []), ...localSent]);
  const shownActions = actions.filter((action) => !hidden.has(sentKeyOf(action)));
  const working = inGroup(entries, 'active');
  const buildingCount = working.length + chats.length;
  const done = doneThisWeek(entries, now);
  const ready = readySaid(props.core, now);
  const moving = movingSaid(props.core, now) ?? (ready?.state === 'checking' ? ready.text : undefined);
  const line = projectLine(milestones, entries, { needs: shownActions.length, chats: chats.length, moving });

  const openAction = (action: HomeAction, closeSheet: boolean) => {
    const question = questionOf(action);
    if (question) {
      if (props.onOpenNeed) {
        props.onOpenNeed(action.key);
      } else {
        setAskingKey(action.key);
      }
    } else if (action.open) {
      action.open();
    } else if (props.onOpenNeed) {
      props.onOpenNeed(action.key);
    } else if (action.buttons[0]) {
      action.buttons[0].run();
    }
    if (closeSheet) {
      setSheetOpen(false);
    }
  };

  const activeQuestionAction = !props.onOpenNeed && askingKey ? shownActions.find((action) => action.key === askingKey) : undefined;
  const activeQuestion = activeQuestionAction ? questionOf(activeQuestionAction) : undefined;

  const openMilestones = milestones.filter((milestone) => !milestoneDone(milestone, entries));

  const stripContent = (closeSheet: boolean) => (
    <>
      {props.empty}
      {shownActions.length ? (
        <section className="k-st-sec" aria-label="Needs you">
          <h2 className="k-st-head">
            Needs you<span className="k-st-n k-st-needs">{shownActions.length}</span>
          </h2>
          {shownActions.map((action) => (
            <button key={action.key} type="button" className="k-st-row" title={action.where ? `${action.where} · ${action.title}` : action.title} onClick={() => openAction(action, closeSheet)}>
              <span className={`k-st-acc k-act-${action.kind}`} aria-hidden="true" />
              <span className="k-st-t">
                {action.where ? <b>{action.where}</b> : null}
                {action.title}
              </span>
              <StripChevron />
            </button>
          ))}
        </section>
      ) : null}
      {buildingCount ? (
        <section className="k-st-sec" aria-label="Building now">
          <h2 className="k-st-head">
            Building now<span className="k-st-n">{buildingCount}</span>
            <button
              type="button"
              className="k-st-link"
              onClick={() => {
                props.onBoard();
                if (closeSheet) {
                  setSheetOpen(false);
                }
              }}
            >
              Board →
            </button>
          </h2>
          {working.map((entry) => {
            const pct = progressPercent(entry);
            const phaseWord = standingOf(entry).word.split(' · ')[0];
            return (
              <button
                key={entry.slice.specPath}
                type="button"
                className="k-st-row"
                title={`${tagOf(entry.milestone)} · ${entry.n} ${entry.slice.title} — ${phaseWord}`}
                onClick={() => {
                  props.onSlice(entry.slice.specPath);
                  if (closeSheet) {
                    setSheetOpen(false);
                  }
                }}
              >
                <Spinner />
                <span className="k-st-t">
                  <b>
                    {tagOf(entry.milestone)} · {entry.n}
                  </b>
                  {entry.slice.title}
                </span>
                <span className="k-st-ph">{phaseWord}</span>
                <span className="k-st-pl" aria-hidden="true">
                  <i style={{ width: `${pct}%` }} />
                </span>
              </button>
            );
          })}
          {chats.map((chat) => (
            <button
              key={chat.sessionId}
              type="button"
              className="k-st-row"
              title={workingLine(chat.root) ?? `${chat.root.agent}: working`}
              onClick={() => {
                props.onChat(chat.sessionId);
                if (closeSheet) {
                  setSheetOpen(false);
                }
              }}
            >
              <Spinner />
              <span className="k-st-t">{chat.title}</span>
              <span className="k-st-ph">Chat</span>
            </button>
          ))}
        </section>
      ) : null}
      {!props.empty && !shownActions.length && !buildingCount ? <p className="k-st-quiet">Nothing needs you, and nothing is being built.</p> : null}
      <div className="k-st-more">
        <Disclosure label="Open more…" openLabel="Show less" open={moreOpen} onToggle={setMoreOpen}>
          {done.length ? (
            <section className="k-st-sec" aria-label="Done this week">
              <h2 className="k-st-head">
                Done this week<span className="k-st-n">{done.length}</span>
              </h2>
              {(allDone ? done : done.slice(0, DONE_SHOWN)).map((entry) => (
                <button
                  key={entry.slice.specPath}
                  type="button"
                  className="k-st-row"
                  title={entry.slice.delivered?.doesNow ?? entry.slice.title}
                  onClick={() => {
                    props.onSlice(entry.slice.specPath);
                    if (closeSheet) {
                      setSheetOpen(false);
                    }
                  }}
                >
                  <span className="k-map-dot k-map-dot-done" aria-hidden="true" />
                  <span className="k-st-t">
                    <b>
                      {tagOf(entry.milestone)} · {entry.n}
                    </b>
                    {entry.slice.reverts ? `Revert: ${entry.slice.title.replace(/^Revert\s+/, '')}` : entry.slice.title}
                  </span>
                </button>
              ))}
              {done.length > DONE_SHOWN && !allDone ? (
                <button type="button" className="k-st-link" onClick={() => setAllDone(true)}>
                  Show all {done.length}
                </button>
              ) : null}
            </section>
          ) : null}
          {openMilestones.length ? (
            <section className="k-st-sec" aria-label="Milestones">
              <h2 className="k-st-head">
                Milestones
                <button
                  type="button"
                  className="k-st-link"
                  onClick={() => {
                    props.onRoadmap();
                    if (closeSheet) {
                      setSheetOpen(false);
                    }
                  }}
                >
                  Roadmap →
                </button>
              </h2>
              {openMilestones.map((milestone) => {
                const { done: mDone, total } = milestoneProgress(milestone);
                const pct = total > 0 ? Math.max(4, Math.round((mDone / total) * 100)) : 0;
                const standing = milestoneStanding(milestone);
                const barTone = standing.tone === 'done' ? '' : ` k-bar-${standing.tone}`;
                return (
                  <button
                    key={milestone.id}
                    type="button"
                    className="k-st-ms"
                    title={`${tagOf(milestone)} ${milestone.title} · ${milestoneLine(milestone, entries, now)}`}
                    onClick={() => {
                      props.onMilestone(milestone.id);
                      if (closeSheet) {
                        setSheetOpen(false);
                      }
                    }}
                  >
                    <span className="k-st-ms-id">{tagOf(milestone)}</span>
                    <span className="k-st-ms-nm">{milestone.title}</span>
                    <span className={`k-bar${barTone}`} aria-hidden="true">
                      <i style={{ width: `${pct}%` }} />
                    </span>
                  </button>
                );
              })}
            </section>
          ) : null}
          <section className="k-st-sec" aria-label="Earlier chats">
            <h2 className="k-st-head">Earlier chats</h2>
            <button
              type="button"
              className="k-st-row"
              onClick={() => {
                props.onEarlier();
                if (closeSheet) {
                  setSheetOpen(false);
                }
              }}
            >
              <span className="codicon codicon-comment-discussion" aria-hidden="true" />
              <span className="k-st-t">Open earlier chats</span>
              <StripChevron />
            </button>
          </section>
        </Disclosure>
      </div>
    </>
  );

  return (
    <div className={`k-proj${props.narrow ? ' k-proj-narrow' : ''}`}>
      {activeQuestion && activeQuestionAction ? (
        <QuestionDrawer
          key={activeQuestionAction.key}
          question={activeQuestion}
          projectId={project.id}
          now={now}
          onClose={() => setAskingKey(null)}
          onSent={() => {
            setLocalSent((was) => [...was, sentKeyOf(activeQuestionAction)]);
            setAskingKey(null);
          }}
        />
      ) : null}
      {props.narrow && sheetOpen ? (
        <SlideOver label="Where the project is" auto sheet onClose={() => setSheetOpen(false)}>
          {(slots) => (
            <>
              {slots.title ? createPortal(<h2>Where the project is</h2>, slots.title) : null}
              {stripContent(true)}
            </>
          )}
        </SlideOver>
      ) : null}
      <div className="k-proj-body">
        <section className="k-conv" aria-label={`The conversation with ${lead}`}>
          <div className="k-conv-head">
            <span className="k-av" aria-hidden="true">
              {lead.charAt(0).toUpperCase()}
            </span>
            <b>{lead}</b>
            <span className="k-conv-sub">· the project’s one conversation</span>
            <span className="k-grow" />
            {props.pill}
            <Button variant="quiet" size="sm" onClick={props.onEarlier}>
              Earlier chats
            </Button>
          </div>
          {props.narrow ? (
            <button type="button" className="k-ctx-line" onClick={() => setSheetOpen(true)} aria-haspopup="dialog" aria-expanded={sheetOpen}>
              {shownActions.length ? <b>{shownActions.length} need you</b> : <span>Nothing needs you</span>}
              {buildingCount ? (
                <>
                  <span className="k-ctx-sep" aria-hidden="true">
                    ·
                  </span>
                  <Spinner />
                  <span>{buildingCount} being built</span>
                </>
              ) : null}
              <span className="k-grow" />
              <StripChevron className="k-ctx-chev" />
            </button>
          ) : null}
          {moving ? (
            <div className="k-conv-note" role="status">
              {line.milestone ? (
                <>
                  <b>
                    {tagOf(line.milestone)} {line.milestone.title}
                  </b>{' '}
                </>
              ) : null}
              {line.text}
            </div>
          ) : null}
          {props.conversation}
        </section>
        <aside className="k-side" aria-label="Where the project is">
          {stripContent(false)}
        </aside>
      </div>
    </div>
  );
}
