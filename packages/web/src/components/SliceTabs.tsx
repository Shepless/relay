import { readPlan, type RpcOutput, type SliceId, type SliceStatus } from '@relay-v3/contract';
import { useMemo, useState, type ReactNode } from 'react';
import { optimistic } from '../transport/rpc';
import { useTransport } from '../transport/react';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { ChatMarkdown } from './ChatMarkdown';
import { AttachmentChips } from './RecordAttachments';
import { Chip, Stat, StatGrid } from './relay/Extras';
import { Checkbox } from './relay/Form';
import { EmptyState, Panel, PanelRow, StatusRow } from './relay/Panel';
import { SliceStatusBadge, StatusBadge, type StatusTone } from './relay/Status';
import { DiffCount, type SliceDiff } from './diff/SliceChangesTab';
import { duration, type TranscriptStep } from './SliceStepTrack';
import { messageOf } from '../transport/error';

/**
 * A slice's body in four tabs: Overview (outcome, the facts strip, tasks, the rest of the plan), Checks & Evidence
 * (the latest verdict and each check with what proves it), Changes (its diff, drawn by `diff/`), and Activity (events and runs, grouped by revision). The
 * tab row itself sits in the inspector's header, so the slide-over holds which tab is shown and this file draws it.
 */

type Detail = RpcOutput<'pipeline.slice'>;
type Plan = ReturnType<typeof readPlan>;
export type Run = RpcOutput<'pipeline.runs'>['runs'][number];

/** A slice this one waits on: its place on the roadmap and where it stands. */
export interface SliceDep {
  readonly sliceId: SliceId;
  readonly place: string;
  readonly status: SliceStatus;
}

export type SliceTab = 'overview' | 'checks' | 'changes' | 'activity';

/** The tab row's items: Checks & Evidence counts the checks met, and shortens to Checks where three tabs share a phone's width. */
export function sliceTabItems(detail: Detail, short: boolean, diff: SliceDiff['diff']) {
  const met = detail.checks.filter((check) => check.status === 'met').length;
  return [
    { value: 'overview', label: 'Overview' },
    { value: 'checks', label: short ? 'Checks' : 'Checks & Evidence', count: `${met}/${detail.checks.length}` },
    { value: 'changes', label: 'Changes', ...(diff === null ? {} : { count: <DiffCount diff={diff} short={short} /> }) },
    { value: 'activity', label: 'Activity' },
  ] as const;
}

interface SliceTabPanelProps {
  readonly projectId: string;
  readonly tab: SliceTab;
  readonly onTab: (tab: SliceTab) => void;
  readonly detail: Detail;
  /** Where the slice stands, from `sliceStatusOf`. */
  readonly status: SliceStatus;
  /** The slice's plan Markdown, until it is read undefined (empty when it could not be read). */
  readonly plan: string | undefined;
  /** The slice's runs, newest first, or null while they are read. */
  readonly runs: readonly Run[] | null;
  readonly deps: readonly SliceDep[];
  readonly onOpenSlice: (sliceId: SliceId) => void;
  readonly onError: (message: string) => void;
  /** Opens a step's transcript. */
  readonly onOpenTranscript: (step: TranscriptStep) => void;
  /** Where the slice sits (`M6 · 07k`), named by the Attach picker. */
  readonly place?: string | undefined;
  /** Its milestone (`M6`), marking the records it inherits from there. */
  readonly milestoneLabel?: string | undefined;
}

export function SliceTabPanel({ projectId, tab, onTab, detail, status, plan, runs, deps, onOpenSlice, onError, onOpenTranscript, place, milestoneLabel }: SliceTabPanelProps) {
  const read = useMemo(() => (plan === undefined ? null : readPlan(plan)), [plan]);
  return (
    <>
      {(tab === 'overview' || tab === 'checks') && read === null && <p className="text-muted-foreground">Loading the plan…</p>}
      {tab === 'overview' && read !== null && (
        <>
          <Outcome text={read.outcome} />
          <AttachmentChips variant="section" projectId={projectId} target={{ target: 'slice', sliceId: detail.sliceId }} attachments={detail.attachments ?? []}
            targetLabel={place} milestoneLabel={milestoneLabel} onError={onError} />
          <FactStrip detail={detail} status={status} runs={runs} deps={deps} onOpenSlice={onOpenSlice} onChecks={() => onTab('checks')} />
          <Tasks projectId={projectId} detail={detail} tasks={read.tasks} onError={onError} />
          <PlanNotes sections={read.extraSections} />
        </>
      )}
      {tab === 'checks' && read !== null && <ChecksTab detail={detail} checks={read.checks} />}
      {tab === 'activity' && <ActivityTab projectId={projectId} detail={detail} runs={runs ?? []} onOpenTranscript={onOpenTranscript} />}
    </>
  );
}

const Label = ({ children }: { readonly children: ReactNode }) => <span className="text-[11px] tracking-[.04em] text-muted-foreground uppercase">{children}</span>;

const Outcome = ({ text }: { readonly text: string }) =>
  text !== '' && (
    <section aria-label="Outcome" className="flex flex-col gap-1 text-[13.5px] leading-relaxed">
      <Label>Outcome</Label><p className="whitespace-pre-wrap">{text}</p>
    </section>
  );

const ago = (at: number): string => `${duration(Date.now() - at)} ago`;

/** When the slice ran, by where it stands: its place in the queue, when it merged, when its newest run started. */
function timingOf(status: SliceStatus, runs: readonly Run[] | null): string {
  if (status.kind === 'queued' && status.queuePosition !== null) return `#${status.queuePosition} in queue`;
  const newest = runs?.[0];
  if (status.kind === 'merged' || status.kind === 'released') return newest?.endedAt == null ? 'Merged' : `Merged ${ago(newest.endedAt)}`;
  return newest === undefined ? 'Not started' : `Started ${ago(newest.startedAt)}`;
}

type Revision = Detail['revisions'][number];
const newest = (revisions: readonly Revision[]): Revision | null =>
  revisions.reduce<Revision | null>((latest, each) => (latest === null || each.n > latest.n ? each : latest), null);
const revisionName = (revision: Revision): string => [`Rev ${revision.n}`, ...(revision.commit === null ? [] : [revision.commit.slice(0, 7)])].join(' · ');

/** A fact's own button (a dependency, the checks): at least 44px tall on a phone. */
const pill = 'cursor-pointer rounded-md border border-border px-1.5 py-0.5 text-[11px] tabular-nums hover:border-muted-foreground/60 max-md:min-h-11';

interface FactStripProps extends Pick<SliceTabPanelProps, 'detail' | 'status' | 'runs' | 'deps' | 'onOpenSlice'> {
  readonly onChecks: () => void;
}

function FactStrip({ detail, status, runs, deps, onOpenSlice, onChecks }: FactStripProps) {
  const revision = newest(detail.revisions);
  const met = detail.checks.filter((check) => check.status === 'met').length;
  const total = detail.checks.length;
  return (
    <StatGrid cols={4} framed>
      <Stat label="Depends on" value={deps.length === 0 ? 'None' : (
        <span className="flex flex-wrap gap-1">
          {deps.map((dep) => (
            <button key={dep.sliceId} type="button" className={cn(pill, 'flex max-w-full flex-wrap items-center gap-1.5')} onClick={() => onOpenSlice(dep.sliceId)}>
              {dep.place}<SliceStatusBadge status={dep.status} />
            </button>
          ))}
        </span>
      )} />
      <Stat label="Revision" value={revision === null ? 'Not built yet' : <span className="text-xs">{revisionName(revision)}</span>} />
      <Stat label="Checks" value={total === 0 ? 'None' : (
        <button type="button" className={cn(pill, met === total && 'border-success/40 text-success')} onClick={onChecks}>{`${met} / ${total} met`}</button>
      )} />
      <Stat label="Timing" value={timingOf(status, runs)} />
    </StatGrid>
  );
}

function Tasks({ projectId, detail, tasks, onError }: { readonly projectId: string; readonly detail: Detail; readonly tasks: Plan['tasks']; readonly onError: (message: string) => void }) {
  const socket = useTransport();
  const [ticks, setTicks] = useState<{ readonly basis: readonly number[]; readonly over: ReadonlyMap<number, boolean> }>({ basis: detail.tasksDone, over: new Map() });
  // a new ticked list from the view is the truth: what was ticked here has either landed in it or been overtaken
  if (ticks.basis !== detail.tasksDone) setTicks({ basis: detail.tasksDone, over: new Map() });
  if (tasks.length === 0) return null;
  const ticked = (task: number) => ticks.over.get(task) ?? detail.tasksDone.includes(task);
  const set = (task: number, done: boolean) => setTicks((now) => ({ ...now, over: new Map(now.over).set(task, done) }));
  const tick = (task: number, done: boolean) =>
    void optimistic({ apply: () => set(task, done), rollback: () => set(task, !done), commit: () => socket.call('roadmap.tick', { sliceId: detail.sliceId, task, done }, projectId) })
      .catch((error: unknown) => onError(messageOf(error)));
  const done = tasks.filter((_, at) => ticked(at + 1)).length;
  return (
    <Panel title="Tasks" count={`${done}/${tasks.length}`}>
      {tasks.map((task, at) => {
        const position = at + 1; // the engine numbers a slice's tasks from 1
        return (
          <PanelRow key={position} top>
            <Checkbox checked={ticked(position)} onCheckedChange={(next) => tick(position, next)}>
              <span className={cn(ticked(position) && 'text-muted-foreground line-through')}>{task}</span>
            </Checkbox>
          </PanelRow>
        );
      })}
    </Panel>
  );
}

function Disclosure({ summary, children }: { readonly summary: string; readonly children: ReactNode }) {
  return (
    <details className="rounded-md border border-border/60 px-3 py-1.5 [&[open]>summary]:mb-1.5">
      <summary className="cursor-pointer text-xs text-muted-foreground select-none max-md:flex max-md:min-h-11 max-md:items-center">{summary}</summary>
      {children}
    </details>
  );
}

const noCards = () => null;

function PlanNotes({ sections }: { readonly sections: Plan['extraSections'] }) {
  if (sections.length === 0) return null;
  return <Disclosure summary="Full plan notes"><ChatMarkdown text={sections.map(({ heading, body }) => `## ${heading}\n\n${body}`).join('\n\n')} streaming={false} renderCard={noCards} /></Disclosure>;
}

type Said = readonly [word: string, tone: StatusTone];
const OUTCOME: Readonly<Record<NonNullable<Revision['outcome']>, Said>> = {
  approved: ['Approved', 'completed'], approved_with_fixes: ['Approved with fixes', 'completed'], changes: ['Changes', 'retrying'], needs_decision: ['Needs decision', 'needs_user'],
};
const CHECK: Readonly<Record<Detail['checks'][number]['status'], Said>> = { met: ['Met', 'completed'], 'not-met': ['Not met', 'failed'], unknown: ['Pending', 'planned'] };
/** A word in its tone, as every status in the drawer is said (its glyph already leads the row). */
const SaidBadge = ({ said: [word, tone] }: { readonly said: Said }) => <StatusBadge tone={tone} icon={false}>{word}</StatusBadge>;

/** What sits under a row's line: its own text and evidence, inset to the row's padding. */
const Under = ({ children }: { readonly children: ReactNode }) => <div className="flex flex-col gap-2 px-4 pt-0 pb-3 text-[13px]">{children}</div>;

function ChecksTab({ detail, checks }: { readonly detail: Detail; readonly checks: Plan['checks'] }) {
  const verdict = newest(detail.revisions.filter((each) => each.outcome !== null));
  const byCheck = new Map<string | null, Detail['evidence'][number][]>();
  for (const each of detail.evidence) byCheck.set(each.checkId, [...(byCheck.get(each.checkId) ?? []), each]);
  const loose = byCheck.get(null) ?? [];
  return (
    <>
      {verdict?.outcome != null && (
        <Panel title="Verdict">
          <div>
            <StatusRow layout="stacked" tone={OUTCOME[verdict.outcome][1]} title={OUTCOME[verdict.outcome][0]} code={revisionName(verdict)} />
            {verdict.outcomeText !== null && <Under><p className="whitespace-pre-wrap">{verdict.outcomeText}</p></Under>}
          </div>
        </Panel>
      )}
      {detail.checks.length === 0 ? <EmptyState size="inline" description="No checks." /> : (
        <Panel title="Checks" count={detail.checks.length}>
          {detail.checks.map((check) => {
            const items = byCheck.get(check.checkId) ?? [];
            const reason = check.reason ?? (check.status === 'unknown' ? 'Not ruled yet' : null);
            return (
              <div key={check.checkId} data-check={check.checkId}>
                <StatusRow layout="stacked" tone={CHECK[check.status][1]} code={check.n} title={checks.get(check.checkId) ?? check.checkId} badge={<SaidBadge said={CHECK[check.status]} />} />
                {(reason !== null || items.length > 0) && (
                  <Under>
                    {reason !== null && <span className="text-xs text-muted-foreground">{reason}</span>}
                    <Evidence items={items} />
                  </Under>
                )}
              </div>
            );
          })}
        </Panel>
      )}
      {loose.length > 0 && <Panel title="Slice evidence"><Under><Evidence items={loose} /></Under></Panel>}
    </>
  );
}

/** The last lines of a failure's output, open to read; the full text stays behind the Evidence disclosure. */
const TAIL_LINES = 12;
export function FailureTail({ text }: { readonly text: string }) {
  if (text.trim() === '') return null;
  return <pre aria-label="Failure output" className="max-h-48 overflow-auto rounded-md bg-muted/40 p-2 font-mono text-[11px] break-words whitespace-pre-wrap">{text.trimEnd().split('\n').slice(-TAIL_LINES).join('\n')}</pre>;
}

/** A review's findings, one line each. */
const Findings = ({ findings }: { readonly findings: readonly string[] | undefined }) =>
  findings !== undefined && findings.length > 0 && <ul aria-label="Findings" className="list-disc pl-5 text-[12px]">{findings.map((finding, at) => <li key={at}>{finding}</li>)}</ul>;

/** The newest evidence's output (and findings) shown open when it failed (a later pass closes it); every piece, in full, behind its disclosure. */
function Evidence({ items }: { readonly items: readonly Detail['evidence'][number][] }) {
  if (items.length === 0) return null;
  // items come newest first, so on a tie in time the first one seen stays the newest
  const latest = items.reduce((newest, each) => (each.at > newest.at ? each : newest));
  return (
    <>
      {latest.result === 'failed' && <><FailureTail text={latest.text} /><Findings findings={latest.findings} /></>}
      <Disclosure summary="Evidence">
        <ul className="flex flex-col gap-2">
          {items.map((each) => (
            <li key={each.id} className="flex flex-col gap-1">
              <pre className="font-mono text-[11px] break-words whitespace-pre-wrap">{each.text}</pre>
              <Findings findings={each.findings} />
              {each.files.length > 0 && <span className="flex flex-wrap gap-1">{each.files.map((file) => <Chip key={file} code>{file}</Chip>)}</span>}
            </li>
          ))}
        </ul>
      </Disclosure>
    </>
  );
}

const RUN_TONE: Readonly<Record<Run['status'], StatusTone>> = { running: 'building', succeeded: 'completed', failed: 'failed', stopped: 'archived' };
interface Entry { readonly at: number; readonly kind: string; readonly tone: StatusTone; readonly detail: string; readonly steps?: readonly TranscriptStep[] }
const LONG = 160;
const when = (at: number): string => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** Events and runs as one newest-first list, grouped under the newest revision put up before each. */
function timeline(events: Detail['events'], runs: readonly Run[], revisions: Detail['revisions']): { revision: number | null; entries: Entry[] }[] {
  const entries: Entry[] = [
    ...events.map((event) => ({ at: event.at, kind: event.kind, tone: 'planned' as const, detail: event.detail })),
    ...runs.map((run) => ({ at: run.startedAt, kind: run.status, tone: RUN_TONE[run.status], detail: `${run.step ?? 'Run'} run`, steps: (run.steps ?? []).filter((step) => step.sessionId != null) })),
  ].sort((a, b) => b.at - a.at);
  const newestFirst = [...revisions].sort((a, b) => b.at - a.at);
  const groups: { revision: number | null; entries: Entry[] }[] = [];
  for (const entry of entries) {
    const revision = newestFirst.find((each) => each.at <= entry.at)?.n ?? null;
    const last = groups.at(-1);
    if (last?.revision === revision) last.entries.push(entry);
    else groups.push({ revision, entries: [entry] });
  }
  return groups;
}

/** A run's steps that ran in a session, each opening its transcript (a dual review shows both reviewers). */
function RunSteps({ steps, onOpen }: { readonly steps: readonly TranscriptStep[]; readonly onOpen: (step: TranscriptStep) => void }) {
  return (
    <ul aria-label="Run steps" className="flex flex-wrap gap-1">
      {steps.map((step, at) => (
        <li key={`${step.name}-${at}`}>
          <button type="button" className={pill} onClick={() => onOpen(step)}>{`${step.name} transcript`}</button>
        </li>
      ))}
    </ul>
  );
}

function ActivityTab({ projectId, detail, runs, onOpenTranscript }: { readonly projectId: string; readonly detail: Detail; readonly runs: readonly Run[]; readonly onOpenTranscript: (step: TranscriptStep) => void }) {
  const socket = useTransport();
  const [older, setOlder] = useState<{ readonly events: Detail['events']; readonly more: boolean } | null>(null);
  const [load, setLoad] = useState<{ readonly busy: boolean; readonly error: string | null }>({ busy: false, error: null });
  const events = [...detail.events, ...(older?.events ?? [])];
  const more = older === null ? detail.more : older.more;
  // the view holds the newest page; older pages are read from the oldest event shown, one page at a time
  const loadOlder = () => {
    setLoad({ busy: true, error: null });
    void socket.call('pipeline.slice', { sliceId: detail.sliceId, before: events.at(-1)?.at ?? 0 }, projectId).then((page) => {
      setOlder((now) => ({ events: [...(now?.events ?? []), ...page.events], more: page.more })); setLoad({ busy: false, error: null });
    }, (failure: unknown) => setLoad({ busy: false, error: messageOf(failure) }));
  };
  const groups = timeline(events, runs, detail.revisions);
  if (groups.length === 0) return <EmptyState size="inline" description="No activity yet." />;
  return (
    <>
      {groups.map(({ revision, entries }) => (
        <Panel key={revision ?? 'before'} {...(revision === null ? {} : { title: `Revision ${revision}` })}>
          {entries.map((entry, at) => (
            <div key={`${entry.at}-${at}`} data-entry={entry.kind}>
              <StatusRow tone={entry.tone} title={entry.detail.split('\n', 1)[0]} badge={<StatusBadge tone={entry.tone} icon={false}>{entry.kind}</StatusBadge>} cue={when(entry.at)} />
              {entry.steps !== undefined && entry.steps.length > 0 && <Under><RunSteps steps={entry.steps} onOpen={onOpenTranscript} /></Under>}
              {(entry.detail.length > LONG || entry.detail.includes('\n')) && <Under><Disclosure summary="Details"><pre className="font-mono text-[11px] break-words whitespace-pre-wrap">{entry.detail}</pre></Disclosure></Under>}
            </div>
          ))}
        </Panel>
      ))}
      {load.error !== null && <p className="text-destructive">{load.error}</p>}
      {more && <Button size="sm" variant="ghost" className="cursor-pointer self-start max-md:min-h-11" disabled={load.busy} onClick={loadOlder}>Load older</Button>}
    </>
  );
}
