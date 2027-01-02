import { Popover, PopoverContent, PopoverTrigger, useHoverPopover } from '../ui/popover';
import { cn } from '../ui/cn';
import { pillControl } from '../ui/pill';
import { Badge } from './relay/Badge';
import { dollars } from './efficiency/format';
import { cacheHitPercent, compactTokens, exactTokens, promptTokens } from './format-tokens';

interface StepTokens {
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly cacheReadTokens?: number | undefined;
  readonly cacheWriteTokens?: number | undefined;
  readonly thoughtTokens?: number | undefined;
  readonly costUsd?: number | undefined;
  readonly partialTelemetry?: boolean | undefined;
}

/**
 * A step's spend as one pill (`48.2k in · 88% cached · 3.1k out`) whose hover or tap shows every exact figure.
 * Nothing when the step reported no usage: `pipeline.runs` reports `0` (not absent) for every count on non-model and
 * unstarted steps, so "no usage" means every count is zero.
 */
export function StepTokenBadge({ step, className }: { readonly step: StepTokens; readonly className?: string }) {
  const hover = useHoverPopover();
  const input = step.inputTokens ?? 0;
  const output = step.outputTokens ?? 0;
  const cacheRead = step.cacheReadTokens ?? 0;
  const cacheWrite = step.cacheWriteTokens ?? 0;
  if (!reportedUsage(step)) return null;
  const partial = step.partialTelemetry === true;
  const hit = cacheHitPercent(input, cacheRead, cacheWrite, partial);
  const approx = partial ? '≈ ' : '';
  return (
    <span className={cn('inline-flex max-w-full flex-wrap items-center gap-1.5', className)}>
      <Popover {...hover.root}>
        <PopoverTrigger
          {...hover.trigger}
          data-step-tokens
          aria-label={`${approx}${exactTokens(input)} input tokens${hit === null ? '' : `, ${hit.approx ? 'about ' : ''}${hit.percent} percent cached`}, ${exactTokens(output)} output. Show breakdown`}
          className={cn('inline-flex min-h-6 max-w-full flex-wrap items-center gap-x-1.5 px-2.5 py-0.5 text-xs tabular-nums hover:text-foreground touch-target', pillControl, 'text-muted-foreground')}
        >
          <b className="font-medium text-foreground">{approx}{compactTokens(promptTokens({ inputTokens: input, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite }))}</b> in
          {hit !== null && <>{' · '}{hit.approx ? '≈ ' : ''}{hit.percent}% cached</>}
          {' · '}<b className="font-medium text-foreground">{approx}{compactTokens(output)}</b> out
        </PopoverTrigger>
        <PopoverContent {...hover.content} align="start" className="flex min-w-48 flex-col gap-1">
          <TokenBreakdown step={step} partial={partial} />
        </PopoverContent>
      </Popover>
      {partial && <Badge variant="outline" data-approx className="text-warning" title="Some turns reported totals only">approx.</Badge>}
    </span>
  );
}

const reportedUsage = (step: StepTokens): boolean =>
  [step.inputTokens, step.outputTokens, step.cacheReadTokens, step.cacheWriteTokens, step.thoughtTokens].some((count) => (count ?? 0) > 0);

/** The popover body: every non-zero figure the step reported, exactly, and its cost when known (a `0` cost is unknown, not free). */
function TokenBreakdown({ step, partial }: { readonly step: StepTokens; readonly partial: boolean }) {
  const rows: readonly (readonly [string, number])[] = [
    ['Input', step.inputTokens ?? 0], ['Output', step.outputTokens ?? 0], ['Cache read', step.cacheReadTokens ?? 0], ['Cache write', step.cacheWriteTokens ?? 0], ['Thinking', step.thoughtTokens ?? 0],
  ];
  const cost = step.costUsd ?? 0;
  return (
    <>
      {partial && <p className="text-warning">Some turns reported no usage, so these are lower bounds.</p>}
      <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-0.5 tabular-nums">
        {rows.filter(([, count]) => count > 0).map(([label, count]) => (
          <div key={label} className="contents"><dt className="text-muted-foreground">{label}</dt><dd className="text-right">{exactTokens(count)}</dd></div>
        ))}
        {cost > 0 && <div className="contents"><dt className="text-muted-foreground">Cost</dt><dd className="text-right">{dollars(cost)}</dd></div>}
      </dl>
    </>
  );
}
