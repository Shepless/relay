import { isId, sliceStatusOf, type RpcOutput, type RunId, type SliceId } from '@relay-v3/contract';
import { ChevronRight } from 'lucide-react';
import { useState, type CSSProperties, type ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../ui/collapsible';
import { Badge } from '../relay/Badge';
import { Button } from '../relay/Button';
import { Stat, StatGrid } from '../relay/Extras';
import { Select } from '../relay/Form';
import { Panel } from '../relay/Panel';
import { SegmentedControl } from '../relay/SegmentedControl';
import { SliceStatusBadge, WorkTypeLabel, workTypeFromSlug } from '../relay/Status';
import { Sheet } from '../relay/Templates';
import { CheckCommand } from './CheckTelemetry';
import { CostSourceBadge, costText } from './CostSourceBadge';
import { useDrilldown } from './drilldown';
import { compactTokens } from '../format-tokens';
import { checkRunPhaseLabel, failureLabel, percent, routeOf, span, storedVerdictLabel } from './format';
import { ReportNote } from './ReportNote';
import { AgentTranscriptSlideOver } from '../AgentTranscriptSlideOver';
import { stepTranscriptOf, type TranscriptStep } from '../SliceStepTrack';

type Waterfall = RpcOutput<'efficiency.sliceWaterfall'>;
type Step = Waterfall['steps'][number];
type CheckRun = Step['checkRuns'][number];

interface SliceWaterfallSheetProps {
  readonly projectId: string;
  /** The slice shown, or null when the sheet is closed. */
  readonly sliceId: SliceId | null;
  /** Goes back to the release this slice was opened from; without it there is no way back. */
  readonly onBack?: () => void;
  readonly onClose: () => void;
}

/** Each working step type's chart series, in the one fixed order every chart keeps; a step that is only a wait (the owner's gate) is drawn muted. */
const STEP_TYPES = ['agent', 'command', 'review', 'repair', 'merge'] as const;
const colourOf = (stepType: string): string => {
  const at = (STEP_TYPES as readonly string[]).indexOf(stepType);
  return at < 0 ? 'var(--muted-foreground)' : `var(--series-${at + 1})`;
};

interface Bar {
  readonly left: number;
  readonly width: number;
  /** The share of the bar that is the step working; the rest is it waiting. */
  readonly active: number;
}

/**
 * Each step's place on one shared time axis, in percent. A step still open ends where its own time does, and a bar is
 * never shorter than the time the step reports (its clock and its timestamps are read apart).
 */
function layout(steps: readonly Step[]): { readonly bars: readonly Bar[]; readonly totalMs: number } {
  const start = Math.min(...steps.map((step) => step.createdAt));
  const own = steps.map((step) => Math.max((step.endedAt ?? step.createdAt) - step.createdAt, step.activeMs + step.waitMs));
  const totalMs = Math.max(1, ...steps.map((step, at) => step.createdAt - start + (own[at] ?? 0)));
  return {
    totalMs,
    bars: steps.map((step, at) => {
      const worked = step.activeMs + step.waitMs;
      return { left: ((step.createdAt - start) / totalMs) * 100, width: ((own[at] ?? 0) / totalMs) * 100, active: worked === 0 ? 1 : step.activeMs / worked };
    }),
  };
}

// Not every failure carries a kind: step exceptions, a failed report_done, timeouts and migrated rows record only the outcome.
const failed = (step: Step): boolean => step.failureKind !== null || step.outcome === 'failed' || step.outcome === 'timed_out';

function Fact({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="break-words tabular-nums">{children}</dd>
    </div>
  );
}

const orDash = (value: number | null, show: (value: number) => string): string => (value === null ? '—' : show(value));

function CheckRunItem({ run }: { readonly run: CheckRun }) {
  return (
    <li className="rounded-md border p-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <code className="min-w-0 flex-1 basis-40 truncate"><CheckCommand cwd={run.cwd} command={run.command} /></code>
        <Badge variant="outline">{checkRunPhaseLabel(run.phase)}</Badge>
        <Badge>{run.classification === null ? run.outcome : `${run.outcome} · ${run.classification}`}</Badge>
      </div>
      <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1.5 sm:grid-cols-5">
        <Fact label="Duration">{span(run.durationMs)}</Fact>
        <Fact label="Lease wait">{span(run.leaseWaitMs)}</Fact>
        <Fact label="CPU time">{span(run.cpuMs)}</Fact>
        <Fact label="Peak RAM">{orDash(run.peakRssMb, (mb) => `${mb} MB`)}</Fact>
        <Fact label="Peak procs">{orDash(run.peakProcs, String)}</Fact>
      </dl>
    </li>
  );
}

function StepDetails({ step, onTranscript }: { readonly step: Step; readonly onTranscript: (step: Step) => void }) {
  const route = step.runner === null || step.model === null ? step.stepType : routeOf({ runner: step.runner, model: step.model, effort: step.effort, speed: null });
  return (
    <div className="flex flex-col gap-3 pb-3 pl-1 pt-2 text-xs">
      <dl className="grid grid-cols-2 gap-x-3 gap-y-2 sm:grid-cols-3">
        <Fact label="Route">{route}</Fact>
        <Fact label="Time">{`${span(step.activeMs)} working · ${span(step.waitMs)} waiting`}</Fact>
        <Fact label="Cost"><span className="inline-flex flex-wrap items-center gap-1.5">{costText(step.costUsd, step.costSource)}<CostSourceBadge source={step.costSource} /></span></Fact>
        <Fact label="Tokens">{`${compactTokens(step.inputTokens)} in · ${compactTokens(step.outputTokens)} out · ${compactTokens(step.cacheReadTokens)} cached`}</Fact>
        {step.verdict !== null && <Fact label="Verdict">{storedVerdictLabel(step.verdict)}</Fact>}
        {step.failureKind !== null && <Fact label="Failure">{failureLabel(step.failureKind)}</Fact>}
      </dl>
      {step.sessionId != null && <Button variant="outline" size="sm" className="self-start" onClick={() => onTranscript(step)}>View transcript</Button>}
      {step.summary !== null && <p className="line-clamp-4 break-words text-muted-foreground">{step.summary}</p>}
      {step.checkRuns.length > 0 && (
        <ul aria-label={`Check runs of ${step.stepName}`} className="flex flex-col gap-2">
          {step.checkRuns.map((run) => <CheckRunItem key={run.checkRunId} run={run} />)}
        </ul>
      )}
    </div>
  );
}

const HATCH = (colour: string): CSSProperties => ({ backgroundImage: `repeating-linear-gradient(135deg, ${colour} 0 2px, transparent 2px 5px)` });

function StepRow({ step, bar, onTranscript }: { readonly step: Step; readonly bar: Bar; readonly onTranscript: (step: Step) => void }) {
  const colour = colourOf(step.stepType);
  const label = `${step.stepName}: ${span(step.activeMs)} working, ${span(step.waitMs)} waiting`;
  return (
    <li>
      <Collapsible>
        <CollapsibleTrigger className="grid w-full grid-cols-[6.5rem_minmax(0,1fr)_auto] items-center gap-2 rounded-sm py-1.5 text-left text-xs hover:bg-muted/50 sm:grid-cols-[9rem_minmax(0,1fr)_auto]">
          <span className="min-w-0">
            <span className="block truncate font-medium">{step.attempt > 1 ? `${step.stepName} · try ${step.attempt}` : step.stepName}</span>
            {failed(step) && <span className="text-[10px] font-medium text-destructive">Failed</span>}
          </span>
          <span className="relative h-4 rounded-sm bg-muted/40">
            <span role="img" aria-label={label} className={cn('absolute inset-y-0 flex min-w-[3px] overflow-hidden rounded-sm', failed(step) && 'ring-2 ring-destructive')} style={{ left: `${bar.left}%`, width: `${bar.width}%` }}>
              <span style={{ flexBasis: `${bar.active * 100}%`, backgroundColor: colour }} />
              <span className="flex-1" style={HATCH(colour)} />
            </span>
          </span>
          <ChevronRight aria-hidden className="size-3.5 text-muted-foreground" />
        </CollapsibleTrigger>
        <CollapsibleContent><StepDetails step={step} onTranscript={onTranscript} /></CollapsibleContent>
      </Collapsible>
    </li>
  );
}

function Summary({ summary }: { readonly summary: Waterfall['summary'] }) {
  const cost = <span className="inline-flex flex-wrap items-center gap-1.5">{costText(summary.costUsd, summary.costSource)}<CostSourceBadge source={summary.costSource} /></span>;
  return (
    <StatGrid framed>
      <Stat label="Delivery" value={span(summary.deliveryMs)} />
      <Stat label="Queued" value={span(summary.queueWaitMs)} />
      <Stat label="On hold" value={span(summary.holdWaitMs)} />
      <Stat label="Model time" value={span(summary.llmActiveMs)} />
      <Stat label="Checks" value={span(summary.checkDurationMs)} />
      <Stat label="Lease wait" value={span(summary.checkLeaseWaitMs)} />
      <Stat label="Cost" value={cost} />
      <Stat label="Cache hit" value={percent(summary.cacheHitRate)} />
    </StatGrid>
  );
}

/** The step types a bar can be, each beside its series colour. */
function Legend() {
  return (
    <ul aria-label="Legend" className="caption m-0 flex list-none flex-wrap gap-x-3 gap-y-1 px-4 py-2 text-muted-foreground">
      {STEP_TYPES.map((type) => <li key={type} className="flex items-center gap-1.5"><span className="size-2 rounded-sm" style={{ background: colourOf(type) }} />{type[0]?.toUpperCase()}{type.slice(1)}</li>)}
    </ul>
  );
}

function Timeline({ steps, truncated, onTranscript }: { readonly steps: readonly Step[]; readonly truncated: boolean; readonly onTranscript: (step: Step) => void }) {
  const { bars, totalMs } = layout(steps);
  return (
    <>
      <Panel title="Step waterfall" count={steps.length}>
        <Legend />
        <div aria-hidden className="grid grid-cols-[6.5rem_minmax(0,1fr)_auto] gap-2 px-4 pt-2 text-[10px] text-muted-foreground sm:grid-cols-[9rem_minmax(0,1fr)_auto]">
          <span />
          <span className="flex justify-between"><span>0</span><span>{span(totalMs)}</span></span>
          <span className="w-3.5" />
        </div>
        <ul className="m-0 list-none divide-y divide-border px-4 pb-1">
          {steps.map((step, at) => <StepRow key={step.dispatchId} step={step} bar={bars[at] ?? { left: 0, width: 0, active: 1 }} onTranscript={onTranscript} />)}
        </ul>
      </Panel>
      {truncated && <p className="small m-0 text-muted-foreground">Some history for this slice was trimmed; the summary counts every step.</p>}
    </>
  );
}

/** What a slice is and where it stands, under its title. */
function SliceMeta({ slice }: { readonly slice: Waterfall }) {
  const workflowSlug = slice.runs.find((run) => run.runId === slice.runId)?.workflowSlug;
  return (
    <>
      <WorkTypeLabel type={workTypeFromSlug(workflowSlug ?? slice.sliceKind)} />
      <SliceStatusBadge status={sliceStatusOf(slice)} />
    </>
  );
}

/** At most five runs fit as segments; more become a choice list. */
const MAX_SEGMENTS = 5;

function RunChoice({ runs, value, onChooseRun }: { readonly runs: Waterfall['runs']; readonly value: string; readonly onChooseRun: (runId: RunId) => void }) {
  const items = runs.map((run, at) => ({ value: run.runId, label: `Run ${runs.length - at}` }));
  const choose = (next: string) => isId('run', next) && onChooseRun(next);
  return items.length <= MAX_SEGMENTS
    ? <SegmentedControl size="md" aria-label="Run" items={items} value={value} onValueChange={choose} />
    : <Select aria-label="Run" options={items} value={value} onValueChange={choose} />;
}

function WaterfallContent({ slice, chosenRunId, onChooseRun, onTranscript }: { readonly slice: Waterfall; readonly chosenRunId: RunId | null; readonly onChooseRun: (runId: RunId) => void; readonly onTranscript: (step: Step) => void }) {
  return (
    <>
      {slice.runs.length > 1 && <RunChoice runs={slice.runs} value={chosenRunId ?? slice.runId ?? ''} onChooseRun={onChooseRun} />}
      <Summary summary={slice.summary} />
      {slice.steps.length === 0 ? <ReportNote>This slice has no steps yet.</ReportNote> : <Timeline steps={slice.steps} truncated={slice.truncated} onTranscript={onTranscript} />}
    </>
  );
}

/** A waterfall step as a transcript step: an unended step is still working; an ended one stands at its outcome, else its state. */
const transcriptStepOf = (step: Step): TranscriptStep => ({
  name: step.stepName, agent: step.runner, status: step.endedAt === null ? 'running' : step.outcome ?? step.state, sessionId: step.sessionId ?? null, startedAt: step.createdAt, endedAt: step.endedAt,
});

function OpenSlice({ projectId, sliceId, onBack, onClose }: Omit<SliceWaterfallSheetProps, 'sliceId'> & { readonly sliceId: SliceId }) {
  const [runId, setRunId] = useState<RunId | null>(null);
  const read = useDrilldown('efficiency.sliceWaterfall', runId === null ? { sliceId } : { sliceId, runId }, projectId);
  const slice = read.value;
  const [opened, setOpened] = useState<Step | null>(null);
  const agent = stepTranscriptOf(slice?.title ?? 'Slice', opened === null ? null : transcriptStepOf(opened));
  return (
    <>
    <Sheet
      open
      onOpenChange={(open) => !open && onClose()}
      kind="inspector"
      className="max-md:h-[92vh]"
      title={slice === null ? 'Slice' : slice.title}
      badges={slice === null ? null : <SliceMeta slice={slice} />}
      below={onBack === undefined ? undefined : (
        <div className="px-4 pb-2 md:px-6">
          <Button variant="ghost" size="sm" icon="arrow-left" onClick={onBack} className="-ml-2.5">Back to release</Button>
        </div>
      )}
    >
      <div aria-busy={read.pending} className="flex flex-col gap-4 p-4 md:px-6">
        {read.error !== null && <Panel tone="failed"><ReportNote onRetry={read.retry}>{`The slice could not be read: ${read.error}`}</ReportNote></Panel>}
        {slice === null && read.error === null && <ReportNote>Reading the slice…</ReportNote>}
        {slice !== null && <WaterfallContent slice={slice} chosenRunId={runId} onChooseRun={setRunId} onTranscript={setOpened} />}
      </div>
    </Sheet>
    <AgentTranscriptSlideOver projectId={projectId} agent={agent} onClose={() => setOpened(null)} />
    </>
  );
}

/**
 * One slice's step waterfall in an inspector sheet: its summary, each step as a bar on one shared time axis (solid
 * while working, hatched while waiting, outlined and labelled when it failed), and per step its route, tokens, cost and
 * check runs. With more than one run, the run to show can be chosen. Closed (no slice), it draws nothing.
 */
export function SliceWaterfallSheet({ sliceId, ...body }: SliceWaterfallSheetProps) {
  return sliceId === null ? null : <OpenSlice key={sliceId} sliceId={sliceId} {...body} />;
}
