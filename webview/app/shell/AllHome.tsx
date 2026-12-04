import { useCallback, useEffect, useState } from 'react';
import { useClock } from '../ui';
import type { Dashboard, Work } from '../../../src/shared/contracts/dashboard';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import { chatsAtWork, NEED_KINDS, projectNeedsSummary, type NeedKind } from '../../../src/shared/needs';
import { usePlan } from '../cockpit/Plan';
import { DialogHost } from '../dialogs';
import type { useFeedback } from '../feedback';
import { ActionBar, PageTitle } from '../inside';
import { About, BarActions, Chip, Disclosure, Mark, Spinner } from '../kit';
import { bridgeTo, closeBridge, type ProjectRow } from '../projects';
import { useView } from '../views';
import { feedOf, inboxActs, roadmapActs, sliceActs } from './acts';
import { ActionCards, DoneRows, homeActions, MilestoneBar, NeedDots, Part, ProjectMark, WorkingRows, type HomeAction, type ProjectTag } from './Home';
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
  const summaryLine = [
    `${rows.length} project${rows.length === 1 ? '' : 's'}`,
    needsCount ? `${needsCount} thing${needsCount === 1 ? '' : 's'} need${needsCount === 1 ? 's' : ''} you across ${asking} project${asking === 1 ? '' : 's'}` : 'nothing needs you',
    agents ? `${agents} at work` : null,
  ].filter(Boolean).join(' · ');

  return (
    <div className="k-home">
      {up.map((row) => (
        <ProjectFeed key={row.id} row={row} feedback={feedback} onFeed={onFeed} onOpen={onOpen} />
      ))}
      <PageTitle>Home</PageTitle>
      <ActionBar>
        <BarActions actions={[{ label: 'Add project', icon: 'add', primary: true, run: onAdd }]} />
      </ActionBar>
      <div className="sf-col">
        <About where={summaryLine} />
        <Part title="Needs you" count={actions.length} needs>
          <ActionCards actions={actions} projects openKey={needKey} onOpenKey={onNeedKey} />
        </Part>
        <Part title="Projects" count={rows.length}>
          {rows.length ? (
            <div className="k-stack">
              {shown.map(({ row, feed }) => {
                const current = feed ? milestoneNow(feed.milestones) : undefined;
                const needs = feed ? feed.needs : (row.needs ?? 0);
                const kinds = feed ? feed.kinds : row.kinds;
                const doneSlices = current ? feed.entries.filter((entry) => entry.milestone.id === current.id && entry.phase === 'done').length : 0;
                const statusLine = row.problem
                  ? row.problem
                  : !row.up || !feed
                    ? 'Starting…'
                    : current
                      ? `${tagOf(current)} · ${current.title}${current.slices.length ? ` · ${doneSlices} of ${current.slices.length}` : ''}`
                      : feed.milestones.length
                        ? 'Every planned slice is in'
                        : 'No roadmap yet';
                return (
                  <button key={row.id} type="button" className="k-row" onClick={() => onOpen(row.id)} title={`Open ${row.name}`}>
                    <ProjectMark project={{ id: row.id, name: row.name }} size="lg" />
                    <span className="k-row-title">{row.name}</span>
                    <span className="k-row-when">
                      <span className="k-line">
                        {needs ? (
                          <Chip tone="needs">
                            <NeedDots kinds={kinds} />
                            {needs} need{needs === 1 ? 's' : ''} you
                          </Chip>
                        ) : null}
                        {row.working ? (
                          <Chip tone="work">
                            <Spinner />
                            {row.working}
                          </Chip>
                        ) : null}
                        <Mark of={row.problem ? 'bad' : row.working ? 'work' : 'next'} />
                      </span>
                    </span>
                    <span className="k-row-sub">
                      <span>{statusLine}</span>
                      {current && feed ? <MilestoneBar milestone={current} entries={feed.entries} /> : null}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : (
            <p className="k-hempty">No projects yet. Add one to get started.</p>
          )}
        </Part>
        {working.length ? (
          <Part title="Working now" count={working.length}>
            <WorkingRows rows={working} now={now} empty="Nothing is being built or answered in any project." />
          </Part>
        ) : null}
        {allDone.length ? (
          <div>
            <Disclosure label={`Done in the last 7 days · ${allDone.length}`} openLabel="Hide done this week">
              <DoneRows rows={done} now={now} among={allDoneEntries} />
            </Disclosure>
          </div>
        ) : null}
      </div>
    </div>
  );
}
