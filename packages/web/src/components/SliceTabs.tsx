import { readPlan, type RpcOutput, type SliceId, type SliceStatus } from '@relay-v3/contract';
import { useMemo, useState, type ReactNode } from 'react';
import { optimistic } from '../transport/rpc';
import { useTransport } from '../transport/react';
import { cn } from '../ui/cn';
import { ChatMarkdown } from './ChatMarkdown';
import { AttachmentChips } from './RecordAttachments';
import { Chip, Stat, StatGrid } from './relay/Extras';
import { Checkbox } from './relay/Form';
import { EmptyState, Panel, PanelRow, StatusRow } from './relay/Panel';
import { SliceStatusBadge, StatusBadge, StatusIcon, STEP_STATUS_TONE, type StatusTone } from './relay/Status';
import { DiffCount, type SliceDiff } from './diff/SliceChangesTab';
import { StepHandoffPill } from './StepHandoffPill';
import { StepTokenBadge } from './StepTokenBadge';
import { duration, type TranscriptStep } from './SliceStepTrack';
import { messageOf } from '../transport/error';

/**
 * A slice's body in five tabs: Overview (outcome, the reviewer's verdict, the facts strip), Plan (tasks, records, the rest of
 * the plan), Checks (each check with what proves it, its output folded), Changes (its diff, drawn by `diff/`), and Timeline
 * (each run's steps in order, attempt by attempt). The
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

export type SliceTab = 'overview' | 'plan' | 'checks' | 'changes' | 'timeline';

/** The tab row's items: Checks counts the checks met; the Changes count drops its file total on a phone. */
export function sliceTabItems(detail: Detail, short: boolean, diff: SliceDiff['diff']) {
  const met = detail.checks.filter((check) => check.status === 'met').length;
  return [
    { value: 'overview', label: 'Overview' },
    { value: 'plan', label: 'Plan' },
    { value: 'checks', label: 'Checks', count: `${met}/${detail.checks.length}` },
    { value: 'changes', label: 'Changes', ...(diff === null ? {} : { count: <DiffCount diff={diff} short={short} /> }) },
    { value: 'timeline', label: 'Timeline' },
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
  if (tab === 'timeline') return <TimelineTab projectId={projectId} runs={runs} onOpenTranscript={onOpenTranscript} />;
  if (tab === 'changes') return null; // drawn by the slide-over, which owns the diff's state
  if (read === null) return <p className="text-muted-foreground">Loading the plan…</p>;
  if (tab === 'checks') return <ChecksTab detail={detail} checks={read.checkItems} />;
  if (tab === 'plan') {
    return (
      <>
        <Tasks projectId={projectId} detail={detail} tasks={read.tasks} onError={onError} />
        <AttachmentChips variant="section" projectId={projectId} target={{ target: 'slice', sliceId: detail.sliceId }} attachments={detail.attachments ?? []}
          targetLabel={place} milestoneLabel={milestoneLabel} onError={onError} />
        <PlanNotes sections={read.extraSections} />
      </>
    );
  }
  return (
    <>
      <Outcome text={read.outcome} />
      <VerdictCard detail={detail} />
      <FactStrip detail={detail} status={status} runs={runs} deps={deps} onOpenSlice={onOpenSlice} onChecks={() => onTab('checks')} />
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

/** The newest review's verdict with who gave it and how many findings it left. */
function VerdictCard({ detail }: { readonly detail: Detail }) {
  const verdict = newest(detail.revisions.filter((each) => each.outcome !== null));
  if (verdict?.outcome == null) return null;
  const reviewer = detail.steps.find((step) => step.type === 'review' && step.model != null);
  const findings = detail.evidence.find((each) => each.kind === 'review')?.findings?.length ?? 0;
  return (
    <Panel title="Reviewer verdict" {...(findings > 0 ? { count: `${findings} ${findings === 1 ? 'finding' : 'findings'}` } : {})}>
      <div>
        <StatusRow layout="stacked" tone={OUTCOME[verdict.outcome][1]} title={OUTCOME[verdict.outcome][0]} code={revisionName(verdict)}
          {...(reviewer?.model == null ? {} : { badge: <ModelPill model={reviewer.model} runner={reviewer.runner} /> })} />
        {verdict.outcomeText !== null && <Under><p className="whitespace-pre-wrap">{verdict.outcomeText}</p></Under>}
      </div>
    </Panel>
  );
}

/** `model · runner`, as a step or reviewer is said everywhere in the drawer. */
const ModelPill = ({ model, runner }: { readonly model: string; readonly runner: string | null | undefined }) => <Chip code>{runner == null ? model : `${model} · ${runner}`}</Chip>;

function ChecksTab({ detail, checks }: { readonly detail: Detail; readonly checks: Plan['checkItems'] }) {
  const planned = new Map(checks.map((item) => [item.id, item]));
  const byCheck = new Map<string | null, Detail['evidence'][number][]>();
  for (const each of detail.evidence) byCheck.set(each.checkId, [...(byCheck.get(each.checkId) ?? []), each]);
  const loose = byCheck.get(null) ?? [];
  return (
    <>
      {detail.checks.length === 0 ? <EmptyState size="inline" description="No checks." /> : (
        <Panel title="Checks" count={detail.checks.length}>
          {detail.checks.map((check) => {
            const items = byCheck.get(check.checkId) ?? [];
            const reason = check.reason ?? (check.status === 'unknown' ? 'Not ruled yet' : null);
            const item = planned.get(check.checkId);
            return (
              <div key={check.checkId} data-check={check.checkId}>
                <StatusRow layout="stacked" tone={CHECK[check.status][1]} code={check.n} title={item?.text ?? check.checkId}
                  badge={<span className="flex flex-wrap items-center gap-1.5">{item?.proof === 'by hand' && <Chip>By hand</Chip>}<SaidBadge said={CHECK[check.status]} /></span>} />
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

/** The last lines of a failure's output, open to read where a hold's card carries one. */
const TAIL_LINES = 12;
export function FailureTail({ text }: { readonly text: string }) {
  if (text.trim() === '') return null;
  return <pre aria-label="Failure output" className="max-h-48 overflow-auto rounded-md bg-muted/40 p-2 font-mono text-[11px] break-words whitespace-pre-wrap">{text.trimEnd().split('\n').slice(-TAIL_LINES).join('\n')}</pre>;
}

/** A review's findings, one line each. */
const Findings = ({ findings }: { readonly findings: readonly string[] | undefined }) =>
  findings !== undefined && findings.length > 0 && <ul aria-label="Findings" className="list-disc pl-5 text-[12px]">{findings.map((finding, at) => <li key={at}>{finding}</li>)}</ul>;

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
/** Dispatch outcomes as the server reports them: an interrupted or timed-out step did not finish, so it reads as failed. */
const STEP_TONE: Readonly<Record<string, StatusTone>> = { ...STEP_STATUS_TONE, interrupted: 'failed', timed_out: 'failed' };
const LONG = 160;
const when = (at: number): string => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

type RunStep = NonNullable<Run['steps']>[number];
/** A run's dispatches in the order they started; one without a start time (never began) goes last. A run read without dispatches is one step of its own. */
function stepsOf(run: Run): readonly RunStep[] {
  const steps = run.steps ?? [];
  if (steps.length === 0) return [{ name: run.step ?? 'run', type: run.step ?? 'run', status: run.status, startedAt: run.startedAt, endedAt: run.endedAt, sessionId: run.sessionId }];
  return [...steps].sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity));
}

const cap = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);

/** A step's summary as its one-line outcome, and the whole of it when there is more than that line. */
function outcomeOf(summary: string | null | undefined): { readonly line: string; readonly full: string | null } {
  const text = (summary ?? '').trim();
  const long = text.length > LONG || text.includes('\n');
  const [first = ''] = text.split('\n', 1);
  return { line: long ? `${first.slice(0, LONG)}…` : first, full: long ? text : null };
}

/** A step's heading line: its name, which attempt it was, the model that ran it and how long it took. */
function TimelineStepHeader({ step }: { readonly step: RunStep }) {
  const took = step.startedAt == null || step.endedAt == null ? null : duration(step.endedAt - step.startedAt);
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <b className="text-[13px]">{cap(step.name)}</b>
      {(step.attempt ?? 1) > 1 && <span className="text-xs text-muted-foreground">{`attempt ${step.attempt}`}</span>}
      {step.model != null && <ModelPill model={step.model} runner={step.runner} />}
      {took !== null && <span className="text-xs text-muted-foreground tabular-nums">{took}</span>}
    </div>
  );
}

/** One dispatch: its status glyph and name, who ran it and for how long, what it concluded, and where to read it. */
function TimelineStep({ projectId, step, onOpen }: { readonly projectId: string; readonly step: RunStep; readonly onOpen: (step: TranscriptStep) => void }) {
  const outcome = outcomeOf(step.summary);
  return (
    <li data-step={step.name} className="relative flex flex-col gap-1 pb-4 pl-7 last:pb-0">
      <span className="absolute top-0.5 left-0"><StatusIcon tone={STEP_TONE[step.status] ?? 'planned'} /></span>
      <TimelineStepHeader step={step} />
      <StepTokenBadge step={step} className="self-start" />
      {step.handoff != null && step.dispatchId != null && <StepHandoffPill projectId={projectId} dispatchId={step.dispatchId} handoff={step.handoff} />}
      {outcome.line !== '' && <p className="text-xs text-muted-foreground">{outcome.line}</p>}
      <div className="flex flex-wrap gap-2">
        {step.sessionId != null && <button type="button" className={pill} onClick={() => onOpen(step)}>View transcript</button>}
        {outcome.full !== null && <Disclosure summary="View log"><pre className="font-mono text-[11px] break-words whitespace-pre-wrap">{outcome.full}</pre></Disclosure>}
      </div>
    </li>
  );
}

/** Every run, oldest first, as a vertical stepper of the steps it dispatched: what happened, in the order it happened. */
function TimelineTab({ projectId, runs, onOpenTranscript }: { readonly projectId: string; readonly runs: readonly Run[] | null; readonly onOpenTranscript: (step: TranscriptStep) => void }) {
  if (runs === null) return <p className="text-muted-foreground">Loading the runs…</p>;
  if (runs.length === 0) return <EmptyState size="inline" description="No runs yet." />;
  return (
    <>
      {[...runs].reverse().map((run, at) => (
        <Panel key={run.runId} title={`Attempt ${at + 1}`} count={when(run.startedAt)}>
          <PanelRow top>
            <ol aria-label={`Attempt ${at + 1} steps`} className="flex w-full flex-col">
              {stepsOf(run).map((step, index) => <TimelineStep key={step.dispatchId ?? `${step.name}-${index}`} projectId={projectId} step={step} onOpen={onOpenTranscript} />)}
            </ol>
          </PanelRow>
          <PanelRow><StatusBadge tone={RUN_TONE[run.status]} icon={false}>{cap(run.status)}</StatusBadge></PanelRow>
        </Panel>
      ))}
    </>
  );
}
