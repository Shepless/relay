import { readPlan, type RpcOutput, type SliceId, type SliceStatus } from '@relay-v3/contract';
import { useMemo, useState, type ReactNode } from 'react';
import { optimistic } from '../transport/rpc';
import { useTransport } from '../transport/react';
import { Button } from '../ui/button';
import { ButtonGroup } from '../ui/button-group';
import { Checkbox } from '../ui/checkbox';
import { cn } from '../ui/cn';
import { ChatMarkdown } from './ChatMarkdown';
import { AttachmentChips } from './RecordAttachments';
import { duration } from './SliceStepTrack';
import { SliceStatusBadge, StatusBadge } from '../ui/status-badge';
import type { StatusTone } from '../ui/status-dot';
import { messageOf } from '../transport/error';

/**
 * A slice's body in three tabs: Overview (outcome, the facts strip, tasks, the rest of the plan), Checks & Evidence
 * (the latest verdict and each check with what proves it), and Activity (events and runs, grouped by revision).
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

interface SliceTabsProps {
  readonly projectId: string;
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
  /** Where the slice sits (`M6 · 07k`), named by the Attach picker. */
  readonly place?: string | undefined;
  /** Its milestone (`M6`), marking the records it inherits from there. */
  readonly milestoneLabel?: string | undefined;
}

type Tab = 'overview' | 'checks' | 'activity';

export function SliceTabs({ projectId, detail, status, plan, runs, deps, onOpenSlice, onError, place, milestoneLabel }: SliceTabsProps) {
  const [tab, setTab] = useState<Tab>('overview');
  const read = useMemo(() => (plan === undefined ? null : readPlan(plan)), [plan]);
  const tabs = [
    { value: 'overview', label: 'Overview' },
    { value: 'checks', label: `Checks & Evidence ${detail.checks.length}` },
    { value: 'activity', label: 'Activity' },
  ] as const;
  return (
    <>
      <ButtonGroup label="Slice section" options={tabs} value={tab} onChange={setTab} className="[&>button]:cursor-pointer" />
      {tab !== 'activity' && read === null && <p className="text-muted-foreground">Loading the plan…</p>}
      {tab === 'overview' && read !== null && (
        <>
          <Outcome text={read.outcome} />
          <AttachmentChips variant="section" projectId={projectId} target={{ target: 'slice', sliceId: detail.sliceId }} attachments={detail.attachments ?? []}
            targetLabel={place} milestoneLabel={milestoneLabel} onError={onError} />
          <FactStrip detail={detail} status={status} runs={runs} deps={deps} onOpenSlice={onOpenSlice} onChecks={() => setTab('checks')} />
          <Tasks projectId={projectId} detail={detail} tasks={read.tasks} onError={onError} />
          <PlanNotes sections={read.extraSections} />
        </>
      )}
      {tab === 'checks' && read !== null && <ChecksTab detail={detail} checks={read.checks} />}
      {tab === 'activity' && <ActivityTab projectId={projectId} detail={detail} runs={runs ?? []} />}
    </>
  );
}

const Label = ({ children }: { readonly children: ReactNode }) => <span className="text-[11px] tracking-[.04em] text-muted-foreground uppercase">{children}</span>;

const Outcome = ({ text }: { readonly text: string }) =>
  text !== '' && (
    <section aria-label="Outcome" className="flex flex-col gap-1 rounded-lg border border-border bg-muted/40 p-3.5 text-[13.5px] leading-relaxed">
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

const pill = 'cursor-pointer rounded-md border border-border px-1.5 py-0.5 font-mono text-[11px] hover:border-muted-foreground/60';

interface FactStripProps extends Pick<SliceTabsProps, 'detail' | 'status' | 'runs' | 'deps' | 'onOpenSlice'> {
  readonly onChecks: () => void;
}

function FactStrip({ detail, status, runs, deps, onOpenSlice, onChecks }: FactStripProps) {
  const revision = newest(detail.revisions);
  const met = detail.checks.filter((check) => check.status === 'met').length;
  const total = detail.checks.length;
  const cell = (label: string, value: ReactNode) => (
    <div className="flex min-w-0 flex-col gap-1 bg-background p-3"><dt><Label>{label}</Label></dt><dd className="flex flex-wrap items-center gap-1">{value}</dd></div>
  );
  return (
    <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-border bg-border md:grid-cols-4">
      {cell('Depends on', deps.length === 0 ? 'None' : deps.map((dep) => (
        <button key={dep.sliceId} type="button" className={cn(pill, 'flex max-w-full flex-wrap items-center gap-1.5')} onClick={() => onOpenSlice(dep.sliceId)}>
          {dep.place}<SliceStatusBadge status={dep.status} className="font-sans" />
        </button>
      )))}
      {cell('Revision', revision === null ? 'Not built yet'
        : <span className="font-mono text-xs">{revisionName(revision)}</span>)}
      {cell('Checks', total === 0 ? 'None' : (
        <button type="button" className={cn(pill, met === total && 'border-success/40 text-success')} onClick={onChecks}>{`${met} / ${total} met`}</button>
      ))}
      {cell('Timing', timingOf(status, runs))}
    </dl>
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
    <section aria-label="Tasks" className="flex flex-col gap-1.5">
      <Label>Tasks <span className="font-mono">{done}/{tasks.length}</span></Label>
      <ul className="flex flex-col divide-y divide-border rounded-lg border border-border">
        {tasks.map((task, at) => {
          const position = at + 1; // the engine numbers a slice's tasks from 1
          return (
            <li key={position}>
              <label className="flex cursor-pointer items-start gap-2.5 px-3 py-2.5">
                <Checkbox aria-label={task} className="mt-0.5 cursor-pointer" checked={ticked(position)} onCheckedChange={(next) => tick(position, next)} />
                <span className={cn(ticked(position) && 'text-muted-foreground line-through')}>{task}</span>
              </label>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function Disclosure({ summary, children }: { readonly summary: string; readonly children: ReactNode }) {
  return (
    <details className="rounded-md border border-border/60 px-3 py-1.5 [&[open]>summary]:mb-1.5">
      <summary className="cursor-pointer text-xs text-muted-foreground select-none">{summary}</summary>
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
/** A word in its tone, as every status in the drawer is said. */
const SaidBadge = ({ said: [word, tone] }: { readonly said: Said }) => <StatusBadge tone={tone}>{word}</StatusBadge>;
const card = 'flex flex-col gap-1.5 rounded-lg border border-border bg-card p-3';

function ChecksTab({ detail, checks }: { readonly detail: Detail; readonly checks: Plan['checks'] }) {
  const verdict = newest(detail.revisions.filter((each) => each.outcome !== null));
  const byCheck = new Map<string | null, Detail['evidence'][number][]>();
  for (const each of detail.evidence) byCheck.set(each.checkId, [...(byCheck.get(each.checkId) ?? []), each]);
  const loose = byCheck.get(null) ?? [];
  return (
    <div className="flex flex-col gap-2.5">
      {verdict?.outcome != null && (
        <section aria-label="Verdict" className={card}>
          <span className="flex items-center gap-2">
            <SaidBadge said={OUTCOME[verdict.outcome]} />
            <span className="ml-auto font-mono text-[11px] text-muted-foreground">{revisionName(verdict)}</span>
          </span>
          {verdict.outcomeText !== null && <p className="whitespace-pre-wrap">{verdict.outcomeText}</p>}
        </section>
      )}
      {detail.checks.length === 0 && <p className="text-muted-foreground">No checks.</p>}
      {detail.checks.map((check) => (
        <section key={check.checkId} data-check={check.checkId} className={card}>
          <span className="flex items-start gap-2">
            <SaidBadge said={CHECK[check.status]} />
            <span className="min-w-0 text-[13px] font-medium">{checks.get(check.checkId) ?? check.checkId}</span>
          </span>
          {(check.reason !== null || check.status === 'unknown') && <span className="text-xs text-muted-foreground">{check.reason ?? 'Not ruled yet'}</span>}
          <Evidence items={byCheck.get(check.checkId) ?? []} />
        </section>
      ))}
      {loose.length > 0 && <section aria-label="Slice evidence" className={card}><Evidence items={loose} /></section>}
    </div>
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
              {each.files.length > 0 && <span className="flex flex-wrap gap-1">{each.files.map((file) => <span key={file} className="rounded border border-border px-1 font-mono text-[10.5px] text-muted-foreground">{file}</span>)}</span>}
            </li>
          ))}
        </ul>
      </Disclosure>
    </>
  );
}

const RUN_TONE: Readonly<Record<Run['status'], StatusTone>> = { running: 'building', succeeded: 'completed', failed: 'failed', stopped: 'archived' };
interface Entry { readonly at: number; readonly kind: string; readonly tone: StatusTone; readonly detail: string }
const LONG = 160;
const when = (at: number): string => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** Events and runs as one newest-first list, each under the newest revision put up before it. */
function timeline(events: Detail['events'], runs: readonly Run[], revisions: Detail['revisions']): { entry: Entry; revision: number | null }[] {
  const entries: Entry[] = [
    ...events.map((event) => ({ at: event.at, kind: event.kind, tone: 'planned' as const, detail: event.detail })),
    ...runs.map((run) => ({ at: run.startedAt, kind: run.status, tone: RUN_TONE[run.status], detail: `${run.step ?? 'Run'} run` })),
  ].sort((a, b) => b.at - a.at);
  const newestFirst = [...revisions].sort((a, b) => b.at - a.at);
  return entries.map((entry) => ({ entry, revision: newestFirst.find((revision) => revision.at <= entry.at)?.n ?? null }));
}

function ActivityTab({ projectId, detail, runs }: { readonly projectId: string; readonly detail: Detail; readonly runs: readonly Run[] }) {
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
  const rows = timeline(events, runs, detail.revisions);
  if (rows.length === 0) return <p className="text-muted-foreground">No activity yet.</p>;
  return (
    <div className="flex flex-col gap-2">
      <ol aria-label="Activity" className="relative flex flex-col gap-2 pl-4 before:absolute before:top-1 before:bottom-1 before:left-[4px] before:w-px before:bg-border">
        {rows.map(({ entry, revision }, at) => (
          <li key={`${entry.at}-${at}`} data-entry={entry.kind} className="flex flex-col gap-1">
            {revision !== null && revision !== rows[at - 1]?.revision && <span className="-ml-4 bg-background font-mono text-[10.5px] tracking-[.06em] text-muted-foreground">REVISION {revision}</span>}
            <div className="relative flex flex-col gap-1">
              <span aria-hidden className={cn('absolute top-[7px] -left-4 size-[9px] rounded-full border border-border', at === 0 ? 'border-primary bg-primary' : 'bg-background')} />
              <span className="flex min-w-0 items-start gap-2">
                <StatusBadge tone={entry.tone}>{entry.kind}</StatusBadge>
                <span className="min-w-0 flex-1 truncate">{entry.detail.split('\n', 1)[0]}</span>
                <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{when(entry.at)}</span>
              </span>
              {(entry.detail.length > LONG || entry.detail.includes('\n')) && <Disclosure summary="Details"><pre className="font-mono text-[11px] break-words whitespace-pre-wrap">{entry.detail}</pre></Disclosure>}
            </div>
          </li>
        ))}
      </ol>
      {load.error !== null && <p className="text-destructive">{load.error}</p>}
      {more && <Button size="sm" variant="ghost" className="cursor-pointer self-start" disabled={load.busy} onClick={loadOlder}>Load older</Button>}
    </div>
  );
}
