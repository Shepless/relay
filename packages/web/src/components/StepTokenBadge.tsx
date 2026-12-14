import { Popover, PopoverContent, PopoverTrigger, useHoverPopover } from '../ui/popover';
import { cn } from '../ui/cn';
import { compactTokens, dollars } from './efficiency/format';
import { cacheHitPercent, exactTokens } from './format-tokens';

interface StepTokens {
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly cacheReadTokens?: number | undefined;
  readonly cacheWriteTokens?: number | undefined;
  readonly thoughtTokens?: number | undefined;
  readonly costUsd?: number | undefined;
  readonly partialTelemetry?: boolean | undefined;
}

/** A step's spend as one pill (`48.2k in · 88% cached · 3.1k out`) whose hover or tap shows every exact figure; nothing when the step reported no usage. */
export function StepTokenBadge({ step, className }: { readonly step: StepTokens; readonly className?: string }) {
  const hover = useHoverPopover();
  const { inputTokens, outputTokens } = step;
  if (inputTokens === undefined && outputTokens === undefined) return null;
  const input = inputTokens ?? 0;
  const output = outputTokens ?? 0;
  const cacheRead = step.cacheReadTokens ?? 0;
  const partial = step.partialTelemetry === true;
  const hit = cacheHitPercent(input, cacheRead, partial);
  const approx = partial ? '≈ ' : '';
  return (
    <Popover {...hover.root}>
      <PopoverTrigger
        {...hover.trigger}
        data-step-tokens
        aria-label={`${approx}${exactTokens(input)} input tokens${hit === null ? '' : `, ${hit.approx ? 'about ' : ''}${hit.percent} percent cached`}, ${exactTokens(output)} output. Show breakdown`}
        className={cn('inline-flex min-h-6 max-w-full flex-wrap items-center gap-x-1.5 rounded-full px-2.5 py-0.5 text-xs text-muted-foreground tabular-nums ring-1 ring-border hover:text-foreground max-md:min-h-11', className)}
      >
        <b className="font-medium text-foreground">{approx}{compactTokens(input)}</b> in
        {hit !== null && <>{' · '}{hit.approx ? '≈ ' : ''}{hit.percent}% cached</>}
        {' · '}<b className="font-medium text-foreground">{approx}{compactTokens(output)}</b> out
      </PopoverTrigger>
      <PopoverContent {...hover.content} align="start" className="flex min-w-48 flex-col gap-1">
        <TokenBreakdown step={step} partial={partial} />
      </PopoverContent>
    </Popover>
  );
}

/** The popover body: every figure the step reported, exactly, and its cost when known. */
function TokenBreakdown({ step, partial }: { readonly step: StepTokens; readonly partial: boolean }) {
  const rows: readonly (readonly [string, number | undefined])[] = [
    ['Input', step.inputTokens], ['Output', step.outputTokens], ['Cache read', step.cacheReadTokens], ['Cache write', step.cacheWriteTokens], ['Thinking', step.thoughtTokens],
  ];
  return (
    <>
      {partial && <p className="text-warning">Some turns reported no usage, so these are lower bounds.</p>}
      <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-0.5 tabular-nums">
        {rows.filter(([, count]) => count !== undefined).map(([label, count]) => (
          <div key={label} className="contents"><dt className="text-muted-foreground">{label}</dt><dd className="text-right">{exactTokens(count ?? 0)}</dd></div>
        ))}
        {step.costUsd !== undefined && <div className="contents"><dt className="text-muted-foreground">Cost</dt><dd className="text-right">{dollars(step.costUsd)}</dd></div>}
      </dl>
    </>
  );
}
