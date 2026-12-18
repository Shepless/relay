import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import { Icon } from './relay/Icon';

const NODE_STYLE = {
  done: 'bg-success text-background',
  active: 'border-2 border-foreground/20 border-t-foreground motion-safe:animate-spin',
  failed: 'border border-destructive/85 bg-destructive/15 text-destructive',
  needs_user: 'border border-warning/85 bg-warning/15 text-warning',
  pending: 'border border-muted-foreground/40',
};

interface Step {
  readonly label: string;
  readonly state: keyof typeof NODE_STYLE;
  readonly duration?: string;
  readonly tooltip?: string;
  readonly onClick?: () => void;
}

export function StepNode({ state, label }: Pick<Step, 'state'> & { readonly label?: string }) {
  return (
    <span role={label ? 'img' : undefined} aria-label={label} data-tone={state}
      className={cn('grid size-4 shrink-0 place-items-center rounded-full', NODE_STYLE[state])}>
      {state === 'done' && <Icon name="check" className="size-[13px]" />}
      {state === 'failed' && <Icon name="x" size={12} />}
      {state === 'needs_user' && <span className="size-[5px] rounded-full bg-warning" />}
    </span>
  );
}

function StepContent({ label, state, duration, tooltip, onClick }: Step) {
  const status = state === 'needs_user' ? 'needs your input' : state;
  const content = <>
    <StepNode state={state} />
    <span className={cn('min-w-0 text-[10.5px] [overflow-wrap:anywhere]',
      state === 'active' ? 'text-foreground font-semibold' : 'text-muted-foreground')}>
      {label}{!tooltip && !onClick && <span className="sr-only">, {status}</span>}
    </span>
    {duration && <span className="font-normal text-muted-foreground">{duration}</span>}
  </>;
  if (!tooltip && !onClick) return content;
  const layout = 'flex w-full min-w-0 flex-col [align-items:inherit] justify-start gap-[5px] rounded-sm focus-visible:outline-2 focus-visible:outline-primary';
  const trigger = onClick
    ? <Button type="button" variant="ghost" onClick={onClick} aria-label={tooltip ?? `${label}, ${status}`}
        className={cn(layout, 'h-auto min-h-11 p-0 text-[10.5px] leading-[14px] whitespace-normal pointer-coarse:h-auto')}>{content}</Button>
    : <span role="img" tabIndex={0} aria-label={tooltip} className={layout}>{content}</span>;
  if (!tooltip) return trigger;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{trigger}</TooltipTrigger>
      <TooltipContent className="tabular-nums">{tooltip}</TooltipContent>
    </Tooltip>
  );
}

export function S1StepTrack({ steps }: { readonly steps: readonly Step[] }) {
  if (!steps.length) return null;
  return (
    <ol aria-label="Steps" className="flex min-w-0 overflow-x-auto py-1 tabular-nums">
      {steps.map(({ state, ...step }, index) => (
        <li key={index} aria-current={state === 'active' || state === 'needs_user' ? 'step' : undefined}
          className="contents">
          <div className={cn('flex max-w-24 shrink-0 flex-col gap-[5px] text-[10.5px] leading-[14px]',
            index === 0 ? 'items-start text-left' : index === steps.length - 1 ? 'items-end text-right' : 'items-center text-center')}>
            <StepContent state={state} {...step} />
          </div>
          {index < steps.length - 1 && (
            <span aria-hidden="true" className={cn('mx-1 mt-[7px] h-[1.5px] min-w-2 flex-1 rounded-full',
              state === 'done' && steps[index + 1]?.state !== 'pending' ? 'bg-success/60' : 'bg-muted-foreground/40')} />
          )}
        </li>
      ))}
    </ol>
  );
}
