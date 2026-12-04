import { useState, type ReactNode } from 'react';
import { useClock } from '../ui';
import type { Work } from '../../../src/shared/contracts/dashboard';
import type { CoreView } from '../../../src/shared/contracts/core';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import { movingSaid, readySaid } from '../../../src/shared/core';
import { Button } from '../kit';
import { ActionCards, DoneRows, MilestoneBar, Part, ProjectMark, WorkingRows, type HomeAction, type ProjectTag } from './Home';
import { doneThisWeek, inGroup, milestoneDone, milestoneLine, projectLine, runSaid, tagOf, type SliceEntry } from './model';

export { runSaid };

/** How many slices "Done in the last 7 days" shows before "Show all". */
export const DONE_SHOWN = 5;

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
  /** A window too narrow for two columns: where the project is goes under the conversation. */
  narrow?: boolean;
}

/**
 * The Lead page (the owner, 2026-11-29, mock-up docs/design/mockups/first-use-fixes.html, screens A): one slim
 * line on the project (its mark, its name, whether it runs, where it is); then the one conversation with the agent
 * in charge, and beside it a narrow column on where the project is: Needs you, Working now, Done in the last 7 days
 * (the latest five) and Milestones. A part with nothing in it is not shown. What is next to build is not here:
 * Build and "Plan it" are on the Roadmap, the Board and a slice's page.
 */
export function ProjectPage(props: ProjectPageProps) {
  const { project, milestones, entries, actions, chats, lead } = props;
  const now = useClock(props.now);
  const [allDone, setAllDone] = useState(false);
  const working = inGroup(entries, 'active');
  // (moved to the new core by Relay, or a project just added whose first check is under way: the one readiness line, `readySaid`)
  const ready = readySaid(props.core, now);
  const moving = movingSaid(props.core, now) ?? (ready?.state === 'checking' ? ready.text : undefined);
  const line = projectLine(milestones, entries, { needs: actions.length, chats: chats.length, moving });
  const done = doneThisWeek(entries, now);
  const run = runSaid(props.product);
  return (
    <div className={`k-proj${props.narrow ? ' k-proj-narrow' : ''}`}>
      <header className="k-proj-head">
        <ProjectMark project={project} />
        <h1>{project.name}</h1>
        <button type="button" className="k-hprod" onClick={props.onRun} title={run.note ? `Open App Preview · ${run.note}` : 'Open App Preview'}>
          <span className={`k-map-dot k-map-dot-${run.tone}`} aria-hidden="true" />
          {run.word}
          {run.url ? <span className="k-hprod-url">{run.url}</span> : null}
        </button>
        {milestones.length || moving ? (
          <p className="k-hline">
            {line.milestone ? (
              <>
                <b>
                  {tagOf(line.milestone)} {line.milestone.title}
                </b>{' '}
              </>
            ) : null}
            {line.text}
          </p>
        ) : null}
      </header>
      <div className="k-proj-body">
        <section className="k-conv" aria-label={`The conversation with ${lead}`}>
          <div className="k-conv-head">
            <span className="k-av" aria-hidden="true">
              {lead.charAt(0).toUpperCase()}
            </span>
            <b>{lead}</b>
            <span className="k-grow" />
            {props.pill}
            <Button variant="quiet" size="sm" onClick={props.onEarlier}>
              Earlier chats
            </Button>
          </div>
          {props.conversation}
        </section>
        <aside className="k-side" aria-label="Where the project is">
          {props.empty}
          {/* (a part with nothing in it is not shown: the line at the top says, once, that nothing needs you or is being built) */}
          {actions.length ? (
            <Part title="Needs you" count={actions.length} needs>
              <ActionCards
                actions={actions}
                projectId={project.id}
                openKey={props.needKey}
                onOpenKey={props.onOpenNeed}
                sentKeys={props.sentNeedKeys}
                renderDrawer={!props.onOpenNeed}
              />
            </Part>
          ) : null}
          {working.length + chats.length ? (
            <Part title="Working now" count={working.length + chats.length} link={{ label: 'Board', run: props.onBoard }}>
              <WorkingRows rows={[...working.map((entry) => ({ entry, open: () => props.onSlice(entry.slice.specPath) })), ...chats.map((chat) => ({ chat, open: () => props.onChat(chat.sessionId) }))]} now={now} empty="" />
            </Part>
          ) : null}
          {done.length ? (
            <Part title="Done in the last 7 days" count={done.length}>
              <DoneRows rows={(allDone ? done : done.slice(0, DONE_SHOWN)).map((entry) => ({ entry, open: () => props.onSlice(entry.slice.specPath) }))} now={now} among={done} />
              {done.length > DONE_SHOWN && !allDone ? (
                <div className="k-more">
                  <Button variant="quiet" size="sm" onClick={() => setAllDone(true)}>
                    Show all {done.length}
                  </Button>
                </div>
              ) : null}
            </Part>
          ) : null}
          {milestones.length ? (
            <Part title="Milestones" link={{ label: 'Roadmap', run: props.onRoadmap }}>
              <div className="k-mlist">
                {milestones.map((milestone) =>
                  // (a finished milestone is one quiet line: its bar, its count and "Done" would say the same thing three times)
                  milestoneDone(milestone, entries) ? (
                    <button key={milestone.id} type="button" className="k-mrow k-mrow-done" onClick={() => props.onMilestone(milestone.id)}>
                      <span className="k-mrow-top">
                        <span className="k-mrow-id">{tagOf(milestone)}</span>
                        <b>{milestone.title}</b>
                        <span className="k-mrow-line">{milestoneLine(milestone, entries, now)}</span>
                      </span>
                    </button>
                  ) : (
                    <button key={milestone.id} type="button" className={`k-mrow${milestone === line.milestone ? ' k-mrow-now' : ''}`} onClick={() => props.onMilestone(milestone.id)}>
                      <span className="k-mrow-top">
                        <span className="k-mrow-id">{tagOf(milestone)}</span>
                        <b>{milestone.title}</b>
                        {milestone.slices.length ? (
                          <span className="k-mrow-n">
                            {milestone.slices.filter((slice) => entries.some((entry) => entry.slice === slice && entry.phase === 'done')).length} / {milestone.slices.length}
                          </span>
                        ) : null}
                      </span>
                      <MilestoneBar milestone={milestone} entries={entries} />
                      <span className="k-mrow-line">{milestoneLine(milestone, entries, now)}</span>
                    </button>
                  ),
                )}
              </div>
            </Part>
          ) : null}
        </aside>
      </div>
    </div>
  );
}
