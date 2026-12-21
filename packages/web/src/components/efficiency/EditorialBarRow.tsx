import type { CSSProperties, ReactNode } from 'react';
import { cn } from '../../ui/cn';

/** Shape glyphs distinguish model families alongside series tokens (accessible without colour alone). */
export type ModelGlyphShape = 'square' | 'circle' | 'diamond' | 'triangle' | 'hollow';

export interface ModelVisual {
  readonly shape: ModelGlyphShape;
  /** CSS custom property expression (e.g. `var(--series-3)`), never a raw hex literal. */
  readonly color: string;
}

const SERIES_FALLBACKS = [
  'var(--series-1)',
  'var(--series-2)',
  'var(--series-3)',
  'var(--series-4)',
  'var(--series-5)',
] as const;

/** Maps a runner/model pair to its canonical shape glyph and semantic series token. */
export function modelVisualOf(runner: string, model: string): ModelVisual {
  const name = model.toLowerCase();
  const r = runner.toLowerCase();
  if (r === 'codex' || /gpt|codex|astra|o1|o3|o4/.test(name)) {
    return { shape: 'square', color: 'var(--series-3)' };
  }
  if (r === 'agy' || r === 'gemini' || /gemini|neon|argon/.test(name)) {
    return { shape: 'circle', color: 'var(--series-4)' };
  }
  if (/opus/.test(name)) {
    return { shape: 'triangle', color: 'var(--series-1)' };
  }
  if (/sonnet/.test(name)) {
    return { shape: 'diamond', color: 'var(--series-5)' };
  }
  if (/fable|haiku|claude/.test(name) || r === 'claude') {
    return { shape: 'diamond', color: 'var(--series-2)' };
  }
  return { shape: 'circle', color: SERIES_FALLBACKS[0] };
}

/** Inline CSS background for `////` hatched rework/wait segments using semantic tokens only. */
export function hatchStyle(color = 'color-mix(in srgb, var(--foreground) 58%, transparent)'): CSSProperties {
  return {
    backgroundImage: `repeating-linear-gradient(135deg, ${color} 0 1.5px, transparent 1.5px 5px)`,
    boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${color} 55%, transparent)`,
  };
}

/** Geometric shape glyph matching the Efficiency v2 legend (`■`, `●`, `◆`, `▲`, `○`). */
export function ModelGlyph({ shape, color, className }: {
  readonly shape: ModelGlyphShape;
  readonly color?: string;
  readonly className?: string;
}) {
  const bg = color ?? 'var(--foreground)';
  if (shape === 'hollow') {
    return (
      <span
        aria-hidden="true"
        className={cn('inline-block size-2.5 shrink-0 rounded-full border-[1.5px] border-foreground bg-transparent', className)}
      />
    );
  }
  if (shape === 'circle') {
    return <span aria-hidden="true" className={cn('inline-block size-2.5 shrink-0 rounded-full', className)} style={{ backgroundColor: bg }} />;
  }
  if (shape === 'diamond') {
    return <span aria-hidden="true" className={cn('mx-px inline-block size-2 shrink-0 rotate-45', className)} style={{ backgroundColor: bg }} />;
  }
  if (shape === 'triangle') {
    return (
      <span
        aria-hidden="true"
        className={cn('inline-block h-2.5 w-[11px] shrink-0', className)}
        style={{ backgroundColor: bg, clipPath: 'polygon(50% 0, 100% 100%, 0 100%)' }}
      />
    );
  }
  return <span aria-hidden="true" className={cn('inline-block size-[9px] shrink-0', className)} style={{ backgroundColor: bg }} />;
}

export interface BarSegment {
  readonly pct: number;
  readonly color?: string;
  readonly hatched?: boolean;
  readonly opacity?: number;
}

const clampPct = (value: number): number => Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));

/** 4px frameless micro-bar rendered under headline KPI figures. */
export function EditorialMiniBar({ segments, className }: { readonly segments: readonly BarSegment[]; readonly className?: string }) {
  return (
    <div aria-hidden="true" className={cn('mt-2.5 flex h-1 gap-px overflow-hidden rounded-[2px] bg-track', className)}>
      {segments.map((seg, index) => {
        const width = clampPct(seg.pct);
        if (width <= 0) return null;
        const fill = seg.color ?? 'color-mix(in srgb, var(--foreground) 58%, transparent)';
        const style: CSSProperties = seg.hatched
          ? { width: `${width}%`, ...hatchStyle(fill), opacity: seg.opacity }
          : { width: `${width}%`, backgroundColor: fill, opacity: seg.opacity };
        return <span key={index} className="block h-full shrink-0" style={style} />;
      })}
    </div>
  );
}

/** 14px fused solid + `////` hatched proportional bar used inside editorial bar-tables. */
export function EditorialBar({ segments, label, className }: {
  readonly segments: readonly BarSegment[];
  readonly label: string;
  readonly className?: string;
}) {
  return (
    <span role="img" aria-label={label} className={cn('relative flex h-3.5 min-w-0 gap-0.5 overflow-hidden rounded-[3px] bg-track', className)}>
      {segments.map((seg, index) => {
        const width = clampPct(seg.pct);
        if (width <= 0) return null;
        const fill = seg.color ?? 'color-mix(in srgb, var(--foreground) 58%, transparent)';
        const style: CSSProperties = seg.hatched
          ? { width: `${width}%`, ...hatchStyle(fill), opacity: seg.opacity }
          : { width: `${width}%`, backgroundColor: fill, opacity: seg.opacity };
        return <span key={index} className={cn('block h-full shrink-0', index === 0 && 'rounded-l-[3px]')} style={style} />;
      })}
    </span>
  );
}

export interface EditorialBarCell {
  readonly value: ReactNode;
  /** Inline mobile prefix shown on `<640px` when reflowed to line 3 (e.g. `Runs`, `1st`, `Tok`). */
  readonly mobileLabel?: string;
  /** Marks the primary figure kept on line 1 on phones. */
  readonly lead?: boolean;
  readonly emphasized?: boolean;
  readonly dim?: boolean;
}

/** Aligned column header row for editorial bar-tables (`hidden` on `<640px` phone rows). */
export function EditorialBarHeader({ gridClass, subjectLabel, ticks, columns }: {
  readonly gridClass: string;
  readonly subjectLabel: string;
  readonly ticks: readonly string[];
  readonly columns: readonly string[];
}) {
  return (
    <div
      role="row"
      className={cn(
        'hidden items-center gap-x-4 border-b border-edge pt-1.5 pb-2 font-mono text-[11px] font-medium tracking-[0.05em] text-muted-foreground uppercase sm:grid',
        gridClass,
      )}
    >
      <span role="columnheader" className="truncate">{subjectLabel}</span>
      <span role="columnheader" className="flex justify-between tracking-normal normal-case tabular-nums">
        {ticks.map((tick, index) => <span key={`${tick}-${index}`}>{tick}</span>)}
      </span>
      {columns.map((col) => (
        <span key={col} role="columnheader" className="truncate text-right">{col}</span>
      ))}
    </div>
  );
}

/**
 * Shared frameless editorial bar-table row: aligned desktop grid (`label | bar | columns`) that reflows cleanly on
 * `<640px` into 3-line phone rows (`label + lead figure` / full-width `bar` / wrapped secondary figures).
 */
export function EditorialBarRow({ gridClass, leading, title, subtitle, barSegments, barLabel, cells, className }: {
  readonly gridClass: string;
  readonly leading?: ReactNode;
  readonly title: ReactNode;
  readonly subtitle?: ReactNode;
  readonly barSegments: readonly BarSegment[];
  readonly barLabel: string;
  readonly cells: readonly EditorialBarCell[];
  readonly className?: string;
}) {
  return (
    <div
      role="row"
      className={cn(
        'flex min-w-0 flex-wrap items-center gap-x-3.5 gap-y-1.5 border-b border-edge py-3 sm:grid sm:gap-x-4 sm:gap-y-2 sm:py-2.5',
        gridClass,
        className,
      )}
    >
      <span role="cell" className="flex min-w-0 flex-1 items-center gap-2.5 font-medium sm:flex-initial">
        {leading}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] leading-[18px] text-foreground">{title}</span>
          {subtitle !== undefined && (
            <span className="block truncate text-xs leading-4 font-normal text-muted-foreground">{subtitle}</span>
          )}
        </span>
      </span>
      <span role="cell" className="order-2 basis-full min-w-0 sm:order-none sm:basis-auto">
        <EditorialBar segments={barSegments} label={barLabel} />
      </span>
      {cells.map((cell, index) => (
        <span
          key={index}
          role="cell"
          className={cn(
            'whitespace-nowrap tabular-nums sm:order-none sm:text-right sm:text-[13.5px]',
            cell.lead ? 'order-1 text-sm' : 'order-3 text-left text-[12.5px]',
            cell.emphasized && 'font-semibold text-foreground',
            cell.dim ? 'text-muted-foreground' : 'text-foreground',
          )}
        >
          {cell.mobileLabel !== undefined && !cell.lead && (
            <span className="mr-1 font-normal text-muted-foreground sm:hidden">{cell.mobileLabel}</span>
          )}
          {cell.value}
        </span>
      ))}
    </div>
  );
}

/** Rounds a positive maximum up to a clean 4-interval axis ceiling (`1, 2, 2.5, 5, 10 × 10^k`). */
export function niceAxisMax(rawMax: number): number {
  if (!Number.isFinite(rawMax) || rawMax <= 0) return 1;
  const roughStep = rawMax / 4;
  const magnitude = 10 ** Math.floor(Math.log10(roughStep));
  const residual = roughStep / magnitude;
  const step = residual <= 1 ? 1 : residual <= 1.5 ? 1.5 : residual <= 2 ? 2 : residual <= 2.5 ? 2.5 : residual <= 5 ? 5 : 10;
  return step * magnitude * 4;
}
