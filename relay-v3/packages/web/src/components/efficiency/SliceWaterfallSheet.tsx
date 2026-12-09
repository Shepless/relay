import { isId, sliceStatusOf, type RpcOutput, type RunId, type SliceId } from '@relay-v3/contract';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useState, type CSSProperties, type ReactNode } from 'react';
import { Badge } from '../../ui/badge';
import { Button } from '../../ui/button';
import { ButtonGroup } from '../../ui/button-group';
import { Card } from '../../ui/card';
import { cn } from '../../ui/cn';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../ui/collapsible';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../../ui/sheet';
import { SliceStatusBadge } from '../../ui/status-badge';
import { WorkTypeBadge } from '../../ui/work-type-badge';
import { CostSourceBadge, costText } from './CostSourceBadge';
import { DRILLDOWN_SHEET, DrilldownNote, useDrilldown } from './drilldown';
import { checkRunPhaseLabel, compactTokens, failureLabel, percent, routeOf, span, storedVerdictLabel } from './format';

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

/** Each working step type's chart series; a step that is only a wait (the owner's gate) is drawn muted. */
const STEP_COLOUR: ReadonlyMap<string, string> = new Map([
  ['agent', 'var(--series-1)'], ['command', 'var(--series-2)'], ['review', 'var(--series-3)'], ['repair', 'var(--series-4)'], ['merge', 'var(--series-5)'],
]);
const colourOf = (stepType: string): string => STEP_COLOUR.get(stepType) ?? 'var(--muted-foreground)';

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
        <code className="min-w-0 flex-1 basis-40 truncate font-mono">{run.command}</code>
        <Badge variant="outline" size="xs">{checkRunPhaseLabel(run.phase)}</Badge>
        <Badge variant="secondary" size="xs">{run.classification === null ? run.outcome : `${run.outcome} · ${run.classification}`}</Badge>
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

function StepDetails({ step }: { readonly step: Step }) {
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

function StepRow({ step, bar }: { readonly step: Step; readonly bar: Bar }) {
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
        <CollapsibleContent><StepDetails step={step} /></CollapsibleContent>
      </Collapsible>
    </li>
  );
}

function Summary({ summary }: { readonly summary: Waterfall['summary'] }) {
  return (
    <Card className="gap-0 px-3 py-3">
      <dl aria-label="Summary" className="grid grid-cols-2 gap-x-3 gap-y-2.5 text-xs sm:grid-cols-4">
        <Fact label="Delivery">{span(summary.deliveryMs)}</Fact>
        <Fact label="Queued">{span(summary.queueWaitMs)}</Fact>
        <Fact label="On hold">{span(summary.holdWaitMs)}</Fact>
        <Fact label="Model time">{span(summary.llmActiveMs)}</Fact>
        <Fact label="Checks">{span(summary.checkDurationMs)}</Fact>
        <Fact label="Lease wait">{span(summary.checkLeaseWaitMs)}</Fact>
        <Fact label="Cost"><span className="inline-flex flex-wrap items-center gap-1.5">{costText(summary.costUsd, summary.costSource)}<CostSourceBadge source={summary.costSource} /></span></Fact>
        <Fact label="Cache hit">{percent(summary.cacheHitRate)}</Fact>
      </dl>
    </Card>
  );
}

function Timeline({ steps, truncated }: { readonly steps: readonly Step[]; readonly truncated: boolean }) {
  const { bars, totalMs } = layout(steps);
  return (
    <section aria-label="Step waterfall" className="flex flex-col gap-1">
      <div aria-hidden className="grid grid-cols-[6.5rem_minmax(0,1fr)_auto] gap-2 text-[10px] text-muted-foreground sm:grid-cols-[9rem_minmax(0,1fr)_auto]">
        <span />
        <span className="flex justify-between"><span>0</span><span>{span(totalMs)}</span></span>
        <span className="w-3.5" />
      </div>
      <ul className="divide-y">
        {steps.map((step, at) => <StepRow key={step.dispatchId} step={step} bar={bars[at] ?? { left: 0, width: 0, active: 1 }} />)}
      </ul>
      {truncated && <p className="pt-1 text-xs text-muted-foreground">Some history for this slice was trimmed; the summary counts every step.</p>}
    </section>
  );
}

/** What a slice is and where it stands, under its title. */
function SliceMeta({ slice }: { readonly slice: Waterfall }) {
  const workflowSlug = slice.runs.find((run) => run.runId === slice.runId)?.workflowSlug;
  return (
    <>
      <WorkTypeBadge slug={workflowSlug ?? slice.sliceKind} size="xs" />
      <SliceStatusBadge status={sliceStatusOf(slice)} size="xs" dot />
    </>
  );
}

function WaterfallContent({ slice, chosenRunId, onChooseRun }: { readonly slice: Waterfall; readonly chosenRunId: RunId | null; readonly onChooseRun: (runId: RunId) => void }) {
  return (
    <>
      {slice.runs.length > 1 && (
        <ButtonGroup
          label="Run"
          fill
          options={slice.runs.map((run, at) => ({ value: run.runId, label: `Run ${slice.runs.length - at}` }))}
          value={chosenRunId ?? slice.runId ?? ''}
          onChange={(value) => isId('run', value) && onChooseRun(value)}
        />
      )}
      <Summary summary={slice.summary} />
      {slice.steps.length === 0 ? <DrilldownNote>This slice has no steps yet.</DrilldownNote> : <Timeline steps={slice.steps} truncated={slice.truncated} />}
    </>
  );
}

function WaterfallBody({ projectId, sliceId, onBack }: Pick<SliceWaterfallSheetProps, 'projectId' | 'onBack'> & { readonly sliceId: SliceId }) {
  const [runId, setRunId] = useState<RunId | null>(null);
  const read = useDrilldown('efficiency.sliceWaterfall', runId === null ? { sliceId } : { sliceId, runId }, projectId);
  const slice = read.value;
  return (
    <>
      <SheetHeader className="gap-2 pr-12">
        {onBack !== undefined && (
          <Button type="button" variant="ghost" size="sm" onClick={onBack} className="-ml-2 w-fit">
            <ChevronLeft aria-hidden />Back to release
          </Button>
        )}
        <SheetTitle>{slice === null ? 'Slice' : slice.title}</SheetTitle>
        <SheetDescription asChild>
          <div className="flex flex-wrap items-center gap-1.5">{slice === null ? 'Its steps, and where the time went.' : <SliceMeta slice={slice} />}</div>
        </SheetDescription>
      </SheetHeader>
      <div aria-busy={read.pending} className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto border-t px-4 pb-4 pt-3">
        {read.error !== null && <DrilldownNote onRetry={read.retry}>{`The slice could not be read: ${read.error}`}</DrilldownNote>}
        {slice === null && read.error === null && <DrilldownNote>Reading the slice…</DrilldownNote>}
        {slice !== null && <WaterfallContent slice={slice} chosenRunId={runId} onChooseRun={setRunId} />}
      </div>
    </>
  );
}

/**
 * One slice's step waterfall in a contextual sheet: its summary, each step as a bar on one shared time axis (solid
 * while working, hatched while waiting, outlined and labelled when it failed), and per step its route, tokens, cost and
 * check runs. With more than one run, the run to show can be chosen.
 */
export function SliceWaterfallSheet({ sliceId, onClose, ...body }: SliceWaterfallSheetProps) {
  return (
    <Sheet open={sliceId !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent className={DRILLDOWN_SHEET}>
        {sliceId !== null && <WaterfallBody key={sliceId} sliceId={sliceId} {...body} />}
      </SheetContent>
    </Sheet>
  );
}
