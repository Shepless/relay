import { useId, type ReactNode } from 'react';
import { cn } from '../ui/cn';

type Brand = 'claude' | 'agy' | 'codex' | 'acp';

/** Which brand a provider key or runner id draws: a built-in runner by its id or an id it prefixes (`claude-work`), else the generic ACP glyph. */
function brandOf(provider: string): Brand {
  const key = provider.toLowerCase();
  if (key.startsWith('claude')) return 'claude';
  if (key.startsWith('agy') || key.startsWith('antigravity')) return 'agy';
  if (key.startsWith('codex') || key.startsWith('openai')) return 'codex';
  return 'acp';
}

/** The model families a model's name or id gives away, each with the provider key whose logo it wears. */
const MODEL_FAMILIES: readonly (readonly [RegExp, string])[] = [
  [/claude/, 'claude'],
  [/\b(gpt|codex|o[13]\b)/, 'codex'],
  [/gemini|\bagy\b|antigravity/, 'agy'],
];

/**
 * The logo a model row wears: its own family's, read from its name or id (`Claude Opus 5.5` hosted by Antigravity still
 * wears Claude's), else its subscription's `fallbackProviderKey`.
 */
export function modelBrandOf(modelLabelOrId: string, fallbackProviderKey: string): string {
  const name = modelLabelOrId.toLowerCase();
  return MODEL_FAMILIES.find(([pattern]) => pattern.test(name))?.[1] ?? fallbackProviderKey;
}

const RAYS =Array.from({ length: 12 }, (_, index) => (index * 360) / 12);

const AGY_PATH = 'M19.94 20.59c1.09.82 2.73.27 1.23-1.23C16.67 15 17.62 3 12.03 3S7.39 15 2.89 19.36c-1.64 1.64.14 2.05 1.23 1.23c4.23-2.86 3.95-7.91 7.91-7.91s3.68 5.05 7.91 7.91';

/** The colour glows laid over Antigravity's blue swoosh: green on the left shoulder, yellow on the crest, coral red on the right. */
const AGY_GLOWS = [
  { colour: '#34A853', cx: 6.5, cy: 12, r: 6.5 },
  { colour: '#FBBC04', cx: 12, cy: 3.5, r: 5.5 },
  { colour: '#EA4335', cx: 17.5, cy: 12, r: 6.5 },
] as const;

/** Antigravity's official curved-A swoosh on a transparent ground; `useId` keeps each logo's gradient and clip IDs its own, so one unmounting never blanks another. */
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

/** Each brand's mark on a 24-unit grid: Claude's clay starburst, Antigravity's multi-colour curved A, OpenAI's knot, and a plain ACP plug. */
const MARKS: Readonly<Record<Brand, ReactNode>> = {
  claude: (
    <g stroke="var(--provider-claude)" strokeWidth="2.4" strokeLinecap="round">
      {RAYS.map((angle, index) => (
        <line key={angle} x1="12" y1={index % 2 === 0 ? 2.5 : 4.5} x2="12" y2="10" transform={`rotate(${angle} 12 12)`} />
      ))}
    </g>
  ),
  agy: <AntigravityMark />,
  codex: (
    <g fill="none" stroke="var(--provider-codex)" strokeWidth="1.7" strokeLinejoin="round">
      {[0, 60, 120, 180, 240, 300].map((angle) => (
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
};

/** Each brand's colour, from its `--provider-*` token: the generic ACP glyph has none, so it reads in the muted text colour. */
const BRAND_TEXT: Readonly<Record<Brand, string>> = {
  claude: 'text-provider-claude',
  agy: 'text-provider-agy',
  codex: 'text-provider-codex',
  acp: 'text-muted-foreground',
};

/** A provider's logo, drawn inline so it stays crisp at any size; decorative, so the name beside it is what is read out. */
export function ProviderLogo({ provider, className }: { readonly provider: string; readonly className?: string }) {
  const brand = brandOf(provider);
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" data-provider-logo={brand} className={cn('size-4 shrink-0', brand === 'acp' && 'text-muted-foreground', className)}>
      {MARKS[brand]}
    </svg>
  );
}

/** A provider's logo and a name beside it (its model, as a rule), both in the provider's brand colour. */
export function ProviderName({ provider, children, className }: { readonly provider: string; readonly children: ReactNode; readonly className?: string }) {
  return (
    <span data-provider={brandOf(provider)} className={cn('inline-flex min-w-0 items-center gap-1 font-medium', BRAND_TEXT[brandOf(provider)], className)}>
      <ProviderLogo provider={provider} className="size-3.5" />
      <span className="truncate">{children}</span>
    </span>
  );
}
