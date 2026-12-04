import { useCallback, useEffect, useState } from 'react';
import { useClock } from '../ui';
import type { Dashboard, Work } from '../../../src/shared/contracts/dashboard';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import { chatsAtWork, NEED_KINDS, projectNeedsSummary, type NeedKind } from '../../../src/shared/needs';
import { usePlan } from '../cockpit/Plan';
import { DialogHost } from '../dialogs';
import type { useFeedback } from '../feedback';
import { Button } from '../kit';
import { bridgeTo, closeBridge, type ProjectRow } from '../projects';
import { useView } from '../views';
import { feedOf, inboxActs, roadmapActs, sliceActs } from './acts';
import { ActionCards, DoneRows, homeActions, MilestoneBar, NeedDots, ProjectMark, WorkingRows, type HomeAction, type ProjectTag } from './Home';
import { doneThisWeek, inGroup, milestoneNow, tagOf, type SliceEntry } from './model';

/** One project's part of Home across every project, read over its own line to its engine. */
interface Feed {
  tag: ProjectTag;
  milestones: PlanMilestone[];
  entries: SliceEntry[];
  actions: HomeAction[];
  /** Count & kinds from the shared `projectNeedsSummary` (includes project chat asks so cards match Dock/Rail/ProjectSwitch). */
  needs: number;
  kinds: Record<NeedKind, number>;
  chats: Work[];
}

/** Where a thing opens once the window shows its project: "slice/<tab>/<path>", "chat/<id>", "milestone/<id>". */
type Open = (projectId: string, at?: string) => void;

/**
 * Reads one project for Home across every project: its plan, what its chats ask and what its agents do, from the
 * same views and with the same buttons as its own Home (./acts), on its own line (A.12). Draws nothing itself except
 * its dialog host so confirmation/input dialogs from another project open properly.
 */
function ProjectFeed({ row, feedback, onFeed, onOpen }: { row: ProjectRow; feedback: ReturnType<typeof useFeedback>; onFeed(id: string, feed: Feed): void; onOpen: Open }) {
  const [bridge, setBridge] = useState<ReturnType<typeof bridgeTo>>(undefined);
  useEffect(() => {
    const line = bridgeTo(row.id);
    setBridge(line);
    return () => {
      if (line) {
        closeBridge(row.id);
      }
    };
  }, [row.id]);
  if (!bridge) {
    return null;
  }
  return <Reader bridge={bridge} row={row} feedback={feedback} onFeed={onFeed} onOpen={onOpen} />;
}

function Reader({ bridge, row, feedback, onFeed, onOpen }: { bridge: NonNullable<ReturnType<typeof bridgeTo>>; row: ProjectRow; feedback: ReturnType<typeof useFeedback>; onFeed(id: string, feed: Feed): void; onOpen: Open }) {
  const plan = usePlan(bridge);
  const dashboard = useView<Dashboard>(bridge, 'dashboard');
  const openChat = (sessionId: string) => onOpen(row.id, `chat/${sessionId}`);
  useEffect(() => {
    if (!plan.plan) {
      return;
    }
    const act = { ...inboxActs(bridge, feedback, openChat), openUsage: () => onOpen(row.id, 'usage') };
    const roadmap = roadmapActs(bridge, feedback);
    const { entries, others } = feedOf(plan.plan, dashboard, act, roadmap, (id) => onOpen(row.id, `milestone/${id}`));
    const actions = homeActions(entries, others, {
      ...sliceActs(bridge, feedback),
      drop: sliceActs(bridge, feedback).remove,
      retry: roadmap.retry,
      open: (specPath) => onOpen(row.id, `slice/overview/${specPath}`),
    });
    const summary = projectNeedsSummary(plan.plan, dashboard);
    onFeed(row.id, { tag: { id: row.id, name: row.name, root: row.root }, milestones: plan.plan.milestones, entries, actions, needs: summary.count, kinds: summary.kinds, chats: chatsAtWork(dashboard) });
  }, [plan.plan, dashboard, row.name]);
  return <DialogHost bridge={bridge} />;
}

/**
 * Home across every project (the owner, 2026-11-27, mock-up docs/design/mockups/project-home.html): a card per
 * project (its milestone under way, what needs the owner, who is at work), then every project's Needs you,
 * Working now and Done this week together, each labelled with its project. A project's card opens it.
 */
export function AllHome({
  rows,
  feedback,
  now: given,
  onOpen,
  onAdd,
  needKey,
  onNeedKey,
  onInvalidNeed,
}: {
  rows: ProjectRow[];
  feedback: ReturnType<typeof useFeedback>;
  /** The time now; left out, the shared clock's (`useClock`). */
  now?: number;
  onOpen: Open;
  onAdd(): void;
  /** Controlled open need key (from URL `?need=...`). */
  needKey?: string | null;
  onNeedKey?(key: string | null, opts?: { replace?: boolean }): void;
  onInvalidNeed?(): void;
}) {
  const now = useClock(given);
  const [feeds, setFeeds] = useState<Record<string, Feed>>({});
  const onFeed = useCallback((id: string, feed: Feed) => setFeeds((current) => ({ ...current, [id]: feed })), []);
  const up = rows.filter((row) => row.up);
  const shown = rows.map((row) => ({ row, feed: feeds[row.id] }));
  const actions = shown
    .flatMap(({ feed }) => (feed ? feed.actions.map((action) => ({ ...action, project: feed.tag })) : []))
    .sort((a, b) => NEED_KINDS.indexOf(a.kind) - NEED_KINDS.indexOf(b.kind));
  const needsCount = shown.reduce((sum, { row, feed }) => sum + (feed ? feed.needs : (row.needs ?? 0)), 0);
  const agents = rows.reduce((sum, row) => sum + row.working, 0);
  const working = shown.flatMap(({ row, feed }) =>
    feed
      ? [
          ...inGroup(feed.entries, 'active').map((entry) => ({ project: feed.tag, entry, open: () => onOpen(row.id, `slice/overview/${entry.slice.specPath}`) })),
          ...feed.chats.map((chat) => ({ project: feed.tag, chat, open: () => onOpen(row.id, `chat/${chat.sessionId}`) })),
        ]
      : [],
  );
  const allDone = shown
    .flatMap(({ row, feed }) => (feed ? doneThisWeek(feed.entries, now).map((entry) => ({ project: feed.tag, entry, open: () => onOpen(row.id, `slice/overview/${entry.slice.specPath}`) })) : []))
    .sort((a, b) => (b.entry.slice.record?.mergedAt ?? b.entry.at ?? 0) - (a.entry.slice.record?.mergedAt ?? a.entry.at ?? 0));
  const done = allDone.slice(0, 8);
  const allDoneEntries = allDone.map((item) => item.entry);
  const asking = shown.filter(({ row, feed }) => (feed ? feed.needs : (row.needs ?? 0)) > 0).length;
  const allSettled = rows.every((row) => Boolean(row.problem) || (row.up && Boolean(feeds[row.id])));
  useEffect(() => {
    if (!needKey || !onInvalidNeed || !allSettled) {
      return;
    }
    const exists = actions.some((action) => `${action.project.id}:${action.key}` === needKey || action.key === needKey);
    if (!exists) {
      onInvalidNeed();
    }
  }, [needKey, onInvalidNeed, allSettled, actions]);
  return (
    <div className="k-home">
      {up.map((row) => (
        <ProjectFeed key={row.id} row={row} feedback={feedback} onFeed={onFeed} onOpen={onOpen} />
      ))}
      <header className="k-hhead">
        <span className="k-pmark k-pmark-all k-pmark-lg" aria-hidden="true">
          ALL
        </span>
        <div className="k-hhead-name">
          <h1>All projects</h1>
          <span className="k-hhead-path">
            {rows.length} project{rows.length === 1 ? '' : 's'} in Relay
          </span>
        </div>
        <Button icon="add" onClick={onAdd}>
          Add a project
        </Button>
      </header>
      <p className="k-hline">
        {needsCount ? (
          <>
            <b>
              {needsCount} thing{needsCount === 1 ? '' : 's'}
            </b>{' '}
            need{needsCount === 1 ? 's' : ''} you across {asking} project{asking === 1 ? '' : 's'}
          </>
        ) : (
          'Nothing needs you in any project'
        )}
        ; <b>{agents}</b> agent{agents === 1 ? ' is' : 's are'} at work.
      </p>
      <div className="k-pcards">
        {shown.map(({ row, feed }) => {
          const current = feed ? milestoneNow(feed.milestones) : undefined;
          const needs = feed ? feed.needs : (row.needs ?? 0);
          const kinds = feed ? feed.kinds : row.kinds;
          return (
            <button key={row.id} type="button" className="k-pcard" onClick={() => onOpen(row.id)} title={`Open ${row.name}`}>
              <span className="k-pcard-top">
                <ProjectMark project={{ id: row.id, name: row.name }} />
                <b>{row.name}</b>
              </span>
              {row.problem ? (
                <span className="k-pcard-bad">{row.problem}</span>
              ) : !row.up || !feed ? (
                <span className="k-pcard-line">Starting…</span>
              ) : current ? (
                <>
                  <span className="k-pcard-line">
                    <span>
                      {tagOf(current)} · {current.title}
                    </span>
                    {current.slices.length ? (
                      <span>
                        {feed.entries.filter((entry) => entry.milestone.id === current.id && entry.phase === 'done').length} / {current.slices.length}
                      </span>
                    ) : null}
                  </span>
                  <MilestoneBar milestone={current} entries={feed.entries} />
                </>
              ) : (
                <span className="k-pcard-line">{feed.milestones.length ? 'Every planned slice is in' : 'No roadmap yet'}</span>
              )}
              <span className="k-pcard-counts">
                {needs ? (
                  <span className="k-pcard-needs">
                    <NeedDots kinds={kinds} counts />
                    {needs} need{needs === 1 ? 's' : ''} you
                  </span>
                ) : (
                  <span>Nothing needs you</span>
                )}
                {row.working ? (
                  <span>
                    <span className="k-map-dot k-map-dot-work" aria-hidden="true" />
                    {row.working} at work
                  </span>
                ) : null}
              </span>
            </button>
          );
        })}
      </div>
      <div className="k-hgrid">
        <div className="k-hcol">
          <section className="k-hpart" aria-label="Needs you">
            <h2 className="k-hpart-head">
              Needs you<span className={`k-hpart-n${actions.length ? ' k-hpart-needs' : ''}`}>{actions.length}</span>
            </h2>
            <ActionCards actions={actions} projects openKey={needKey} onOpenKey={onNeedKey} />
          </section>
          <section className="k-hpart" aria-label="Working now">
            <h2 className="k-hpart-head">
              Working now<span className="k-hpart-n">{working.length}</span>
            </h2>
            <WorkingRows rows={working} now={now} empty="Nothing is being built or answered in any project." />
          </section>
        </div>
        <div className="k-hcol">
          <section className="k-hpart" aria-label="Done in the last 7 days">
            <h2 className="k-hpart-head">
              Done in the last 7 days<span className="k-hpart-n">{allDone.length}</span>
            </h2>
            <DoneRows rows={done} now={now} among={allDoneEntries} />
          </section>
        </div>
      </div>
    </div>
  );
}
