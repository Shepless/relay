import { CHECK_RUNS_MAX, formatCheckLabel, parseSurfaceDetails, renderSurface, ownerLabel, plainLabel, readPlan, type RpcOutput, type SliceId, type SliceStatus, type RenderedSurface } from '@relay-v3/contract';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTransport } from '../transport/react';
import { cn } from '../ui/cn';
import { displaySubject, plainTitle } from './display-subject';
import { ChatMarkdown } from './ChatMarkdown';
import { diffTotals, type Diff } from './diff/diff-state';
import { AttachmentLine } from './RecordAttachments';
import { Chip, Skeleton } from './relay/Extras';
import { EmptyState, FlatGroup, FlatList, FlatListRow } from './relay/Panel';
import { SliceStatusBadge, SliceStatusDot, StatusIcon, StatusDot, type StatusTone } from './relay/Status';
import { useDrilldown } from './efficiency/drilldown';
import { StepNode } from './StepTrack';
import { CheckCommand } from './efficiency/CheckTelemetry';
import { OwnerSurface, SurfaceDetails } from './relay/OwnerSurface';
import { Button } from './relay/Button';
import { Icon, type IconName } from './relay/Icon';
import { HostBadge, ModelBadge } from './relay/StepRunner';
import { useMachineName, useWorkerNames } from './worker-names';
import { StepHandoffPill } from './StepHandoffPill';
import { StepTokenBadge } from './StepTokenBadge';
import { blocksWork, duration, elapsed, SliceStepTrack, ModelPill, slotWaitLabel, TimelineRow, TranscriptButton, useNow, useRailSlice, waitsForSlot, type TranscriptStep } from './SliceStepTrack';

type Detail = RpcOutput<'pipeline.slice'>;
type Plan = ReturnType<typeof readPlan>;
export type Run = RpcOutput<'pipeline.runs'>['runs'][number];

/** A slice this one waits on: its place on the roadmap and where it stands. */
export interface SliceDep {
  readonly sliceId: SliceId;
  readonly place: string;
  readonly status: SliceStatus;
}

export type SliceTab = 'overview' | 'plan' | 'checks' | 'changes' | 'timeline';

export const sliceTabItems = [
  { value: 'overview', label: 'Overview' },
  { value: 'plan', label: 'Plan' },
  { value: 'checks', label: 'Checks' },
  { value: 'changes', label: 'Changes' },
  { value: 'timeline', label: 'Timeline' },
] as const;

interface TimelineHistory {
  readonly events: Detail['events'];
  readonly more: boolean;
  /** Every run of the slice, loaded or not. */
  readonly total: number;
  readonly busy: boolean;
  readonly error: RenderedSurface | null;
  readonly load: () => void;
}

interface SliceTabPanelProps {
  readonly projectId: string;
  readonly tab: SliceTab;
  readonly notice: ReactNode;
  readonly branch: string | null | undefined;
  readonly diff: Diff | null;
  readonly detail: Detail;
  /** Where the slice stands, from `sliceStatusOf`. */
  readonly status: SliceStatus;
  /** The slice's plan Markdown, until it is read undefined (empty when it could not be read). */
  readonly plan: string | undefined;
  /** The slice's runs, newest first, or null while they are read. */
  readonly runs: readonly Run[] | null;
  /** The events read so far (older pages included), how many runs there are in all, and how to read older ones. */
  readonly history: TimelineHistory;
  readonly deps: readonly SliceDep[];
  readonly onOpenSlice: (sliceId: SliceId) => void;
  readonly onError: (error: RenderedSurface) => void;
  /** Opens a step's transcript. */
  readonly onOpenTranscript: (step: TranscriptStep) => void;
  /** Where the slice sits (`M6 · 07k`), named by the Attach picker. */
  readonly place?: string | undefined;
  /** Its milestone (`M6`), marking the records it inherits from there. */
  readonly milestoneLabel?: string | undefined;
}

export function SliceTabPanel({ projectId, tab, notice, branch, diff, detail, status, plan, runs, history, deps, onOpenSlice, onError, onOpenTranscript, place, milestoneLabel }: SliceTabPanelProps) {
  const markdown = tab === 'plan' || tab === 'checks' ? plan : undefined;
  const read = useMemo(() => (markdown === undefined ? null : readPlan(markdown)), [markdown]);
  if (tab === 'timeline') return <TimelineTab {...{ projectId, detail, status, diff, runs, history, onOpenTranscript }} />;
  if (tab === 'changes') return null; // drawn by the slide-over, which owns the diff's state
  if (tab === 'overview') return <>
    <Overview {...{ projectId, detail, status, runs, branch, notice }} />
    <AttachmentLine variant="slice" projectId={projectId} target={{ target: 'slice', sliceId: detail.sliceId }} attachments={detail.attachments ?? []}
      targetLabel={place} milestoneLabel={milestoneLabel} onError={onError} />
  </>;
  if (read === null) return <div aria-busy="true" aria-label="Loading plan"><Skeleton className="shimmer h-24" /></div>;
  if (tab === 'checks') return <div className="flex flex-col gap-4">
    <ProjectChecks key={detail.steps.map(step => step.status).join()} projectId={projectId} detail={detail} />
    <VerdictCard detail={detail} />
    <ChecksTab detail={detail} checks={read.checkItems} />
  </div>;
  const met = new Set(detail.checks.filter(check => check.status === 'met').map(check => check.checkId));
  return (
    <PlanSections plan={plan ?? ''} read={read} met={met} done={detail.tasksDone}>
      {deps.length > 0 && <Section title="Depends on"><SliceRow className="flex-wrap">
        {deps.map(dep => <Button key={dep.sliceId} size="sm" onClick={() => onOpenSlice(dep.sliceId)}>
          {dep.place}<SliceStatusBadge status={dep.status} />
        </Button>)}
      </SliceRow></Section>}
    </PlanSections>
  );
}

/**
 * A plan in the owner's reading order: what changes, how it is checked, then the technical steps. Without `met` and
 * `done` (no live slice to read them from) the rows carry no progress marks.
 */
export function PlanSections({ plan, read, met, done, children }: {
  readonly plan: string;
  readonly read: Plan;
  readonly met?: ReadonlySet<string> | undefined;
  readonly done?: Detail['tasksDone'] | undefined;
  readonly children?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-4 [&>section[aria-labelledby]]:rounded-[14px] [&>section[aria-labelledby]]:border [&>section[aria-labelledby]]:border-hairline [&>section[aria-labelledby]]:bg-card [&>section[aria-labelledby]]:p-4">
      <Outcome text={read.outcome} />
      {read.checkItems.length > 0 && <Section title="Acceptance checks">
        {read.checkItems.map(item => <SliceRow key={item.id} top>
          {met && <Mark done={met.has(item.id)} label="Met" />}
          <span className="wrap-anywhere">{inlineCode(item.text)}</span>
        </SliceRow>)}
      </Section>}
      <Tasks done={done} tasks={read.tasks} plan={plan} />
      {children}
      <ExtraSections sections={read.extraSections} />
    </div>
  );
}

const card = 'rounded-[14px] border border-hairline bg-card wrap-anywhere';

function Section({ title, count, list = true, children }: {
  readonly title: string;
  readonly count?: number | string | undefined;
  readonly list?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <FlatGroup label={title} count={count} className="max-md:-mx-4">
      {list ? <FlatList aria-label={title}>{children}</FlatList> : children}
    </FlatGroup>
  );
}

function SliceRow({ top, className, 'data-check': dataCheck, children }: {
  readonly top?: boolean | undefined;
  readonly className?: string | undefined;
  readonly 'data-check'?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <FlatListRow data-check={dataCheck}>
      <div className={cn('flex min-w-0 gap-3 px-4 md:px-3', top ? 'items-start py-2.5' : 'min-h-10 items-center py-2', className)}>
        {children}
      </div>
    </FlatListRow>
  );
}

function inlineCode(text: string) {
  return text.split(/`([^`\n]+)`/g).map((part, index) => index % 2
    ? <code key={index} className="rounded-sm bg-secondary px-1.5 py-0.5 font-mono text-[0.85em]">{part}</code>
    : part);
}

const Outcome = ({ text }: { readonly text: string }) =>
  text !== '' && (
    <section aria-label="Outcome" className={cn(card, 'space-y-2 px-4 py-3')}>
      <h4 className="text-[13px] font-medium text-muted-foreground">Outcome</h4>
      <ChatMarkdown text={text} streaming={false} renderCard={noCards} />
    </section>
  );

type Revision = Detail['revisions'][number];
const newest = (revisions: readonly Revision[]): Revision | null =>
  revisions.reduce<Revision | null>((latest, each) => (latest === null || each.n > latest.n ? each : latest), null);
const revisionName = (revision: Revision): string => [`Rev ${revision.n}`, ...(revision.commit === null ? [] : [revision.commit.slice(0, 7)])].join(' · ');

function Fact({ icon, label, children }: { icon: IconName; label: string; children: ReactNode }) {
  return <div className="min-w-0 py-4">
    <dt className="flex items-center gap-2 text-xs text-muted-foreground"><Icon name={icon} size={14} />{label}</dt>
    <dd className="mt-1.5 wrap-anywhere font-medium">{children}</dd>
  </div>;
}

function modelOf(detail: Detail) {
  const step = detail.steps.find(each => each.name === detail.currentStep && each.model) ?? detail.steps.findLast(each => each.model);
  if (!step?.model) return '—';
  return (
    <ModelBadge
      model={step.model}
      runner={step.runner ?? undefined}
      effort={step.effort ?? undefined}
      size={14}
      className="inline-flex min-w-0 items-center gap-1"
    />
  );
}

/** A running slice's track, which also says when its step is queued for a slot. */
function LiveStepTrack({ projectId, detail, status, now }: Pick<SliceTabPanelProps, 'projectId' | 'detail' | 'status'> & { readonly now: number }) {
  return <SliceStepTrack detail={detail} status={status} now={now} live={useRailSlice(projectId, detail.sliceId)} />;
}

type StepTrackProps = Parameters<typeof LiveStepTrack>[0];
/** Only a running slice can wait for a slot, so only it follows the work rail. */
function OverviewTrack({ projectId, ...track }: StepTrackProps) {
  return track.status.kind === 'building' ? <LiveStepTrack projectId={projectId} {...track} /> : <SliceStepTrack {...track} />;
}

function Overview({ projectId, detail, runs, status, branch, notice }: Pick<SliceTabPanelProps, 'projectId' | 'detail' | 'runs' | 'status' | 'branch' | 'notice'>) {
  const run = runs?.[0];
  const now = useNow(run?.status === 'running' || status.kind === 'building');
  const commit = newest(detail.revisions)?.commit;
  const met = detail.checks.filter(check => check.status === 'met').length;
  const total = detail.checks.length;
  return <>
    <OverviewTrack projectId={projectId} detail={detail} status={status} now={now} />
    {notice}
    <dl className="grid grid-cols-2 gap-x-4 border-y border-hairline tabular-nums [&>div:nth-child(-n+2)]:border-b [&>div]:border-hairline">
      <Fact label="Model & effort" icon="cpu">{modelOf(detail)}</Fact>
      <Fact label={commit ? 'Commit' : 'Branch'} icon="git-branch"><code>{commit?.slice(0, 7) ?? branch ?? '—'}</code></Fact>
      <Fact label="Elapsed time" icon="clock">{run ? elapsed((run.endedAt ?? now) - run.startedAt) : '—'}</Fact>
      <Fact label="Acceptance" icon="circle-check">{met} of {total} met
        <span className="mt-2 block h-1 overflow-hidden rounded-full bg-secondary"><span className="block h-full bg-primary" style={{ width: `${total ? met / total * 100 : 0}%` }} /></span>
      </Fact>
    </dl>
  </>;
}

type CheckOutput = Detail['evidence'][number];

/**
 * The saved output of each failed check in `failed`: from the slice's newest evidence, else read by check run, one bounded
 * batch after another. An output is undefined until it is read, and null when it could not be.
 */
function useCheckOutputs(projectId: string, { sliceId, evidence }: Detail, failed: readonly number[]) {
  const socket = useTransport();
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<ReadonlyMap<number, CheckOutput | null>>(new Map());
  const [failure, setFailure] = useState<{ readonly key: string; readonly cause: unknown } | null>(null);
  const recent = new Map(evidence.map(item => [item.checkRunId, item]));
  const missing = failed.filter(id => !recent.has(id) && !loaded.has(id)).slice(0, CHECK_RUNS_MAX);
  const key = JSON.stringify([attempt, sliceId, missing]);
  useEffect(() => {
    const [, wanted, checkRunIds] = JSON.parse(key) as [number, SliceId, number[]];
    if (checkRunIds.length === 0) return;
    let live = true;
    socket.call('pipeline.slice', { sliceId: wanted, checkRunIds, limit: 1 }, projectId).then(
      (read) => {
        if (!live) return;
        const found = new Map(read.evidence.map(item => [item.checkRunId, item]));
        setLoaded(now => new Map([...now, ...checkRunIds.map(id => [id, found.get(id) ?? null] as const)]));
      },
      (cause: unknown) => live && setFailure({ key, cause }),
    );
    return () => void (live = false);
  }, [socket, projectId, key]);
  const error = failure?.key === key ? failure.cause : null;
  return {
    outputOf: (id: number): CheckOutput | null | undefined => recent.get(id) ?? loaded.get(id) ?? (error === null && !loaded.has(id) ? undefined : null),
    error,
    retry: () => setAttempt(now => now + 1),
  };
}

/** A dispatch's place among the models that ran its step side by side; null for a step run on one model. */
const laneText = (lane: number | undefined, laneCount = 1): string | null => (laneCount > 1 && lane !== undefined ? `lane ${lane} of ${laneCount}` : null);

const checkFailed = ({ outcome }: CheckRun) => outcome !== 'passed' && outcome !== 'skipped';

function ProjectChecks({ projectId, detail }: { projectId: string; detail: Detail }) {
  const { sliceId } = detail;
  const { value, error, retry } = useDrilldown('efficiency.sliceWaterfall', { sliceId }, projectId);
  const checks = value?.steps.flatMap(({ attempt, round = attempt, lane, laneCount, checkRuns }) => checkRuns.map(check => ({ round, lane: laneText(lane, laneCount), check })));
  const outputs = useCheckOutputs(projectId, detail, checks?.flatMap(({ check }) => checkFailed(check) ? [check.checkRunId] : []) ?? []);
  return (
    <FlatGroup label="Project checks" className="max-md:-mx-4">
      {error ? <OwnerSurface variant="inline" surface={error} projectId={projectId} onRetry={retry} />
        : !checks || !value ? <div className="px-4 py-2 md:px-0"><Skeleton className="shimmer h-11" /></div>
          : checks.length === 0 ? <div className="px-4 py-2 md:px-0"><EmptyState size="inline" description="No project checks yet." /></div>
            : (
              <FlatList aria-label="Project checks">
                {checks.map(({ round, lane, check }) => <SliceRow key={check.checkRunId} className="min-h-9 flex-wrap gap-2 text-xs">
                  <StepNode state={check.outcome === 'passed' ? 'done' : 'failed'} label={ownerLabel('checkOutcome', check.outcome)} />
                  <span className="min-w-0 flex-1" title={ownerLabel('checkPhase', check.phase)}>
                    <CheckCommand cwd={check.cwd} command={check.command} />
                  </span>
                  <span className="shrink-0 text-muted-foreground tabular-nums">Attempt {round}{lane && ` · ${lane}`} · {elapsed(check.durationMs)}</span>
                  {checkFailed(check) && (
                    <CheckFailure projectId={projectId} title={value.title} check={check} output={outputs.outputOf(check.checkRunId)} />
                  )}
                </SliceRow>)}
              </FlatList>
            )}
      {outputs.error !== null && <OwnerSurface variant="inline" failure={outputs.error} projectId={projectId} onRetry={outputs.retry} />}
      {value?.truncated && <p className="px-4 py-2 text-xs text-muted-foreground md:px-0">Showing checks from the first {value.steps.length} steps.</p>}
    </FlatGroup>
  );
}

/** A read-only state: only the agents and checks change it, so there is nothing to press. */
const Mark = ({ done, label }: { readonly done: boolean; readonly label: string }) =>
  done ? <span className="text-primary" aria-label={label}>✓</span> : <span aria-label="Pending">○</span>;

/**
 * The indented lines under each `## Tasks` checkbox, in the order `readPlan` numbers the tasks: any checkbox line,
 * indented or not, is a task of its own, and the last Tasks section wins.
 */
function taskDetailsOf(plan: string): readonly (readonly string[])[] {
  let details: string[][] = [];
  let current: string[] | undefined;
  let inTasks = false;
  for (const line of plan.split(/\r\n?|\n/)) {
    const heading = /^##[ \t]+(.*\S)[ \t]*$/.exec(line)?.[1];
    if (heading !== undefined) {
      inTasks = heading.toLowerCase() === 'tasks';
      if (inTasks) details = [];
      current = undefined;
    } else if (!inTasks || line.trim() === '') continue;
    else if (/^[ \t]*- \[[ xX]\] ./.test(line)) details.push(current = []);
    else if (/^[ \t]/.test(line)) current?.push(line);
    else current = undefined;
  }
  return details;
}

/** A step's nested lines, keeping their relative depth; a numbered marker stays as written. */
function TaskDetails({ lines }: { readonly lines: readonly string[] }) {
  if (lines.length === 0) return null;
  const depth = (line: string) => line.length - line.trimStart().length;
  const base = Math.min(...lines.map(depth));
  return (
    <ul className="mt-1 flex flex-col gap-0.5 pl-4 text-xs">
      {lines.map((line, at) => {
        const text = line.trim();
        const bullet = /^[-*+][ \t]+/.exec(text)?.[0];
        return <li key={at} className={bullet ? 'list-disc' : 'list-none'} style={{ marginInlineStart: `${depth(line) - base}ch` }}>
          {inlineCode(text.slice(bullet?.length ?? 0))}
        </li>;
      })}
    </ul>
  );
}

function Tasks({ done, tasks, plan }: { readonly done: Detail['tasksDone'] | undefined; readonly tasks: Plan['tasks']; readonly plan: string }) {
  const details = useMemo(() => taskDetailsOf(plan), [plan]);
  if (tasks.length === 0) return null;
  const rows = tasks.map((task, at) => ({ task, position: at + 1, ticked: done?.includes(at + 1) === true })); // the engine numbers a slice's tasks from 1
  return (
    <Section title="Implementation steps" count={done && `${rows.filter(row => row.ticked).length}/${rows.length}`}>
      {rows.map(({ task, position, ticked }) => <SliceRow key={position} top>
        {done && <Mark done={ticked} label="Done" />}
        <div className={cn('min-w-0 flex-1 wrap-anywhere', ticked && 'text-muted-foreground')}>
          <span className={cn(ticked && 'line-through')}>{inlineCode(task)}</span>
          <TaskDetails lines={details[position - 1] ?? []} />
        </div>
      </SliceRow>)}
    </Section>
  );
}

function Disclosure({ summary, children }: { readonly summary: string; readonly children: ReactNode }) {
  return (
    <details className="py-1.5 [&[open]>summary]:mb-1.5">
      <summary className="cursor-pointer text-xs text-muted-foreground touch-target select-none">{summary}</summary>
      {children}
    </details>
  );
}

const noCards = () => null;

/** Whatever a plan says outside Outcome, Acceptance and Tasks, folded. */
function ExtraSections({ sections }: { readonly sections: Plan['extraSections'] }) {
  if (sections.length === 0) return null;
  return (
    <div className={cn(card, 'px-4 py-1')}>
      <Disclosure summary="Additional notes">
        {sections.map(({ heading, body }, at) => <div key={at} className="space-y-1 py-1">
          <h4 className="text-[13px] font-medium text-muted-foreground">{heading}</h4>
          <ChatMarkdown text={body} streaming={false} renderCard={noCards} />
        </div>)}
      </Disclosure>
    </div>
  );
}

type Said = readonly [word: string, tone: StatusTone];
const OUTCOME: Readonly<Record<NonNullable<Revision['outcome']>, Said>> = {
  approved: ['Approved', 'completed'], approved_with_fixes: ['Approved with fixes', 'completed'], changes: ['Changes', 'retrying'], needs_decision: ['Needs decision', 'needs_user'],
};
const CHECK: Readonly<Record<Detail['checks'][number]['status'], Said>> = { met: ['Met', 'completed'], 'not-met': ['Unmet', 'failed'], unknown: ['Pending', 'planned'] };
function CheckRow({ tone, title, metadata, 'data-check': dataCheck, children }: {
  readonly tone: StatusTone;
  readonly title: string;
  readonly metadata: ReactNode;
  readonly 'data-check'?: string | undefined;
  readonly children?: ReactNode;
}) {
  return <SliceRow data-check={dataCheck} className="grid min-h-9 grid-cols-[auto_minmax(30%,1fr)_auto] gap-x-2 gap-y-1 text-[13px]">
    <StatusIcon tone={tone} />
    <span className="font-medium">{title}</span>
    <span className="flex min-w-0 items-center justify-end gap-1 text-xs text-muted-foreground tabular-nums">{metadata}</span>
    {children && <div className="col-span-2 col-start-2 flex min-w-0 flex-col gap-1">{children}</div>}
  </SliceRow>;
}

/** The newest review's verdict with who gave it and how many findings it left. */
function VerdictCard({ detail }: { readonly detail: Detail }) {
  const verdict = newest(detail.revisions);
  if (verdict?.outcome == null) return <Section title="Code review"><SliceRow>Verdict pending</SliceRow></Section>;
  const reviewer = detail.steps.find((step) => step.type === 'review' && step.model != null);
  const findings = detail.evidence.reduce((count, item) =>
    item.current && item.kind === 'review' ? count + (item.findings?.length ?? 0) : count, 0);
  return (
    <Section title="Code review" {...(findings > 0 ? { count: `${findings} ${findings === 1 ? 'finding' : 'findings'}` } : {})}>
      <CheckRow tone={OUTCOME[verdict.outcome][1]} title={OUTCOME[verdict.outcome][0]} metadata={<>
        <span className="shrink-0">{revisionName(verdict)}</span>
        {reviewer?.model && <> · <ModelPill inline model={reviewer.model} runner={reviewer.runner} /></>}
      </>}>
        {verdict.outcomeText !== null && <p className="whitespace-pre-wrap">{inlineCode(verdict.outcomeText)}</p>}
      </CheckRow>
    </Section>
  );
}


function ChecksTab({ detail, checks }: { readonly detail: Detail; readonly checks: Plan['checkItems'] }) {
  const planned = new Map(checks.map((item) => [item.id, item]));
  const byCheck = new Map<string | null, Detail['evidence'][number][]>();
  for (const each of detail.evidence) {
    const items = byCheck.get(each.checkId);
    if (items) items.push(each);
    else byCheck.set(each.checkId, [each]);
  }
  const loose = byCheck.get(null) ?? [];
  return (
    <>
      {detail.checks.length === 0 ? <Section title="Acceptance evidence" list={false}><div className="px-4 py-2 md:px-0"><EmptyState size="inline" description="No checks." /></div></Section> : (
        <Section title="Acceptance evidence" count={detail.checks.length}>
          {detail.checks.map((check) => {
            const items = byCheck.get(check.checkId) ?? [];
            const reason = check.reason ?? (check.status === 'unknown' ? 'Not ruled yet' : null);
            const item = planned.get(check.checkId);
            return (
              <CheckRow key={check.checkId} data-check={check.checkId} tone={CHECK[check.status][1]} title={check.checkId}
                metadata={<>{item?.proof === 'by hand' && 'By hand · '}{CHECK[check.status][0]}</>}>
                {(reason !== null || items.length > 0) && <>
                  {reason !== null && <CheckReason text={reason} />}
                  <Evidence items={items} />
                </>}
              </CheckRow>
            );
          })}
        </Section>
      )}
      {loose.length > 0 && <Section title="Slice evidence"><SliceRow><Evidence items={loose} /></SliceRow></Section>}
    </>
  );
}

type CheckRun = RpcOutput<'efficiency.sliceWaterfall'>['steps'][number]['checkRuns'][number];

/** A historical attempt can be investigated, but retrying the slice here could restart unrelated work. */
function CheckFailure({ projectId, title, check, output }: {
  projectId: string; title: string; check: CheckRun; output: CheckOutput | null | undefined;
}) {
  if (output === undefined) return <Skeleton className="shimmer h-11 w-full" />;
  const surface = renderSurface({
    code: 'check.failed',
    params: { outcome: ownerLabel('checkOutcome', check.outcome), phase: ownerLabel('checkPhase', check.phase) },
    highlights: output?.highlights ?? [],
    detail: output?.text ?? '',
  });
  return <OwnerSurface variant="inline" className="w-full" projectId={projectId} surface={surface}
    leadDraft={['Please fix the failed check for “' + title + '”.', formatCheckLabel({ cwd: check.cwd ?? '.', command: check.command }), ...surface.highlights].filter(Boolean).join('\n')} />;
}

export function checkReason(text: string) {
  const { sentence, highlights, details } = parseSurfaceDetails(text);
  const compact = sentence.length <= 240 && !sentence.includes('\n');
  return {
    summary: compact ? sentence : '',
    highlights,
    log: compact ? details : [sentence, details].filter(Boolean).join('\n'),
  };
}

function CheckReason({ text }: { text: string }) {
  const { summary, highlights, log } = checkReason(text);
  return <>
    {summary && <span className="text-xs text-muted-foreground wrap-anywhere">{inlineCode(summary)}</span>}
    <SurfaceDetails highlights={highlights} details={log} />
  </>;
}

/** A review's findings, one line each. */
const Findings = ({ findings }: { readonly findings: readonly string[] | undefined }) =>
  findings !== undefined && findings.length > 0 && <ul aria-label="Findings" className="list-disc pl-5 text-[12px]">{findings.map((finding, at) => <li key={at}>{inlineCode(finding)}</li>)}</ul>;

/** Every piece of a check's proof, newest first, folded: the row above already says whether it passed. */
function Evidence({ items }: { readonly items: readonly Detail['evidence'][number][] }) {
  if (items.length === 0) return null;
  return (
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
  );
}

const RUN_TONE: Readonly<Record<Run['status'], StatusTone>> = { running: 'building', succeeded: 'completed', failed: 'failed', stopped: 'archived' };
const LONG = 160;
const when = (at: number): string => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

type RunStep = NonNullable<Run['steps']>[number];
/** A run without dispatches stands in as its own step unless it starts at an owner gate. */
function stepsOf(run: Run, atGate: boolean): readonly RunStep[] {
  const steps = run.steps ?? [];
  if (steps.length === 0 && !atGate) return [{ name: run.step ?? 'run', type: run.step ?? 'run', status: run.status, startedAt: run.startedAt, endedAt: run.endedAt, sessionId: run.sessionId }];
  return steps;
}

const workerIdsOf = (runs: readonly Run[] | null) => (runs ?? []).flatMap((run) => (run.steps ?? []).map((step) => step.workerId));

/**
 * Whether a step has a known machine. Only a dispatched step does: a gate or a run's stand-in step has none, and a
 * running one records no worker until its slot is granted, so nothing is said of it while the slice waits for a slot.
 */
const isPlaced = (step: RunStep, waitingFor: Parameters<typeof waitsForSlot>[0]): boolean =>
  step.dispatchId != null && !(step.status === 'running' && step.workerId == null && waitsForSlot(waitingFor));

/** An event's detail with the instant the engine records ("until 2026-12-27T23:00:00.000Z") shown as a local time. */
const readableTimes = (detail: string): string => detail.replace(/until (\d{4}-\d\d-\d\dT[\d:.]+Z)/, (_, iso: string) => `until ${when(Date.parse(iso))}`);
const cap = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);

/** A step's summary as its one-line outcome, and the whole of it when there is more than that line. */
function outcomeOf(summary: string | null | undefined): { readonly line: string; readonly full: string | null } {
  const text = (summary ?? '').trim();
  const long = text.length > LONG || text.includes('\n');
  return { line: long ? displaySubject(text, '', LONG) : plainTitle(text), full: long ? text : null };
}

/** Where a step runs, once placed, and what its running step is doing there instead of its own state ("This computer · Setting up"). */
function TimelineStepPlace({ worker, machineName, placed, live }: { worker: string | undefined; machineName: string | undefined; placed: boolean; live: string | undefined }) {
  return <>
    {placed && <HostBadge worker={worker} machineName={machineName} />}
    {live && <span role="status">{live}</span>}
  </>;
}

/** Which round and parallel lane a step is, and the verdict of a review that blocks the work. */
function TimelineStepLabels({ step }: { step: RunStep }) {
  const round = step.round ?? step.attempt ?? 1;
  const lane = laneText(step.lane, step.laneCount);
  return <>
    {round > 1 && <span>{`attempt ${round}`}</span>}
    {lane && <span>{lane}</span>}
    {blocksWork(step.verdict) && <span className="font-medium text-destructive">{plainLabel(step.verdict!)}</span>}
  </>;
}

function TimelineStepHeader({ step, worker, machineName, placed, live, onOpen }: { step: RunStep; worker: string | undefined; machineName: string | undefined; placed: boolean; live: string | undefined; onOpen: (step: TranscriptStep) => void }) {
  const took = step.startedAt == null || step.endedAt == null ? null : duration(step.endedAt - step.startedAt);
  return (
    <header className="flex min-h-7 items-center gap-2 text-xs text-muted-foreground">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        {step.startedAt != null && <time>{new Date(step.startedAt).toLocaleTimeString()}</time>}
        <b className="text-[13px] font-medium text-foreground">{cap(plainTitle(step.name))}</b>
        <TimelineStepLabels step={step} />
        {step.model && (
          <ModelBadge
            model={step.model}
            runner={step.runner ?? undefined}
            effort={step.effort ?? undefined}
            size={14}
            className="inline-flex min-w-0 items-center gap-1"
          />
        )}
        <TimelineStepPlace worker={worker} machineName={machineName} placed={placed} live={live} />
        {took !== null && <span>{took}</span>}
      </div>
      {step.sessionId != null && <TranscriptButton inline name={step.name} onOpen={() => onOpen(step)} />}
    </header>
  );
}

function RevisionMetadata({ revision, diff }: { revision: Revision; diff: Diff | null }) {
  const { commit, current } = revision;
  if (!commit) return null;
  return <span className="inline-flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
    {current && diff && diff.source !== 'none' && diff.headCommit === commit && <span>{diffTotals(diff)} changed</span>}
    <code title={commit}>{commit.slice(0, 7)}</code>
  </span>;
}

/** `live` is what the running step is doing in place of its own state ("Setting up", a slot it waits for). */
function TimelineStep({ projectId, step, worker, machineName, placed = false, live, onOpen, children }: { readonly projectId: string; readonly step: RunStep; readonly worker?: string | undefined; readonly machineName?: string | undefined; readonly placed?: boolean; readonly live?: string | undefined; readonly onOpen: (step: TranscriptStep) => void; readonly children?: ReactNode }) {
  const outcome = outcomeOf(step.summary);
  return (
    <TimelineRow name={step.name} status={blocksWork(step.verdict) ? 'failed' : step.status} {...(blocksWork(step.verdict) ? { label: plainLabel(step.verdict!) } : {})}>
      <TimelineStepHeader step={step} worker={worker} machineName={machineName} placed={placed} live={live} onOpen={onOpen} />
      <div className="flex flex-wrap items-center gap-x-3 empty:hidden [&_button]:rounded-none [&_button]:px-0 [&_button]:ring-0 [&_button>b]:text-inherit">
        <StepTokenBadge step={step} />
        {children}
        {step.handoff != null && step.dispatchId != null && <StepHandoffPill projectId={projectId} dispatchId={step.dispatchId} handoff={step.handoff} />}
      </div>
      {outcome.line !== '' && <p className="text-xs text-muted-foreground">{outcome.line}</p>}
      {outcome.full !== null && <Disclosure summary="View log"><pre className="font-mono text-[11px] break-words whitespace-pre-wrap">{outcome.full}</pre></Disclosure>}
    </TimelineRow>
  );
}

/**
 * The slice event feed exposes dispatch time and its step/attempt caption. Match each once so events outside the loaded runs
 * remain visible. A caption may count the raw attempt (as recorded) or the round, which differ for side-by-side lanes.
 */
function unmatchedEvents(events: Detail['events'], runs: readonly Run[]): Detail['events'] {
  const steps = runs.flatMap((run) => run.steps ?? []);
  const matched = new Set<Detail['events'][number]>();
  const used = new Set<RunStep>();
  // Every raw attempt is matched before any round, so a lane never takes the event that names another's attempt.
  for (const numberOf of [(step: RunStep) => step.attempt ?? 1, (step: RunStep) => step.round ?? step.attempt ?? 1]) {
    const open = new Map<string, RunStep[]>();
    for (const step of steps) {
      if (step.startedAt == null || used.has(step)) continue;
      // The engine tells a dispatch's step by its display name (`ownerLabel`), so the key is built the same way.
      const name = ownerLabel('step', step.name.trim());
      const number = numberOf(step);
      const key = JSON.stringify([step.startedAt, number > 1 ? `${name} (attempt ${number})` : name]);
      open.set(key, [...open.get(key) ?? [], step]);
    }
    for (const event of events) {
      if (event.kind !== 'dispatch' || matched.has(event)) continue;
      const step = open.get(JSON.stringify([event.at, event.detail]))?.pop();
      if (step === undefined) continue;
      used.add(step);
      matched.add(event);
    }
  }
  return events.filter(event => {
    if (event.kind === 'step' && event.detail === '') {
      return !runs.some(run => run.steps?.length && run.startedAt <= event.at && (run.endedAt == null || event.at <= run.endedAt));
    }
    return !matched.has(event);
  });
}

// Gates have an event but no dispatch. The event feed is newest first, including earlier visits to the same gate.
function currentGate(detail: Detail, status: SliceStatus, run: Run | undefined) {
  if (status.kind !== 'waiting_owner' || status.code !== 'waiting_owner' || !detail.currentStep) return null;
  const event = detail.events.find(item => item.kind === 'gate' && item.at >= (run?.startedAt ?? 0));
  if (!event) return null;
  return { event, step: { name: detail.currentStep, type: 'gate', status: 'waiting', startedAt: event.at } };
}

function Attempt({ run, number, waiting, children }: { run: Run; number: number; waiting: SliceStatus | null; children: ReactNode }) {
  return <li className="flex flex-wrap items-center gap-2 border-t border-hairline py-3 text-xs text-muted-foreground tabular-nums">
    <b className="font-medium text-foreground">Attempt {number}</b><time>{when(run.startedAt)}</time>
    {waiting ? <SliceStatusDot status={waiting} /> : <StatusDot tone={RUN_TONE[run.status]} />}
    <span>{waiting?.label ?? cap(run.status)}</span>
    {children}
  </li>;
}

/** Loads the attempts and events before those shown, and says how many attempts are; a failed load says why. */
function OlderHistory({ history, shown }: { readonly history: TimelineHistory; readonly shown: number }) {
  return <>
    {history.more && <div className="flex flex-wrap items-center gap-2 pb-2">
      <Button size="sm" variant="ghost" loading={history.busy} onClick={history.load}>Load older</Button>
      {history.total > shown && <span className="text-xs text-muted-foreground tabular-nums">Showing {shown} of {history.total} attempts</span>}
    </div>}
    {history.error !== null && <OwnerSurface variant="inline" className="mb-2" surface={history.error} />}
  </>;
}

type TimelineProps = Pick<SliceTabPanelProps, 'projectId' | 'runs' | 'history' | 'detail' | 'status' | 'diff' | 'onOpenTranscript'>;

function TimelineTab({ projectId, runs, history, detail: live, status, diff, onOpenTranscript }: TimelineProps) {
  const detail = { ...live, events: history.events };
  const workers = useWorkerNames(workerIdsOf(runs));
  const machineName = useMachineName();
  const waitingFor = useRailSlice(projectId, detail.sliceId)?.waitingFor;
  if (runs === null) return <div aria-busy="true" aria-label="Loading runs"><Skeleton className="shimmer h-24" /></div>;
  const gate = currentGate(detail, status, runs[0]);
  const events = unmatchedEvents(detail.events, runs).filter(event => event !== gate?.event);
  const rows = events.map((event, index) => ({
    at: event.at, row: <li key={`event-${index}`} className="flex gap-3 py-2 text-xs tabular-nums">
      <time className="shrink-0 text-muted-foreground">{when(event.at)}</time>
      <span className="wrap-anywhere">{ownerLabel('timelineEvent', event.kind)}{event.detail === '' ? '' : ` · ${readableTimes(plainTitle(event.detail))}`}</span>
    </li>,
  }));
  for (const [index, run] of [...runs].reverse().entries()) {
    const waiting = gate && run === runs[0] && run.status === 'running' ? status : null;
    const steps = stepsOf(run, waiting !== null);
    const revision = detail.revisions[runs.length - 1 - index];
    const metadata = revision?.at === run.startedAt && <RevisionMetadata revision={revision} diff={diff} />;
    // Revisions expose one head per run, produced by its last successful build or repair.
    const edit = steps.findLast(step => step.status === 'succeeded' && (step.type === 'agent' || step.type === 'repair'));
    rows.push({ at: run.startedAt, row: <Attempt key={run.runId} run={run} number={Math.max(0, history.total - runs.length) + index + 1} waiting={waiting}>{!edit && metadata}</Attempt> });
    steps.forEach((step, n) => rows.push({ at: step.startedAt ?? run.startedAt,
      row: <TimelineStep key={step.dispatchId ?? `${run.runId}-${n}`} projectId={projectId} step={step} worker={workers.get(step.workerId ?? '')} machineName={machineName}
        placed={isPlaced(step, waitingFor)} live={run === runs[0] && step.status === 'running' ? slotWaitLabel(waitingFor, status) : undefined} onOpen={onOpenTranscript}>{step === edit && metadata}</TimelineStep>,
    }));
  }
  if (gate) rows.push({ at: gate.event.at, row: <TimelineStep key="gate" projectId={projectId} step={gate.step} onOpen={onOpenTranscript} /> });
  if (!rows.length) return <EmptyState size="inline" description="No runs yet." />;
  return <>
    <OlderHistory history={history} shown={runs.length} />
    <ol aria-label="Timeline">{rows.sort((a, b) => a.at - b.at).map(item => item.row)}</ol>
  </>;
}
