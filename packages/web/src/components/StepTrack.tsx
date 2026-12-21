import { useLayoutEffect, useRef } from 'react';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import { Icon } from './relay/Icon';

const WARNING_NODE = 'border border-warning/85 bg-warning/15 text-warning';
const NODE_STYLE = {
  done: 'bg-success text-background',
  active: 'motion-safe:border-2 motion-safe:border-foreground/20 motion-safe:border-t-foreground motion-safe:animate-spin motion-reduce:text-foreground',
  failed: 'border border-destructive/85 bg-destructive/15 text-destructive',
  needs_user: WARNING_NODE,
  looped: WARNING_NODE,
  pending: 'border border-muted-foreground/40',
};

interface Step {
  readonly label: string;
  readonly state: keyof typeof NODE_STYLE;
  readonly duration?: string;
  readonly tooltip?: string;
  readonly inlineStatus?: boolean;
  readonly onClick?: () => void;
}

export function StepNode({ state, label }: Pick<Step, 'state'> & { readonly label?: string }) {
  return (
    <span role={label ? 'img' : undefined} aria-label={label} data-tone={state}
      className={cn('grid size-4 shrink-0 place-items-center rounded-full', NODE_STYLE[state])}>
      {state === 'done' && <Icon name="check" className="size-[13px]" />}
      {state === 'active' && <Icon name="circle-play" size={16} className="hidden motion-reduce:block" />}
      {state === 'looped' && <Icon name="rotate-ccw" size={12} />}
      {state === 'failed' && <Icon name="x" size={12} />}
      {state === 'needs_user' && <span className="size-[5px] rounded-full bg-warning" />}
    </span>
  );
}

function StepContent({ label, state, duration, tooltip, inlineStatus, onClick, alignClass }: Step & { readonly alignClass: string }) {
  const status = state === 'needs_user' ? 'needs your input' : state;
  const content = <>
    <StepNode state={state} />
    <span className={cn('min-w-0 text-[10.5px] [overflow-wrap:anywhere]',
      state === 'active' ? 'text-foreground font-semibold' : 'text-muted-foreground')}>
      {label}{(!tooltip || inlineStatus) && !onClick && <span className="sr-only">, {status}</span>}
    </span>
    {duration && <span className="font-normal text-muted-foreground">{duration}</span>}
  </>;
  if (!tooltip && !onClick) return content;
  const layout = cn('flex w-full min-w-0 flex-col justify-start gap-[5px] rounded-sm focus-visible:outline-2 focus-visible:outline-primary', alignClass);
  const trigger = onClick
    ? <Button type="button" variant="ghost" onClick={onClick} aria-label={tooltip ?? `${label}, ${status}`}
        className={cn(layout, 'h-auto touch-target p-0 text-[10.5px] leading-[14px] whitespace-normal pointer-coarse:h-auto')}>{content}</Button>
    : <span role="img" tabIndex={0} aria-label={tooltip} className={layout}>{content}</span>;
  if (!tooltip) return trigger;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{trigger}</TooltipTrigger>
      <TooltipContent className="tabular-nums">{tooltip}</TooltipContent>
    </Tooltip>
  );
}

interface LoopBack { readonly from: number; readonly to: number }

function ReturnArrow({ from, to }: LoopBack) {
  const ref = useRef<SVGSVGElement>(null);
  useLayoutEffect(() => {
    const svg = ref.current;
    const track = svg?.closest('ol');
    if (!svg || !track) return;
    const nodes = track.querySelectorAll<HTMLElement>('li [data-tone]');
    const origin = nodes[from];
    const target = nodes[to];
    if (!origin || !target) return;
    const measure = () => {
      const left = svg.getBoundingClientRect().left;
      const center = (node: HTMLElement) => {
        const rect = node.getBoundingClientRect();
        return rect.left + rect.width / 2 - left;
      };
      const x = center(origin);
      const y = center(target);
      const radius = Math.min(6, (x - y) / 2);
      svg.children[0]?.setAttribute('d', `M${x} 1 V8 Q${x} 14 ${x - radius} 14 H${y + radius} Q${y} 14 ${y} 8 V5`);
      svg.children[1]?.setAttribute('points', `${y},0 ${y - 4},6 ${y + 4},6`);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(track);
    track.querySelectorAll('li > div').forEach(column => observer.observe(column));
    return () => observer.disconnect();
  }, [from, to]);
  return (
    <svg ref={ref} aria-hidden="true" className="pointer-events-none absolute bottom-0 left-0 h-4 w-full overflow-visible">
      <path fill="none" stroke="var(--warning)" strokeWidth="1.5" strokeDasharray="3 3" strokeLinecap="round" />
      <polygon fill="var(--warning)" />
    </svg>
  );
}

/** Whether the line between a step and the next is drawn as passed. */
const passed = (steps: readonly Step[], index: number) => steps[index]?.state === 'done' && steps[index + 1]?.state !== 'pending';

type StepAlign = 'start' | 'center' | 'end';

const ALIGN_CLASS: Record<StepAlign, string> = {
  start: 'items-start text-left',
  center: 'items-center text-center',
  end: 'items-end text-right',
};

const CELL_BASE = 'relative flex flex-col gap-[5px] text-[10.5px] leading-[14px]';

/**
 * Edge-to-edge cell layout: outer cells anchor the 16px nodes flush at 0 and W (`grow basis-2`),
 * interior cells centre their nodes (`grow-2 basis-0`), so every circle centre divides `W - 16px`
 * into `total - 1` equal intervals with a 4px connector gap. Grow and basis are separate utilities
 * because tailwind-merge drops a `basis-*` that precedes a `flex-<n>` shorthand; `cellClass` is the
 * final merged string the cell renders, so the geometry test checks exactly what ships.
 */
export function stepCellPosition(index: number, total: number) {
  const isFirst = index === 0;
  const isLast = total > 1 && index === total - 1;
  const align: StepAlign = isFirst ? 'start' : isLast ? 'end' : 'center';
  const triggerAlignClass = ALIGN_CLASS[align];
  const cellClass = cn(CELL_BASE, align === 'center' ? 'grow-2 basis-0 min-w-12' : 'grow basis-2 min-w-10', triggerAlignClass);
  const leftConnector = index > 0
    ? (isLast ? 'left-0 right-5' : 'left-0 right-[calc(50%+12px)]')
    : undefined;
  const rightConnector = index < total - 1
    ? (isFirst ? 'left-5 right-0' : 'left-[calc(50%+12px)] right-0')
    : undefined;
  return { align, cellClass, triggerAlignClass, leftConnector, rightConnector };
}

/**
 * Edge-to-edge track filling 100% of its parent width so the first and last nodes anchor flush to
 * the track edges and all nodes sit at equal centre-to-centre intervals. Each cell draws its own
 * half of the line to either neighbour, so every node is joined to the next.
 */
export function S1StepTrack({ steps, loopBack }: { readonly steps: readonly Step[]; readonly loopBack?: LoopBack | undefined }) {
  if (!steps.length) return null;
  const half = (joined: boolean, side: string) => (
    <span aria-hidden="true" className={cn('absolute top-[7px] h-[1.5px] rounded-full', side, joined ? 'bg-success/60' : 'bg-muted-foreground/40')} />
  );
  return (
    <ol aria-label="Steps" className={cn('relative flex w-full min-w-0 scrollbar-none overflow-x-auto overflow-y-hidden py-1 tabular-nums', loopBack && 'pb-5')}>
      {steps.map(({ state, ...step }, index) => {
        const cell = stepCellPosition(index, steps.length);
        return (
          <li key={index} aria-current={state === 'active' || state === 'needs_user' ? 'step' : undefined}
            className="contents">
            <div className={cell.cellClass}>
              {cell.leftConnector && half(passed(steps, index - 1), cell.leftConnector)}
              {cell.rightConnector && half(passed(steps, index), cell.rightConnector)}
              <StepContent state={state} alignClass={cell.triggerAlignClass} {...step} />
            </div>
            {index === loopBack?.from && <ReturnArrow {...loopBack} />}
          </li>
        );
      })}
    </ol>
  );
}
