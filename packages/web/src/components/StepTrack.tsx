import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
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

type StepState = keyof typeof NODE_STYLE;

interface Step {
  readonly label: string;
  readonly state: StepState;
  readonly duration?: string;
  readonly tooltip?: string;
  readonly inlineStatus?: boolean;
  readonly onClick?: () => void;
}

/** Pure mount/change guard for node entrance motion: only non-done → done after mount pops in. */
export function nodeTransition(prev: StepState | undefined, next: StepState): 'none' | 'check-in' {
  if (prev === undefined || prev === next) return 'none';
  return next === 'done' ? 'check-in' : 'none';
}

export function StepNode({ state, label, entering = false }: Pick<Step, 'state'> & { readonly label?: string; readonly entering?: boolean }) {
  return (
    <span role={label ? 'img' : undefined} aria-label={label} data-tone={state}
      className={cn('grid size-4 shrink-0 place-items-center rounded-full', NODE_STYLE[state], state === 'done' && entering && 'track-check-in')}>
      {state === 'done' && <Icon name="check" className="size-[13px]" />}
      {state === 'active' && <Icon name="circle-play" size={16} className="hidden motion-reduce:block" />}
      {state === 'looped' && <Icon name="rotate-ccw" size={12} />}
      {state === 'failed' && <Icon name="x" size={12} />}
      {state === 'needs_user' && <span className="size-[5px] rounded-full bg-warning" />}
    </span>
  );
}

function StepContent({ label, state, duration, tooltip, inlineStatus, onClick, alignClass, entering }: Step & { readonly alignClass: string; readonly entering: boolean }) {
  const status = state === 'needs_user' ? 'needs your input' : state;
  const content = <>
    <StepNode state={state} entering={entering} />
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

interface ReturnArrowProps extends LoopBack {
  readonly trackRef: RefObject<HTMLOListElement | null>;
  readonly open: boolean;
  readonly draw: boolean;
  readonly active: boolean;
  readonly seq: number;
}

function ReturnArrow({ from, to, trackRef, open, draw, active, seq }: ReturnArrowProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const maskRef = useRef<SVGMaskElement>(null);
  const maskPathRef = useRef<SVGPathElement>(null);
  const linePathRef = useRef<SVGPathElement>(null);
  const headRef = useRef<SVGPolygonElement>(null);
  const maskId = useId();
  useLayoutEffect(() => {
    const svg = svgRef.current;
    const track = trackRef.current;
    if (!svg || !track) return;
    const nodes = track.querySelectorAll<HTMLElement>('li [data-tone]');
    const origin = nodes[from];
    const target = nodes[to];
    if (!origin || !target) return;
    const measure = () => {
      const svgRect = svg.getBoundingClientRect();
      const center = (node: HTMLElement) => {
        const rect = node.getBoundingClientRect();
        return rect.left + rect.width / 2 - svgRect.left;
      };
      const x = center(origin);
      const y = center(target);
      const radius = Math.min(6, Math.max(0, (x - y) / 2));
      const d = `M${x} 1 V8 Q${x} 14 ${x - radius} 14 H${y + radius} Q${y} 14 ${y} 8 V5`;
      linePathRef.current?.setAttribute('d', d);
      maskPathRef.current?.setAttribute('d', d);
      headRef.current?.setAttribute('points', `${y},0 ${y - 4},6 ${y + 4},6`);
      maskRef.current?.setAttribute('width', String(Math.max(1, Math.ceil(svgRect.width) + 8)));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(track);
    track.querySelectorAll('li > div').forEach(column => observer.observe(column));
    return () => observer.disconnect();
  }, [from, to, seq, trackRef]);
  return (
    <svg ref={svgRef} aria-hidden="true" className="block h-4 w-full overflow-visible">
      <defs>
        <mask ref={maskRef} id={maskId} maskUnits="userSpaceOnUse" x="-4" y="-2" width="100%" height="20">
          <path
            key={`m-${seq}`}
            ref={maskPathRef}
            pathLength={100}
            fill="none"
            stroke="white"
            strokeWidth="4"
            data-open={open ? 'true' : 'false'}
            data-draw={draw ? 'true' : 'false'}
            className="track-loop-mask"
          />
        </mask>
      </defs>
      <g key={`g-${seq}`} data-open={open ? 'true' : 'false'} className="track-loop-arrow">
        <path
          ref={linePathRef}
          fill="none"
          stroke="var(--warning)"
          strokeWidth="1.5"
          strokeDasharray="3 3"
          strokeLinecap="round"
          mask={`url(#${maskId})`}
          data-active={active || undefined}
          className="track-loop-flow"
        />
        <polygon
          ref={headRef}
          fill="var(--warning)"
          data-open={open ? 'true' : 'false'}
          data-draw={draw ? 'true' : 'false'}
          className="track-loop-head"
        />
      </g>
    </svg>
  );
}

/** Whether the line between a step and the next is drawn as passed. */
const passed = (steps: readonly Step[], index: number) => steps[index]?.state === 'done' && steps[index + 1]?.state !== 'pending';
const isStepActive = ({ state }: Pick<Step, 'state'>) => state === 'active';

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
 * Clears entrance flags once the longest track timeline has finished: the loop arrowhead
 * (`--track-loop-head-delay` 240ms + `--track-loop-head` 220ms = 460ms in tokens.css) plus a frame.
 */
const TRACK_SETTLE_MS = 480;

const loopKeyOf = (loopBack: LoopBack | undefined): string | null =>
  (loopBack ? `${loopBack.from}:${loopBack.to}` : null);

const sameList = <T,>(a: readonly T[], b: readonly T[]) =>
  a.length === b.length && a.every((item, index) => item === b[index]);

const passedFlagsOf = (steps: readonly Step[]) =>
  Array.from({ length: Math.max(0, steps.length - 1) }, (_, index) => passed(steps, index));

interface TrackMotion {
  readonly states: readonly StepState[];
  readonly passed: readonly boolean[];
  readonly loopKey: string | null;
  readonly checkIn: readonly boolean[];
  readonly sweepOn: readonly boolean[];
  readonly loopDraw: boolean;
  readonly renderedLoop: LoopBack | undefined;
  readonly loopSeq: number;
  readonly tick: number;
}

function initialTrackMotion(steps: readonly Step[], loopBack: LoopBack | undefined): TrackMotion {
  const states = steps.map(step => step.state);
  const gapPassed = passedFlagsOf(steps);
  return {
    states,
    passed: gapPassed,
    loopKey: loopKeyOf(loopBack),
    checkIn: states.map(() => false),
    sweepOn: gapPassed.map(() => false),
    loopDraw: false,
    renderedLoop: loopBack,
    loopSeq: 0,
    tick: 0,
  };
}

function advanceTrackMotion(prev: TrackMotion, steps: readonly Step[], loopBack: LoopBack | undefined): TrackMotion {
  const states = steps.map(step => step.state);
  const gapPassed = passedFlagsOf(steps);
  const loopKey = loopKeyOf(loopBack);
  if (sameList(prev.states, states) && sameList(prev.passed, gapPassed) && prev.loopKey === loopKey) return prev;
  // Step count changed (e.g. inserted repair step): re-seed without cross-index sweeps or pops.
  const sameCount = prev.states.length === states.length;
  const checkIn = states.map((state, index) =>
    sameCount && (nodeTransition(prev.states[index], state) === 'check-in' || (Boolean(prev.checkIn[index]) && state === 'done')));
  const sweepOn = gapPassed.map((isPassed, index) =>
    sameCount && (prev.passed[index] !== isPassed || Boolean(prev.sweepOn[index])));
  const loopChanged = prev.loopKey !== loopKey;
  return {
    states,
    passed: gapPassed,
    loopKey,
    checkIn,
    sweepOn,
    loopDraw: loopBack !== undefined && (loopChanged || prev.loopDraw),
    renderedLoop: loopBack ?? prev.renderedLoop,
    loopSeq: loopBack !== undefined && loopChanged ? prev.loopSeq + 1 : prev.loopSeq,
    tick: prev.tick + 1,
  };
}

function settleTrackMotion(prev: TrackMotion, loopOpen: boolean): TrackMotion {
  return {
    ...prev,
    checkIn: prev.checkIn.map(() => false),
    sweepOn: prev.sweepOn.map(() => false),
    loopDraw: false,
    renderedLoop: loopOpen ? prev.renderedLoop : undefined,
  };
}

function HalfConnector({ joined, animate, side, halfSide }: {
  readonly joined: boolean;
  readonly animate: boolean;
  readonly side: string;
  readonly halfSide: 'left' | 'right';
}) {
  return (
    <span aria-hidden="true" className={cn('absolute top-[7px] h-[1.5px] overflow-hidden rounded-full bg-muted-foreground/40', side)}>
      <span
        data-connector={halfSide}
        data-filled={joined ? 'true' : 'false'}
        style={joined && animate ? { transitionDelay: halfSide === 'left' ? 'var(--track-sweep-half)' : '0ms' } : undefined}
        className={cn(
          'track-connector-fill absolute inset-0 origin-left rounded-full bg-success/60',
          joined ? 'scale-x-100' : 'scale-x-0',
          !animate && 'transition-none',
        )}
      />
    </span>
  );
}

/**
 * Edge-to-edge track filling 100% of its parent width so the first and last nodes anchor flush to
 * the track edges and all nodes sit at equal centre-to-centre intervals. Each cell draws its own
 * half of the line to either neighbour, so every node is joined to the next.
 */
export function S1StepTrack({ steps, loopBack }: { readonly steps: readonly Step[]; readonly loopBack?: LoopBack | undefined }) {
  const trackRef = useRef<HTMLOListElement>(null);
  const [motion, setMotion] = useState<TrackMotion>(() => initialTrackMotion(steps, loopBack));
  const nextMotion = advanceTrackMotion(motion, steps, loopBack);
  if (nextMotion !== motion) setMotion(nextMotion);

  const loopOpen = loopBack !== undefined;
  const targetStep = loopOpen ? steps[loopBack.to] : undefined;
  const loopActive = targetStep !== undefined && isStepActive(targetStep);
  const hasPendingMotion = motion.checkIn.some(Boolean)
    || motion.sweepOn.some(Boolean)
    || motion.loopDraw
    || (!loopOpen && motion.renderedLoop !== undefined);

  useEffect(() => {
    if (!hasPendingMotion) return undefined;
    const tick = motion.tick;
    const timer = window.setTimeout(() => {
      setMotion((prev) => (prev.tick === tick ? settleTrackMotion(prev, loopOpen) : prev));
    }, TRACK_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [motion.tick, hasPendingMotion, loopOpen]);

  if (!steps.length) return null;
  return (
    // One scroll container holds both the track and the loop row, so the return arrow shares the
    // nodes' scroll offset; `w-fit min-w-full` widens both to the track's min-content when it overflows.
    <div className="w-full min-w-0 scrollbar-none overflow-x-auto overflow-y-hidden">
      <div className="w-fit min-w-full">
        <ol aria-label="Steps" ref={trackRef} className="relative flex w-full min-w-0 py-1 tabular-nums">
          {steps.map(({ state, ...step }, index) => {
            const cell = stepCellPosition(index, steps.length);
            return (
              <li key={index} aria-current={state === 'active' || state === 'needs_user' ? 'step' : undefined}
                className="contents">
                <div className={cell.cellClass}>
                  {cell.leftConnector && <HalfConnector halfSide="left" joined={passed(steps, index - 1)} animate={motion.sweepOn[index - 1] ?? false} side={cell.leftConnector} />}
                  {cell.rightConnector && <HalfConnector halfSide="right" joined={passed(steps, index)} animate={motion.sweepOn[index] ?? false} side={cell.rightConnector} />}
                  <StepContent state={state} entering={motion.checkIn[index] ?? false} alignClass={cell.triggerAlignClass} {...step} />
                </div>
              </li>
            );
          })}
        </ol>
        <div className="track-loop-row" data-open={loopOpen ? 'true' : 'false'}>
          <div className="min-h-0 overflow-hidden">
            {motion.renderedLoop && (
              <ReturnArrow
                {...motion.renderedLoop}
                trackRef={trackRef}
                open={loopOpen}
                draw={motion.loopDraw}
                active={loopActive}
                seq={motion.loopSeq}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
