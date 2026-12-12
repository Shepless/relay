import { useId, type ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { RelayLogo } from '../../ui/relay-logo';
import { AGY_GLOWS, AGY_PATH, brandLabel, DOCKER_BLOCKS, DOCKER_WHALE, GITHUB_PATH, isStackBrand, STACK_BRANDS, type BrandName } from './brands';

const RAYS = Array.from({ length: 12 }, (_, index) => (index * 360) / 12);
const HEX_ARMS = [0, 60, 120, 180, 240, 300];

/** Antigravity's swoosh; `useId` keeps each mark's gradient and clip ids its own, so one unmounting never blanks another. */
function AntigravityMark() {
  const id = useId();
  const clip = `${id}clip`;
  return (
    <g>
      <defs>
        <clipPath id={clip}>
          <path d={AGY_PATH} />
        </clipPath>
        {AGY_GLOWS.map((glow, index) => (
          <radialGradient key={glow.colour} id={`${id}glow${index}`} cx={glow.cx} cy={glow.cy} r={glow.r} gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor={glow.colour} />
            <stop offset="1" stopColor={glow.colour} stopOpacity="0" />
          </radialGradient>
        ))}
      </defs>
      <path d={AGY_PATH} fill="#3186FF" />
      <g clipPath={`url(#${clip})`}>
        {AGY_GLOWS.map((glow, index) => (
          <circle key={glow.colour} cx={glow.cx} cy={glow.cy} r={glow.r} fill={`url(#${id}glow${index})`} />
        ))}
      </g>
    </g>
  );
}

/** Each mark on a 24-unit grid. The brand colours are the artwork's own, so they are literal; the ACP plug and GitHub take the text colour. */
const MARKS: Readonly<Record<'claude' | 'agy' | 'codex' | 'acp' | 'docker' | 'github', ReactNode>> = {
  claude: (
    <g stroke="#d97757" strokeWidth="2.4" strokeLinecap="round">
      {RAYS.map((angle, index) => (
        <line key={angle} x1="12" y1={index % 2 === 0 ? 2.5 : 4.5} x2="12" y2="10" transform={`rotate(${angle} 12 12)`} />
      ))}
    </g>
  ),
  agy: <AntigravityMark />,
  codex: (
    <g fill="none" stroke="#10a37f" strokeWidth="1.7" strokeLinejoin="round">
      {HEX_ARMS.map((angle) => (
        <path key={angle} d="M12 3.2a4.4 4.4 0 0 1 4.4 4.4V12l-3.3 1.9" transform={`rotate(${angle} 12 12)`} />
      ))}
    </g>
  ),
  acp: (
    <g fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="4" y="4" width="16" height="16" rx="4" />
      <path d="M9 9.5 6.5 12 9 14.5M15 9.5l2.5 2.5-2.5 2.5M13 8.5l-2 7" />
    </g>
  ),
  docker: (
    <g fill="#1d63ed">
      {DOCKER_BLOCKS.map(([x, y]) => (
        <rect key={`${x},${y}`} x={x} y={y} width="2.5" height="2.2" rx=".3" />
      ))}
      <path d={DOCKER_WHALE} />
    </g>
  ),
  github: <path fill="currentColor" d={GITHUB_PATH} />,
};

const SIZE_CLASS = { 14: 'size-3.5', 16: 'size-4', 18: 'size-[18px]', 20: 'size-5' } as const;

/** Which attribute names the mark for tests and styling: a provider's logo or an integration's. */
const KIND_ATTRIBUTE = { claude: 'data-provider-logo', agy: 'data-provider-logo', codex: 'data-provider-logo', acp: 'data-provider-logo', docker: 'data-integration-logo', github: 'data-integration-logo' } as const;

interface BrandIconProps {
  readonly name: BrandName;
  /** 14 in dense rows, 16 by default, 18 to 20 in tiles. */
  readonly size?: keyof typeof SIZE_CLASS;
  /** Draws the mark inside a neutral square tile (22 for size 14 or 16, 36 otherwise), like Monogram and IconTile. */
  readonly tile?: boolean;
  /** Names the mark for screen readers when it stands alone; without one it is decoration beside a name that says it. */
  readonly label?: string;
  readonly className?: string;
}

const a11y = (label: string | undefined) => (label === undefined ? { 'aria-hidden': true } : { role: 'img', 'aria-label': label });

function Glyph({ name, size, label, className }: { readonly name: BrandName; readonly size: keyof typeof SIZE_CLASS; readonly label: string | undefined; readonly className: string | undefined }) {
  const classes = cn('shrink-0', SIZE_CLASS[size], name === 'acp' && 'text-muted-foreground', className);
  if (name === 'relay') return <RelayLogo className={classes} {...(label === undefined ? {} : { label })} />;
  if (isStackBrand(name)) {
    const { colour, d } = STACK_BRANDS[name];
    return (
      <svg viewBox="0 0 24 24" {...a11y(label)} data-stack-logo={name} className={classes}>
        <path fill={colour} d={d} />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" {...a11y(label)} {...{ [KIND_ATTRIBUTE[name]]: name }} className={classes}>
      {MARKS[name]}
    </svg>
  );
}

/** A third-party brand mark for a provider or an integration, drawn inline so it stays crisp: Relay's real artwork, never a letter tile. */
export function BrandIcon({ name, size = 16, tile = false, label, className }: BrandIconProps) {
  if (!tile) return <Glyph name={name} size={size} label={label} className={className} />;
  return (
    <span data-brand-tile={name} className={cn('grid shrink-0 place-items-center bg-secondary text-foreground shadow-[inset_0_0_0_1px_var(--border)]', size <= 16 ? 'size-[22px] rounded-sm' : 'size-9 rounded-md', className)}>
      <Glyph name={name} size={size} label={label ?? brandLabel(name)} className={undefined} />
    </span>
  );
}
