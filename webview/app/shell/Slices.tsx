import { useEffect, useState } from 'react';
import type { TokenSum, SliceEvent, SliceStep } from '../../../src/shared/contracts/slices';
import type { Bridge } from '../bridge';
import { Button } from '../Button';
import { ActionBar, PageTitle } from '../inside';
import { About, BarActions, ChatCard, CheckBadge, Code, KeyValue, KindMark, NowLine } from '../kit';
import { JobGit } from '../next/GitPanel';
import { useClock } from '../ui';
import { LINK_WORD, tagOf, lineOf, linksOf, standingOf, type SliceEntry } from './model';
import type { SliceDrawerTab } from './routeDrawers';
import { SliceUsage, tokenCount, tokensSaid } from '../efficiency/SliceUsage';
import { useSliceUsage } from '../efficiency/useSliceUsage';
import { TracedChain, type ChainTo } from '../roadmap/Chain';

/**
 * A slice's page has these views: what happened to it, step by step (Steps: it took the Activity tab's place, which
 * showed the same events), what waits on the owner with its plan, what shows its checks are met, what it changed,
 * where its work is in git, and the knowledge its agents were given.
 */
// (Overview first, then Steps: the owner, 2026-11-30. A caller may still open it on Steps, as a slice's card in a chat does)
export const SLICE_TABS: [SliceDrawerTab, string][] = [['overview', 'Overview'], ['steps', 'Steps'], ['evidence', 'Evidence'], ['changes', 'Changes'], ['git', 'Git'], ['knowledge', 'Knowledge'], ['usage', 'Usage']];

/**
 * Whether a slice has an Evidence tab: only one built on the old path (its record has no `core`); one with no record
 * never has. A slice of the new core is proved by its reviewers' verdict and Relay's own
 * runs of the tests (both on its Steps), so it has no Evidence tab: its checks, each with how it stands
 * (`checkStandingOf`), are on its Overview (decided for the owner 2026-11-30, docs/plans/relay-core.md).
 */
export const hasEvidenceTab = (slice: SliceEntry['slice']): boolean => !!slice.record && !slice.record.core;

/** The tabs a slice's page shows, in order. */
export const sliceTabsOf = (slice: SliceEntry['slice']): [SliceDrawerTab, string][] => SLICE_TABS.filter(([id]) => id !== 'evidence' || hasEvidenceTab(slice));
export { tokenCount, tokensSaid };

/** What a spend is made of: "12.0M in (10.0M from cache) · 400k out". */
export const tokenSplit = (sum: TokenSum): string => `${tokenCount(sum.input)} in${sum.cacheRead ? ` (${tokenCount(sum.cacheRead)} from cache)` : ''} · ${tokenCount(sum.output)} out`;


/** What can be done about a slice from its page. Each is one request. */
export interface SliceActions {
  retry(specPath: string): void;
  openChat(sessionId: string): void;
  /** Opens a file in Relay's viewer; at 'history': which slices and agents changed it, when and why. */
  openFile(path: string, at?: 'history'): void;
  openAgent(name: string): void;
  /** Opens a knowledge topic's page. */
  openTopic?(name: string): void;
  /** Deletes the slice, after asking once. */
  remove(specPath: string): void;
  /** "Fix it with Lead": a failed slice is handed to the agent in charge with everything known about it, then tried again by itself. */
  fix?(specPath: string): void;
  /** The owner settles a failure that was theirs to settle (allow the tests); then it is tried again. */
  settle?(specPath: string, action: 'switch' | 'allow'): void;
  /** "Let Lead re-plan the slice": its check and its builder could not settle it; Lead rewrites its plan and it is built again. */
  replan?(specPath: string): void;
  /** "Review plan": a chat with the agent in charge about this slice's plan, to talk it through or change it. */
  refine?(specPath: string): void;
  /** Builds it now if it can be, else queues it to start by itself as soon as it can (Build when ready). */
  buildWhenReady?(specPath: string): void;
  /** Takes it out of the queue. */
  unqueue?(specPath: string): void;
  /** Stops its build, after asking: its work is kept, and building it again carries on from there. Resolves false if cancelled or failed. */
  stop?(specPath: string): void | Promise<boolean>;
  /** Its builder did not build it, on purpose: it goes back to Planned, its copy removed. */
  putBack?(specPath: string): void;
  /** The owner's notes on lines of its change, sent together; resolves once sent (true) or refused. */
  notes?(specPath: string, text: string): Promise<boolean>;
  /** The owner opened a done slice: its dot on Home clears. */
  seen?(specPath: string): void;
  /** Revert a done slice: a new slice that takes its changes out; with `restore`, the owner's data from before it goes back too. */
  revert?(specPath: string, restore: boolean): void;
  /** Request changes on a done slice: a new slice in its milestone, with the owner's words as its brief, built at once. */
  changeDone?(specPath: string, text: string): void;
}

export { FailureCard, WordsBox } from './slices/FailureCard';
export { Dot, Num, StatusDot, SliceItem, workingLine, ChatItem, HOME_CLOSED, SliceList } from './slices/SliceList';
export { NeedPage, useSlice, RevertDialog } from './slices/NeedPage';
import { Waiting } from './slices/NeedPage';
export { SentBackList, Steps } from './slices/Overview';
export { Inline, checkStanding, checkStandingOf, checksCounted } from './slices/Evidence';
export { Timeline, Activity } from './slices/Activity';
export { knowledgeByAgent, notesKey } from './slices/Knowledge';
import { Overview, Steps } from './slices/Overview';
import { EvidenceTab, Inline, checkStandingOf, checksCounted } from './slices/Evidence';
import { StepsTab } from './slices/Activity';
import { KnowledgeTab, ChangesTab } from './slices/Knowledge';

/**
 * A slice started from a chat, as its card in the reply (stage 2, B.3), compact as every card in a chat is (the owner,
 * 2026-11-30; `ChatCard` decides what shows folded): how it stands, where it belongs and its title on one line, its
 * live steps, and its checks folded into one line. The header opens the slice in the drawer, where the rest of it is.
 * Change the plan (which stops it first when it is being built) and Stop are under the fold.
 */
export function SliceCard({ entry, act, now: given, onOpen }: { entry: SliceEntry; act: SliceActions; /** The time now; left out, the shared clock's (`useClock`). */ now?: number; onOpen(): void }) {
  const now = useClock(given);
  const { slice, milestone, phase } = entry;
  const stands = standingOf(entry);
  const building = phase === 'build' || phase === 'test' || phase === 'review';
  const checks = slice.checks ?? [];
  const evidence = slice.evidence ?? [];
  const standings = checks.map((check, index) => checkStandingOf(slice, check, index, evidence.filter((item) => item.checkId === check.id)));
  const counted = checksCounted(slice, standings);
  const rows = checks.map((check, index) => ({ key: check.id, text: <Inline text={check.text} />, ...(counted.built ? { word: standings[index].word, tone: standings[index].tone } : {}) }));
  const refine = !!act.refine && phase !== 'done';
  const changePlan = async () => {
    if (building && act.stop) {
      const stopped = await act.stop(slice.specPath);
      if (stopped === false) {
        return;
      }
    }
    act.refine?.(slice.specPath);
  };
  return (
    <ChatCard
      label={slice.title}
      chip={<span className={`k-chip${stands.tone === 'quiet' ? '' : ` k-chip-${stands.tone}`}`}>{stands.word}</span>}
      where={`${tagOf(milestone)} · ${entry.n}`}
      title={slice.title}
      strip={<Steps entry={entry} history={[]} now={now} />}
      // (where it is now, in one line under its strip: the one rule, `nowSaid`, for a slice of the new core)
      now={slice.record?.core?.now ? <NowLine now={slice.record.core.now} at={now} /> : undefined}
      fold={{
        label: `${rows.length} check${rows.length === 1 ? '' : 's'} · ${counted.text}`,
        rows,
        more:
          refine || (building && act.stop) ? (
            <div className="k-line">
              {refine ? <Button onClick={() => void changePlan()}>Change the plan</Button> : null}
              {building && act.stop ? <Button onClick={() => act.stop?.(slice.specPath)}>Stop</Button> : null}
            </div>
          ) : null,
      }}
      onOpen={onOpen}
    />
  );
}

/** The slice page: where it is, its title and its one line, and its tabs. */
export function SlicePage({ bridge, entry, tab: asked, onTab, act, history, now: given, entries = [], onSlice, projectRoot, onChain }: { /** Its project's folder and where a link of its chain goes; both given, the chain shows under its steps. */ projectRoot?: string; onChain?(to: ChainTo): void; bridge: Bridge; entry: SliceEntry; tab: SliceDrawerTab; onTab(tab: SliceDrawerTab): void; act: SliceActions; history: SliceEvent[]; /** The time now; left out, the shared clock's (`useClock`). */ now?: number; /** Every slice, for the ones it is linked to (stage 5). */ entries?: SliceEntry[]; onSlice?(specPath: string): void }) {
  const now = useClock(given);
  const { slice, milestone, phase } = entry;
  const links = linksOf(entry, entries);
  const usage = useSliceUsage(bridge, slice.specPath);
  const work = slice.record?.workChat ?? null;
  const runId = slice.copyRunId ?? slice.record?.runId ?? null;
  const stands = standingOf(entry);
  const said = slice.record?.core?.now ?? null;
  // (its tabs; one asked for that it does not have (Evidence, for a slice of the new core) opens its Overview)
  const tabs = sliceTabsOf(slice);
  const tab = tabs.some(([id]) => id === asked) ? asked : 'overview';
  // (a step of the strip clicked: the step of the timeline it opens, and how many times it was asked)
  const [focus, setFocus] = useState<{ step: SliceStep['step']; n: number } | undefined>(undefined);
  // (opening a done slice the owner has not looked at yet clears its dot on Home)
  const unseen = phase === 'done' && slice.delivered?.seen === false;
  useEffect(() => {
    if (unseen) {
      act.seen?.(slice.specPath);
    }
  }, [slice.specPath, unseen]);
  const heading = slice.reverts ? `Revert: ${slice.title.replace(/^Revert\s+/, '')}` : slice.title;
  return (
    <>
      <PageTitle>{`Slice · ${tagOf(milestone)} · ${entry.n}`}</PageTitle>
      {/* (its buttons are all in the bar, on every tab: its chat, Build when it can be built. No More menu (the owner,
          2026-11-28): a build is stopped from the Board or its chat, and a slice is taken out by asking Lead) */}
      <ActionBar>
        <BarActions
          actions={[
            // (a chat with Lead about this slice's plan, to talk it through or have it changed; not once it is done)
            slice.hasSpec && act.refine && phase !== 'done' ? { label: 'Review plan', icon: 'comment-discussion', title: 'Opens a chat with Lead about this plan: talk it through, or say what you want changed', run: () => act.refine?.(slice.specPath) } : null,
            // (the chat of whoever works on it now, else the one that last had something to show; none, no button: `workChat`)
            work ? { label: 'Open its work', title: `Opens ${work.agent}'s chat`, run: () => act.openChat(work.sessionId) } : null,
            // (a written plan, or a stopped build: built now if it can be, else as soon as it can; one already asked for can be taken back)
            (phase === 'plan' || phase === 'stopped') && slice.hasSpec && act.buildWhenReady && !slice.queued && { label: slice.blockedOn.length ? 'Build when ready' : 'Build', primary: true, title: slice.blockedOn.length ? `Starts by itself when ${slice.blockedOn.join(' and ')} ${slice.blockedOn.length > 1 ? 'are' : 'is'} in` : phase === 'stopped' ? 'Carries on from its kept work' : 'Starts it now, or as soon as a build slot frees', run: () => act.buildWhenReady?.(slice.specPath) },
            slice.queued && act.unqueue && { label: 'Take it out of the queue', title: 'It then waits for you to build it', run: () => act.unqueue?.(slice.specPath) },
          ]}
        />
      </ActionBar>
      <About
        // (where it belongs, then status chip, then 22/19px title, then outcome: Approach B header hierarchy)
        where={
          <>
            {milestone.title} · slice {entry.n}
            {slice.checkSize ? <> <CheckBadge size={slice.checkSize} /></> : null}
            {slice.record?.notProven ? ' · not proven by tests' : ''}
          </>
        }
        chip={<><span className={`k-chip${stands.tone === 'quiet' ? '' : ` k-chip-${stands.tone}`}`}>{stands.word}</span><KindMark kind={slice.kind} /></>}
        heading={heading}
        // (the slice it follows or reverts, and those that follow or revert it: a quiet link each, on both pages)
        after={links.map((link) => (
          <Button key={`${link.kind}:${link.entry.slice.specPath}`} to size="sm" className="k-follow" onClick={() => onSlice?.(link.entry.slice.specPath)}>
            {LINK_WORD[link.kind]} {link.entry.n} · {link.entry.slice.title}
          </Button>
        ))}
      >
        {phase === 'done' && slice.delivered ? null : slice.outcome || lineOf(slice)}
      </About>
      {/* (its steps while it is on its way, each opening its step of the timeline, and where it is now in one line under
          them; once done, every one is green and its chip says Done, and one line says how long it took) */}
      {phase === 'done' ? (
        said?.done ? <NowLine now={said} at={now} boxed /> : null
      ) : (
        <>
          <Steps entry={entry} history={history} now={now} onStep={(step) => (onTab('steps'), setFocus((was) => ({ step, n: (was?.n ?? 0) + 1 })))} />
          {said ? (
            <div className="k-now-pad">
              <NowLine now={said} at={now} />
            </div>
          ) : null}
        </>
      )}
      {projectRoot && onChain ? <TracedChain bridge={bridge} projectRoot={projectRoot} entry={entry} usage={usage} onChain={onChain} onUsage={() => onTab('usage')} /> : null}
      <Waiting bridge={bridge} entry={entry} act={act} alertsOnly />
      <div className="k-tabs" role="tablist">
        {tabs.map(([id, label]) => (
          <button type="button" key={id} role="tab" className="k-tab" aria-selected={tab === id} onClick={() => onTab(id)}>
            {label}
          </button>
        ))}
      </div>
      {tab === 'overview' ? <Overview bridge={bridge} entry={entry} act={act} now={now} reverted={links.some((link) => link.kind === 'revertedBy')} checks={!hasEvidenceTab(slice)} /> : null}
      {tab === 'evidence' ? <EvidenceTab entry={entry} act={act} now={now} /> : null}
      {tab === 'changes' ? <ChangesTab bridge={bridge} entry={entry} act={act} /> : null}
      {/* (Steps: what happened to it, grouped by its steps, the one it is in open) */}
      {tab === 'steps' ? <StepsTab bridge={bridge} entry={entry} act={act} now={now} focus={focus} /> : null}
      {tab === 'usage' ? <SliceUsage usage={usage} merged={phase === 'done'} /> : null}
      {tab === 'knowledge' ? <KnowledgeTab bridge={bridge} entry={entry} act={act} now={now} /> : null}
      {/* (Git: where it merges, then where its work is in git, flat hairline rows) */}
      {tab === 'git' ? (
        <div className="k-stack">
          <KeyValue
            rows={[
              // (a milestone branch only for one left by an earlier version: it is brought into the project as it is)
              ['Merges into', milestone.record ? <><Code>{milestone.record.branch}</Code>, then <Code>{milestone.record.baseBranch ?? 'your branch'}</Code></> : 'Your project, once it is proven'],
              ['Merged', slice.record?.mergeCommit ? <>Into <Code>{slice.record.mergedInto ?? 'your branch'}</Code> as <Code>{slice.record.mergeCommit}</Code></> : phase === 'done' ? 'Yes' : 'Not yet'],
            ]}
          />
          {runId ? <JobGit bridge={bridge} runId={runId} now={now} /> : <p className="rl-muted">It has no branch or build copy yet: they are made when it is built.</p>}
        </div>
      ) : null}
    </>
  );
}
