import { useId } from 'react';
import { cn } from './cn';

/** One tapered arc of the mark, drawn at 0° (the amber one); the other two are this arc turned a third of a turn. */
const ARC = 'M 67.3 11.2 A 40.5 40.5 0 0 1 88.2 55.4 A 2.6 2.6 0 0 1 83.1 54.6 A 31.5 31.5 0 0 0 62.0 23.1 A 6.5 6.5 0 0 1 67.3 11.2 Z';

/** The three arms of the mark: each arc's turn about the centre, the dot it trails into, and its brand colour (artwork, so literal hex rather than a design token). */
const ARMS = [
  { colour: '#9b7bff', turn: 240, cx: 50, cy: 14 },
  { colour: '#f59e1b', turn: 0, cx: 81.2, cy: 68 },
  { colour: '#2cb5f6', turn: 120, cx: 18.8, cy: 68 },
] as const;

/** The mark's shapes in their brand colours, or all in one `fill` (white, for a mask). */
function Mark({ fill }: { readonly fill?: string }) {
  return ARMS.map((arm) => (
    <g key={arm.colour} fill={fill ?? arm.colour}>
      <path d={ARC} transform={arm.turn === 0 ? undefined : `rotate(${arm.turn} 50 50)`} />
      <circle cx={arm.cx} cy={arm.cy} r="4.8" />
    </g>
  ));
}

interface LogoProps {
  readonly className?: string;
  /** Names the image for screen readers; without one it is decoration beside text that already says "Relay". */
  readonly label?: string;
}

const a11y = (label: string | undefined) => (label === undefined ? { 'aria-hidden': true } : { role: 'img', 'aria-label': label });

/** Relay's brand mark, still. */
export function RelayLogo({ className, label }: LogoProps) {
  return (
    <svg viewBox="0 0 100 100" className={cn('size-5 shrink-0', className)} {...a11y(label)}>
      <Mark />
    </svg>
  );
}

/** The menu's three lines, top to bottom, in the same brand colours as the arms they replace. */
const LINES = [
  { colour: '#f59e1b', y: 28 },
  { colour: '#9b7bff', y: 50 },
  { colour: '#2cb5f6', y: 72 },
] as const;

/** One 360 ms ease for every moving part; `motion-reduce` drops it so the swap is instant. */
const MORPH = 'transition-[opacity,scale,rotate] duration-[360ms] ease-in-out motion-reduce:transition-none';

interface LogoMenuProps {
  readonly className?: string;
  /** Whether the menu this mark opens is open: the arms give way to three lines. */
  readonly open: boolean;
}

/**
 * The mark as a menu button's icon: at rest the three arms, and while the menu is open they turn and shrink away as
 * three lines draw in. Decoration only: the button around it names the action.
 */
export function RelayLogoMenu({ className, open }: LogoMenuProps) {
  return (
    <svg viewBox="0 0 100 100" data-open={open} className={cn('size-6 shrink-0', className)} aria-hidden="true">
      <g data-part="arms" className={cn(MORPH, 'origin-center [transform-box:view-box]', open && 'rotate-90 scale-50 opacity-0')}>
        <Mark />
      </g>
      {LINES.map((line) => (
        <line key={line.colour} data-part="line" x1="20" x2="80" y1={line.y} y2={line.y} stroke={line.colour} strokeWidth="8" strokeLinecap="round" className={cn(MORPH, 'origin-center [transform-box:fill-box]', open ? 'opacity-100' : 'scale-x-50 opacity-0')} />
      ))}
    </svg>
  );
}

/** A white radial fade from centre to edge, its opacity at the centre, halfway and the rim. */
function Fade({ id, stops }: { readonly id: string; readonly stops: readonly [number, number, number] }) {
  return (
    <radialGradient id={id}>
      {stops.map((opacity, index) => (
        <stop key={index} offset={index / 2} stopColor="white" stopOpacity={opacity} />
      ))}
    </radialGradient>
  );
}

/** The two comets, each a circle on the top dot that its class turns about the centre (tokens.css keyframes). */
function Comets({ fast, slow }: { readonly fast: { readonly r: number; readonly fill: string }; readonly slow: { readonly r: number; readonly fill: string } }) {
  return (
    <>
      <circle className="comet-fast" cx="50" cy="14" r={fast.r} fill={`url(#${fast.fill})`} />
      <circle className="comet-slow" cx="50" cy="14" r={slow.r} fill={`url(#${slow.fill})`} />
    </>
  );
}

interface LoaderProps extends LogoProps {
  /** `calm` slows both comets for long waits; reduced motion slows them further either way. */
  readonly pace?: 'default' | 'calm';
}

/**
 * The brand mark as a working indicator: the dim mark, lit to full colour where two comets pass over it, with a
 * white-hot core riding each comet. `useId` keeps every instance's masks and gradients its own, so two loaders on one
 * screen never draw through each other's defs.
 */
export function RelayLoader({ className, label, pace = 'default' }: LoaderProps) {
  const id = useId();
  const ids = { cometMask: `${id}comet-mask`, shapeMask: `${id}shape-mask`, fast: `${id}fast`, slow: `${id}slow`, core: `${id}core` };
  return (
    <svg viewBox="0 0 100 100" className={cn('relay-loader size-5 shrink-0', pace === 'calm' && 'calm', className)} {...a11y(label)}>
      <defs>
        <Fade id={ids.fast} stops={[1, 0.7, 0]} />
        <Fade id={ids.slow} stops={[0.9, 0.45, 0]} />
        <Fade id={ids.core} stops={[0.95, 0.3, 0]} />
        <mask id={ids.cometMask} maskUnits="userSpaceOnUse" x="0" y="0" width="100" height="100">
          <Comets fast={{ r: 24, fill: ids.fast }} slow={{ r: 21, fill: ids.slow }} />
        </mask>
        <mask id={ids.shapeMask} maskUnits="userSpaceOnUse" x="0" y="0" width="100" height="100">
          <Mark fill="white" />
        </mask>
      </defs>
      <g opacity="0.26">
        <Mark />
      </g>
      <g mask={`url(#${ids.cometMask})`}>
        <Mark />
      </g>
      <g mask={`url(#${ids.shapeMask})`} opacity="0.55">
        <Comets fast={{ r: 10.5, fill: ids.core }} slow={{ r: 8.5, fill: ids.core }} />
      </g>
    </svg>
  );
}
