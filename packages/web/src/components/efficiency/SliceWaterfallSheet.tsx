import { isId, modelLabel, ownerLabel, plainLabel, routeLabel, sliceStatusOf, type RpcOutput, type RunId, type SliceId } from '@relay-v3/contract';
import { useState, type ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../ui/collapsible';
import { AgentTranscriptSlideOver } from '../AgentTranscriptSlideOver';
import { compactTokens } from '../format-tokens';
import { Badge } from '../relay/Badge';
import { OwnerSurface } from '../relay/OwnerSurface';
import { Button } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { Select } from '../relay/Form';
import { DrillPage } from '../relay/Mobile';
import { SegmentedControl } from '../relay/SegmentedControl';
import { SliceStatusBadge, WorkTypeLabel, workTypeFromSlug } from '../relay/Status';
import { DetailHeader, Page } from '../relay/Templates';
import { blocksWork, stepTranscriptOf, type TranscriptStep } from '../SliceStepTrack';
import { CheckCommand } from './CheckTelemetry';
import { useDrilldown } from './drilldown';
import { EditorialBarHeader, hatchStyle, ModelGlyph, modelVisualOf } from './EditorialBarRow';
import { clockSpan, costText, DASH, dollars, percent, span } from './format';

type Waterfall = RpcOutput<'efficiency.sliceWaterfall'>;
type Step = Waterfall['steps'][number];
type CheckRun = Step['checkRuns'][number];

interface SliceWaterfallProps {
  readonly projectId: string;
  readonly sliceId: SliceId;
  /** When true, omits the outer `Page` and `DetailHeader` for embedding inside the 2-pane release drill. */
  readonly embedded?: boolean | undefined;
  /** Short label of the parent release (e.g. `v3.70.0`). */
  readonly backLabel?: string | undefined;
  readonly backHref?: string | undefined;
  readonly phone?: boolean | undefined;
  /** Goes back to the release this slice was opened from; without it there is no way back. */
  readonly onBack?: (() => void) | undefined;
}

const STEP_TYPES = ['agent', 'command', 'review', 'repair', 'merge'] as const;
const fallbackColorOf = (stepType: string): string => {
  const at = (STEP_TYPES as readonly string[]).indexOf(stepType);
  return at < 0 ? 'var(--muted-foreground)' : `var(--series-${at + 1})`;
};
const stepVisualOf = (step: Step) => {
  if (step.runner !== null && step.model !== null) return modelVisualOf(step.runner, step.model);
  return { shape: null, color: fallbackColorOf(step.stepType) };
};

interface Bar {
  readonly left: number;
  readonly width: number;
  readonly active: number;
}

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

const failed = (step: Step): boolean => step.failureKind !== null || step.outcome === 'failed' || step.outcome === 'timed_out';
const roundOf = (step: Step): number => step.round ?? step.attempt;
const orDash = (value: number | null, show: (value: number) => string): string => (value === null ? DASH : show(value));
const formatStepCost = (usd: number | null, source: Step['costSource']): string => {
  if (usd === null || source === 'unknown') return DASH;
  const text = dollars(usd);
  return source === 'estimated' || source === 'mixed' ? `~${text}` : text;
};

const WF_GRID = 'sm:grid-cols-[minmax(0,190px)_minmax(100px,1fr)_64px_64px]';

function Fact({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs leading-[18px] text-muted-foreground">{label}</dt>
      <dd className="m-0 wrap-anywhere text-[13px] leading-[18px] text-foreground tabular-nums">{children}</dd>
    </div>
  );
}

function CheckRunItem({ run }: { readonly run: CheckRun }) {
  const isFailure = run.outcome === 'failed' || run.outcome === 'timed_out';
  return (
    <li className="flex flex-col gap-1.5 rounded-md border border-edge p-2.5 md:px-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <code className="min-w-0 flex-1 basis-32 truncate font-mono text-xs"><CheckCommand cwd={run.cwd} command={run.command} /></code>
        <Badge variant="outline">{ownerLabel('checkPhase', run.phase)}</Badge>
        <Badge variant="outline" className={isFailure ? 'border-destructive/40 text-destructive' : undefined}>
          {ownerLabel('checkOutcome', run.classification ?? run.outcome)}
        </Badge>
      </div>
      <dl className="m-0 grid grid-cols-2 gap-x-4 gap-y-1.5 sm:grid-cols-5">
        <Fact label="Duration">{span(run.durationMs)}</Fact>
        <Fact label="Wait">{span(run.leaseWaitMs)}</Fact>
        <Fact label="Processor time">{span(run.cpuMs)}</Fact>
        <Fact label="Peak memory">{orDash(run.peakRssMb, (mb) => `${mb} MB`)}</Fact>
        <Fact label="Peak processes">{orDash(run.peakProcs, String)}</Fact>
      </dl>
    </li>
  );
}

function StepDetails({ step, onTranscript }: { readonly step: Step; readonly onTranscript: (step: Step) => void }) {
  const model = step.runner === null || step.model === null ? ownerLabel('stepType', step.stepType) : routeLabel({ runner: step.runner, model: step.model, effort: step.effort });
  return (
    <div className="mt-0.5 mb-2 flex flex-col gap-3 rounded-md bg-composer px-3.5 py-3">
      <dl className="m-0 grid grid-cols-2 gap-x-4 gap-y-2 md:grid-cols-3">
        <Fact label={step.model === null ? 'Kind' : 'Model'}>{model}</Fact>
        <Fact label="Time">{`${span(step.activeMs)} working · ${span(step.waitMs)} waiting`}</Fact>
        <Fact label="Cost">{costText(step.costUsd, step.costSource)}</Fact>
        <Fact label="Tokens">{`${compactTokens(step.inputTokens)} in · ${compactTokens(step.outputTokens)} out · ${compactTokens(step.cacheReadTokens)} reused`}</Fact>
        {step.verdict !== null && <Fact label="Verdict">{plainLabel(step.verdict)}</Fact>}
        {step.failureKind !== null && <Fact label="Failure">{ownerLabel('failure', step.failureKind)}</Fact>}
      </dl>
      {step.summary !== null && <p className="m-0 line-clamp-4 wrap-anywhere text-xs leading-[18px] text-muted-foreground">{step.summary}</p>}
      {step.checkRuns.length > 0 && (
        <ul aria-label={`Check runs of ${ownerLabel('step', step.stepName)}`} className="m-0 flex list-none flex-col gap-2 p-0">
          {step.checkRuns.map((run) => <CheckRunItem key={run.checkRunId} run={run} />)}
        </ul>
      )}
      {step.sessionId != null && (
        <Button variant="outline" size="sm" icon="file-text" className="self-start max-md:h-9" onClick={() => onTranscript(step)}>
          View transcript
        </Button>
      )}
    </div>
  );
}

function stepSubtitle(step: Step): ReactNode {
  if (blocksWork(step.verdict)) {
    return (
      <span className="inline-flex items-center gap-1.5">
        <span aria-hidden="true" className="size-1.5 rounded-full bg-destructive" />
        {[step.model === null ? null : modelLabel(step.model), plainLabel(step.verdict!).toLowerCase()].filter(Boolean).join(' · ')}
      </span>
    );
  }
  const isFailed = failed(step);
  if (isFailed) {
    return (
      <span className="inline-flex items-center gap-1.5">
        <span aria-hidden="true" className="size-1.5 rounded-full bg-destructive" />
        {step.failureKind !== null ? ownerLabel('failure', step.failureKind) : ownerLabel('checkOutcome', step.outcome ?? 'failed')}
      </span>
    );
  }
  if (step.model !== null) {
    const model = modelLabel(step.model);
    return step.verdict !== null ? `${model} · ${plainLabel(step.verdict).toLowerCase()}` : model;
  }
  if (step.waitMs > step.activeMs && step.activeMs === 0) {
    return (
      <span className="inline-flex items-center gap-1.5">
        <span aria-hidden="true" className="size-1.5 rounded-full bg-warning" />
        Waiting
      </span>
    );
  }
  if (step.outcome === 'ok' || step.outcome === 'passed') {
    return (
      <span className="inline-flex items-center gap-1.5">
        <span aria-hidden="true" className="size-1.5 rounded-full bg-success" />
        Passed
      </span>
    );
  }
  return ownerLabel('stepType', step.stepType);
}

function StepRow({ step, bar, onTranscript }: { readonly step: Step; readonly bar: Bar; readonly onTranscript: (step: Step) => void }) {
  const visual = stepVisualOf(step);
  const isHatched = step.stepType === 'repair';
  const name = ownerLabel('step', step.stepName);
  const label = `${name}: ${span(step.activeMs)} working, ${span(step.waitMs)} waiting`;
  const costDisplay = formatStepCost(step.costUsd, step.costSource);
  const round = roundOf(step);
  const title = [
    name,
    round > 1 ? `try ${round}` : null,
    (step.laneCount ?? 1) > 1 && step.lane != null ? `lane ${step.lane}/${step.laneCount}` : null,
  ].filter(Boolean).join(' · ');

  return (
    <li className="border-b border-edge">
      <Collapsible>
        <CollapsibleTrigger
          className={cn(
            'group touch-row flex w-full min-w-0 cursor-pointer flex-wrap items-center gap-x-3.5 gap-y-1.5 py-2.5 text-left outline-none hover:bg-foreground/4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary sm:grid sm:gap-x-4 sm:py-2',
            WF_GRID,
          )}
        >
          <span className="flex min-w-0 flex-1 items-center gap-2.5 sm:flex-initial">
            {visual.shape !== null && <ModelGlyph shape={visual.shape} color={visual.color} />}
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] leading-[18px] font-medium text-foreground">
                {title}
              </span>
              <span className="block truncate text-xs leading-4 text-muted-foreground">{stepSubtitle(step)}</span>
            </span>
          </span>
          <span className="order-2 basis-full min-w-0 sm:order-none sm:basis-auto">
            <span className="relative flex h-3.5 min-w-0 overflow-hidden rounded-[3px] bg-transparent shadow-[inset_0_0_0_1px_var(--edge)]">
              <span
                role="img"
                aria-label={label}
                className={cn('absolute inset-y-0 flex min-w-[3px] overflow-hidden rounded-[2px]', (failed(step) || blocksWork(step.verdict)) && 'ring-1 ring-destructive')}
                style={{ left: `${bar.left}%`, width: `${bar.width}%` }}
              >
                <span
                  style={{
                    flexBasis: `${bar.active * 100}%`,
                    ...(isHatched ? hatchStyle(visual.color) : { backgroundColor: visual.color }),
                  }}
                />
                {bar.active < 1 && <span className="flex-1" style={hatchStyle(visual.color)} />}
              </span>
            </span>
          </span>
          <span className="order-1 text-right text-[13px] font-semibold whitespace-nowrap text-foreground tabular-nums sm:order-none sm:text-[13.5px]">
            {clockSpan(step.activeMs + step.waitMs)}
          </span>
          <span className={cn('hidden text-right text-[13px] whitespace-nowrap tabular-nums sm:block sm:text-[13.5px]', costDisplay === DASH ? 'text-muted-foreground' : 'text-foreground')}>
            {costDisplay}
          </span>
        </CollapsibleTrigger>
        <CollapsibleContent><StepDetails step={step} onTranscript={onTranscript} /></CollapsibleContent>
      </Collapsible>
    </li>
  );
}

function Summary({ slice }: { readonly slice: Waterfall }) {
  const { summary, steps } = slice;
  const workingMs = summary.llmActiveMs + summary.checkDurationMs;
  const waitingMs = (summary.queueWaitMs ?? 0) + (summary.holdWaitMs ?? 0) + summary.checkLeaseWaitMs;
  const repairs = steps.filter((step) => step.stepType === 'repair').length;
  // A retry is a later round of a step; the lanes that ran side by side within one round count once.
  const retries = new Set(steps.filter((step) => roundOf(step) > 1).map((step) => JSON.stringify([step.stepName, roundOf(step)]))).size;
  const tries = steps.length === 0 ? 0 : Math.max(1, ...steps.map(roundOf));
  const triesSub = repairs > 0
    ? `${repairs} ${repairs === 1 ? 'repair' : 'repairs'}`
    : retries > 0
      ? `${retries} ${retries === 1 ? 'retry' : 'retries'}`
      : steps.length > 0 ? 'First pass' : 'No steps yet';
  const totalTokens = summary.inputTokens + summary.outputTokens + summary.cacheReadTokens + summary.cacheWriteTokens;
  const items = [
    { label: 'Wall time', value: clockSpan(summary.deliveryMs), sub: `${clockSpan(workingMs)} working · ${clockSpan(waitingMs)} waiting` },
    { label: 'Cost', value: formatStepCost(summary.costUsd, summary.costSource), sub: summary.costSource === 'unknown' ? 'No cost reported' : null },
    { label: 'Tries', value: tries, sub: triesSub },
    { label: 'Tokens', value: compactTokens(totalTokens), sub: summary.cacheHitRate === null ? 'Reuse not reported' : `${percent(summary.cacheHitRate)} reused` },
  ];

  return (
    <section aria-label="Slice figures" className="grid grid-cols-2 gap-y-4 border-b border-edge pb-4 tabular-nums md:grid-cols-4">
      {items.map((item, idx) => (
        <div key={item.label} className={cn('min-w-0 px-4 first:pl-0', idx % 2 === 0 ? 'border-l-0 pl-0' : 'border-l border-edge', idx >= 2 && 'md:border-l md:border-edge md:pl-4')}>
          <div className="font-mono text-[11px] font-medium tracking-[0.06em] text-muted-foreground uppercase">{item.label}</div>
          <div className="my-1 text-xl font-semibold tracking-[-0.02em] text-foreground tabular-nums">{item.value}</div>
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">{item.sub}</div>
        </div>
      ))}
    </section>
  );
}

const MAX_SEGMENTS = 5;

function RunChoice({ runs, value, onChooseRun }: { readonly runs: Waterfall['runs']; readonly value: string; readonly onChooseRun: (runId: RunId) => void }) {
  const items = runs.map((run, at) => ({ value: run.runId, label: `Run ${runs.length - at}` }));
  const choose = (next: string) => isId('run', next) && onChooseRun(next);
  return items.length <= MAX_SEGMENTS
    ? <SegmentedControl size="slim" aria-label="Run" items={items} value={value} onValueChange={choose} />
    : <Select aria-label="Run" options={items} value={value} onValueChange={choose} />;
}

function timelineAside(slice: Waterfall): string {
  const { steps, summary } = slice;
  const repairs = steps.filter((step) => step.stepType === 'repair').length;
  const cost = summary.costUsd !== null && summary.costSource !== 'unknown' ? formatStepCost(summary.costUsd, summary.costSource) : null;
  const repairText = repairs > 0 ? `${repairs} ${repairs === 1 ? 'repair' : 'repairs'}` : steps.length > 0 ? 'first pass' : null;
  return [summary.deliveryMs !== null ? `${clockSpan(summary.deliveryMs)} total` : null, cost, repairText]
    .filter((part): part is string => part !== null)
    .join(' · ');
}

function Timeline({ slice, chosenRunId, onChooseRun, onTranscript, embedded }: {
  readonly slice: Waterfall;
  readonly chosenRunId: RunId | null;
  readonly onChooseRun: (runId: RunId) => void;
  readonly onTranscript: (step: Step) => void;
  readonly embedded: boolean;
}) {
  const { steps, truncated, runs } = slice;
  const { bars, totalMs } = steps.length === 0 ? { bars: [], totalMs: 0 } : layout(steps);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => (f === 0 ? '0' : clockSpan(totalMs * f)));
  const aside = timelineAside(slice);

  return (
    <>
      <section aria-label="Step timeline" className="flex min-w-0 flex-col tabular-nums">
        <header className="mb-2 flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <h3 className={cn('m-0 font-semibold text-foreground', embedded ? 'text-base' : 'text-[15px]')}>Slice waterfall</h3>
            {aside !== '' && <span className="text-[12.5px] text-muted-foreground tabular-nums">{aside}</span>}
          </div>
          {runs.length > 1 && <RunChoice runs={runs} value={chosenRunId ?? slice.runId ?? ''} onChooseRun={onChooseRun} />}
        </header>
        {steps.length === 0 ? (
          <p role="status" className="caption m-0 py-3 text-muted-foreground">This slice has no steps yet.</p>
        ) : (
          <div role="table" aria-label="Steps over time">
            <EditorialBarHeader gridClass={WF_GRID} subjectLabel="Step" ticks={ticks} columns={['Time', 'Cost']} />
            <ul className="m-0 flex list-none flex-col p-0">
              {steps.map((step, at) => (
                <StepRow key={step.dispatchId} step={step} bar={bars[at] ?? { left: 0, width: 0, active: 1 }} onTranscript={onTranscript} />
              ))}
            </ul>
          </div>
        )}
      </section>
      {truncated && <p className="caption m-0 text-muted-foreground">Some history for this slice was trimmed; the summary counts every step.</p>}
    </>
  );
}

function SliceMeta({ slice, parentLabel }: { readonly slice: Waterfall; readonly parentLabel?: string | undefined }) {
  const workflowSlug = slice.runs.find((run) => run.runId === slice.runId)?.workflowSlug;
  return (
    <>
      <SliceStatusBadge status={sliceStatusOf(slice)} />
      <span aria-hidden="true" className="opacity-50">·</span>
      <WorkTypeLabel type={workTypeFromSlug(workflowSlug ?? slice.sliceKind)} />
      {parentLabel !== undefined && parentLabel !== 'Release' && (
        <>
          <span aria-hidden="true" className="opacity-50">·</span>
          <span className="font-mono text-xs">{parentLabel}</span>
        </>
      )}
    </>
  );
}

function WaterfallSkeleton({ embedded }: { readonly embedded: boolean }) {
  return (
    <div aria-busy="true" className="flex flex-col gap-4">
      <span role="status" className="sr-only">Reading the slice…</span>
      {!embedded && (
        <div className="grid grid-cols-2 gap-4 border-b border-edge pb-4 md:grid-cols-4">
          {['Wall time', 'Cost', 'Tries', 'Tokens'].map((label) => (
            <div key={label} className="flex flex-col gap-1.5">
              <Skeleton className="h-3 w-16" />
              <Skeleton className="h-6 w-20" />
            </div>
          ))}
        </div>
      )}
      <div className="flex flex-col gap-3">
        <Skeleton className="h-4 w-32" />
        {[0, 1, 2, 3].map((index) => (
          <div key={index} className={cn('grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 py-1', WF_GRID)}>
            <Skeleton className="h-3.5 w-24" />
            <Skeleton className="hidden h-3.5 w-full rounded-[3px] sm:block" />
            <Skeleton className="h-3 w-10 justify-self-end" />
            <Skeleton className="hidden h-3 w-10 justify-self-end sm:block" />
          </div>
        ))}
      </div>
    </div>
  );
}

const transcriptStepOf = (step: Step): TranscriptStep => ({
  name: ownerLabel('step', step.stepName), agent: step.runner, status: step.endedAt === null ? 'running' : step.outcome ?? step.state, sessionId: step.sessionId ?? null, startedAt: step.createdAt, endedAt: step.endedAt,
});

function SliceBody({ read, runId, onChooseRun, onTranscript, embedded }: {
  readonly read: ReturnType<typeof useDrilldown<'efficiency.sliceWaterfall'>>;
  readonly runId: RunId | null;
  readonly onChooseRun: (runId: RunId) => void;
  readonly onTranscript: (step: Step) => void;
  readonly embedded: boolean;
}) {
  if (read.error !== null) {
    return (
      <OwnerSurface prefix="Couldn't read this slice" surface={read.error} onRetry={read.retry} />
    );
  }
  if (read.value === null) return <WaterfallSkeleton embedded={embedded} />;
  return (
    <>
      {!embedded && <Summary slice={read.value} />}
      <Timeline slice={read.value} chosenRunId={runId} onChooseRun={onChooseRun} onTranscript={onTranscript} embedded={embedded} />
    </>
  );
}

function SliceShell({ phone, backLabel, backHref, onBack, slice, content, transcript }: {
  readonly phone: boolean;
  readonly backLabel: string;
  readonly backHref?: string | undefined;
  readonly onBack?: (() => void) | undefined;
  readonly slice: Waterfall | null;
  readonly content: ReactNode;
  readonly transcript: ReactNode;
}) {
  const title = slice?.title ?? 'Slice';
  const badges = slice === null ? null : <SliceMeta slice={slice} parentLabel={backLabel} />;
  if (phone) {
    return (
      <DrillPage
        flush
        title={backLabel}
        backLabel={backLabel}
        backTo={backHref ?? '#/'}
        header={<DetailHeader title={title} badges={badges} />}
        overlays={transcript}
      >
        <div className="px-4 pt-1">{content}</div>
      </DrillPage>
    );
  }
  return (
    <>
      <Page gap={4}>
        <DetailHeader
          back={onBack === undefined ? undefined : { label: backLabel, onBack }}
          title={title}
          badges={badges}
          className="px-0 pt-0 pb-0 md:px-0 md:pt-0"
        />
        {content}
      </Page>
      {transcript}
    </>
  );
}

function OpenSlice({ projectId, sliceId, embedded, backLabel, backHref, phone, onBack }: SliceWaterfallProps & { readonly phone: boolean; readonly embedded: boolean }) {
  const [runId, setRunId] = useState<RunId | null>(null);
  const read = useDrilldown('efficiency.sliceWaterfall', runId === null ? { sliceId } : { sliceId, runId }, projectId);
  const slice = read.value;
  const [opened, setOpened] = useState<Step | null>(null);
  const agent = stepTranscriptOf(slice?.title ?? 'Slice', opened === null ? null : transcriptStepOf(opened));
  const content = (
    <div aria-busy={read.pending} className="flex flex-col gap-5 pb-6">
      <SliceBody read={read} runId={runId} onChooseRun={setRunId} onTranscript={setOpened} embedded={embedded} />
    </div>
  );
  const transcript = <AgentTranscriptSlideOver projectId={projectId} agent={agent} onClose={() => setOpened(null)} />;
  if (embedded) return <>{content}{transcript}</>;
  return <SliceShell phone={phone} backLabel={backLabel ?? 'Release'} backHref={backHref} onBack={onBack} slice={slice} content={content} transcript={transcript} />;
}

/**
 * One slice's frameless editorial step waterfall: embedded inside the 2-pane desktop release drill, standalone on
 * desktop, or as a pushed mobile `DrillPage` with expandable step/check details, run switcher, and transcript viewer.
 */
export function SliceWaterfallSheet({ sliceId, phone = false, embedded = false, ...body }: SliceWaterfallProps) {
  return <OpenSlice key={sliceId} sliceId={sliceId} phone={phone} embedded={embedded} {...body} />;
}
