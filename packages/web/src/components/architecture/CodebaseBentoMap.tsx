import { useEffect, useState, type CSSProperties } from 'react';
import { cn } from '../../ui/cn';
import { Button } from '../relay/Button';
import { Icon } from '../relay/Icon';
import { SegmentedControl } from '../relay/SegmentedControl';
import {
  StatusPill,
  TILE_SUB_COLOR,
  TILE_TONE_STYLE,
  TONE_DOT,
  type ArchitectureFinding,
  type ArchitecturePart,
  type ArchitectureTile,
  type ArchitectureTone,
} from './tone';

export type BentoLens = 'trouble' | 'edits' | 'size';

interface CodebaseBentoMapProps {
  readonly parts: readonly ArchitecturePart[];
  readonly tiles: readonly ArchitectureTile[];
  readonly findings: readonly ArchitectureFinding[];
  readonly busyAction: boolean;
  readonly onFixWithLead: (tile: ArchitectureTile, finding: ArchitectureFinding | null) => void;
  readonly onKeepAsIs: (finding: ArchitectureFinding) => void;
}

const LENS_ITEMS = [
  { value: 'trouble', label: 'Trouble spots' },
  { value: 'edits', label: 'Most edited' },
  { value: 'size', label: 'Size' },
] as const;

const REGION_LIMITS = [7, 5, 4, 2, 2] as const;

function tileToneForLens(tile: ArchitectureTile, lens: BentoLens, maxEdits: number, maxWeight: number): ArchitectureTone {
  if (lens === 'trouble') return tile.tone;
  if (lens === 'edits') {
    if (tile.edits <= 0 || maxEdits <= 0) return 'calm';
    const ratio = tile.edits / maxEdits;
    if (ratio >= 0.75) return 'trouble';
    if (ratio >= 0.4) return 'watch';
    return 'calm';
  }
  if (tile.weight <= 0 || maxWeight <= 0) return 'calm';
  const ratio = tile.weight / maxWeight;
  if (ratio >= 0.8) return 'watch';
  return 'calm';
}

function tileSubtitleForLens(tile: ArchitectureTile, lens: BentoLens): string {
  if (lens === 'edits') {
    return `${tile.edits} ${tile.edits === 1 ? 'edit' : 'edits'}`;
  }
  if (lens === 'size') {
    return tile.tone === 'calm' ? `${tile.weight} lines · Stable` : `${tile.weight} lines`;
  }
  if (tile.subtitle !== '') return tile.subtitle;
  return tile.tone === 'calm' ? `${tile.weight} lines · Stable` : `${tile.weight} lines`;
}

function matchingFinding(tile: ArchitectureTile, findings: readonly ArchitectureFinding[]): ArchitectureFinding | null {
  return findings.find((f) => f.path === tile.path)
    ?? findings.find((f) => tile.linkedFiles.includes(f.path))
    ?? null;
}

function tileStatsLine(tile: ArchitectureTile, finding: ArchitectureFinding | null): string {
  if (finding && finding.stats !== '') return finding.stats;
  const parts: string[] = [];
  if (tile.weight > 0) parts.push(`${tile.weight} lines`);
  if (tile.failedBuilds > 0) parts.push(`${tile.failedBuilds} failed ${tile.failedBuilds === 1 ? 'build' : 'builds'}`);
  if (tile.edits > 0) parts.push(`${tile.edits} ${tile.edits === 1 ? 'edit' : 'edits'}`);
  return parts.join(' · ') || 'Stable file';
}

const SPAN_BY_SLOT: Readonly<Record<'eng' | 'srv' | 'web', readonly string[]>> = {
  eng: [
    'col-span-2 md:col-span-3 md:row-span-2 min-h-[72px]',
    'col-span-2 md:col-span-3 md:row-span-2 min-h-[72px]',
    'col-span-2 md:col-span-2 md:row-span-2 min-h-[72px]',
    'md:col-span-2',
    'md:col-span-2',
    'md:col-span-2',
  ],
  srv: [
    'col-span-2 md:col-span-3 md:row-span-2 min-h-[72px]',
    'md:col-span-2',
    '',
    'md:col-span-2',
  ],
  web: ['col-span-2 md:col-span-1 md:row-span-2 min-h-[72px]'],
};

function spanClassFor(index: number, count: number, slot: 'eng' | 'srv' | 'web' | 'small' | 'auto'): string {
  if (slot === 'small') return count === 1 ? 'col-span-2 md:col-span-1' : '';
  if (slot === 'auto') return index === 0 && count >= 2 ? 'col-span-2 md:col-span-2 md:row-span-2 min-h-[72px]' : '';
  return SPAN_BY_SLOT[slot][index] ?? '';
}

function popoverReason(tile: ArchitectureTile, tone: ArchitectureTone, finding: ArchitectureFinding | null): string {
  if (finding) return finding.why;
  if (tile.kind === 'group') return 'These files keep changing together, so small edits ripple across all of them.';
  if (tone === 'calm') return 'This file has stayed stable and rarely breaks builds.';
  return tile.subtitle || 'This file is complex or changes often enough to watch.';
}

const REGION_SHOW_LIMIT: Readonly<Record<'eng' | 'srv' | 'web' | 'small' | 'auto', number>> = {
  eng: 6, srv: 4, web: 4, small: 1, auto: 5,
};

function regionBadgeText(slot: 'eng' | 'srv' | 'web' | 'small' | 'auto', part: ArchitecturePart): string | null {
  if (slot === 'srv' && part.troubleCount > 0) return String(part.troubleCount);
  if (part.troubleCount > 0 || part.watchCount > 0) return part.statusLabel;
  return null;
}

function gridClassFor(slot: 'eng' | 'srv' | 'web' | 'small' | 'auto'): string {
  if (slot === 'eng') return 'grid-cols-2 md:grid-cols-6 md:grid-rows-4';
  if (slot === 'srv') return 'grid-cols-2 md:grid-cols-3 md:grid-rows-4';
  if (slot === 'web') return 'grid-cols-2 md:grid-cols-2 md:grid-rows-3';
  if (slot === 'small') return 'grid-cols-2 md:grid-cols-1 md:grid-rows-[2fr_1fr]';
  return 'grid-cols-2 md:grid-cols-3 md:auto-rows-[minmax(68px,1fr)]';
}

function TilePopover({ tile, tone, finding, alignRight, busyAction, onFixWithLead, onKeepAsIs, onClose }: {
  readonly tile: ArchitectureTile;
  readonly tone: ArchitectureTone;
  readonly finding: ArchitectureFinding | null;
  readonly alignRight: boolean;
  readonly busyAction: boolean;
  readonly onFixWithLead: () => void;
  readonly onKeepAsIs: (() => void) | null;
  readonly onClose: () => void;
}) {
  const reason = popoverReason(tile, tone, finding);
  return (
    <div
      role="dialog"
      aria-label={tile.label}
      className={cn(
        'relative col-span-2 mt-2 rounded-[12px] border border-raised-edge bg-composer px-3.5 py-3 shadow-glass md:absolute md:top-[calc(100%+10px)] md:z-30 md:mt-0 md:w-[300px]',
        alignRight ? 'md:right-0 md:left-auto' : 'md:left-0',
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'absolute -top-1.5 hidden size-2.5 rotate-45 border-t border-l border-raised-edge bg-composer md:block',
          alignRight ? 'right-10' : 'left-10',
        )}
      />
      <div className="flex items-center gap-2 font-mono text-[12.5px] font-medium text-foreground">
        <i aria-hidden="true" className="size-[7px] shrink-0 rounded-full" style={{ backgroundColor: TONE_DOT[tone] }} />
        <span className="min-w-0 flex-1 truncate">{tile.label}</span>
        <button
          type="button"
          aria-label="Close details"
          onClick={onClose}
          className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-sm text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary"
        >
          <Icon name="x" size={14} />
        </button>
      </div>
      <p className="mt-1.5 mb-0.5 text-[12.5px] leading-[18px] text-foreground">{reason}</p>
      <div className="text-[11.5px] text-muted-foreground tabular-nums">{tileStatsLine(tile, finding)}</div>
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        <Button variant="primary" size="sm" icon="sparkles" onClick={onFixWithLead}>
          {finding?.actionLabel ?? 'Fix with Lead'}
        </Button>
        {onKeepAsIs !== null && finding !== null && (
          <Button variant="ghost" size="sm" disabled={busyAction} onClick={onKeepAsIs}>
            {finding.keptAsIs ? 'Track again' : 'Keep as-is'}
          </Button>
        )}
      </div>
    </div>
  );
}

function BentoTileCard({ tile, lens, maxEdits, maxWeight, selected, spanClass, finding, alignRight, busyAction, onToggle, onFixWithLead, onKeepAsIs, onClose }: {
  readonly tile: ArchitectureTile;
  readonly lens: BentoLens;
  readonly maxEdits: number;
  readonly maxWeight: number;
  readonly selected: boolean;
  readonly spanClass: string;
  readonly finding: ArchitectureFinding | null;
  readonly alignRight: boolean;
  readonly busyAction: boolean;
  readonly onToggle: () => void;
  readonly onFixWithLead: () => void;
  readonly onKeepAsIs: (() => void) | null;
  readonly onClose: () => void;
}) {
  const tone = tileToneForLens(tile, lens, maxEdits, maxWeight);
  const subtitle = tileSubtitleForLens(tile, lens);
  const isGroup = tile.kind === 'group';
  const outlineStyle: CSSProperties | undefined = selected
    ? { outline: `2px solid ${tone === 'calm' ? 'var(--primary)' : TONE_DOT[tone]}`, outlineOffset: 1 }
    : undefined;

  return (
    <div className={cn('contents md:relative md:grid md:overflow-visible', spanClass, selected && 'md:z-20')}>
      <button
        type="button"
        data-bento-tile={tile.id}
        aria-expanded={selected}
        onClick={onToggle}
        className={cn(
          'relative flex min-w-0 cursor-pointer flex-col justify-center overflow-hidden rounded-[8px] border border-edge bg-card px-[9px] py-[7px] text-left transition-colors hover:border-foreground/22 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary md:justify-end',
          isGroup && 'pt-7',
          spanClass,
          'md:col-span-1 md:row-span-1',
        )}
        style={{ ...TILE_TONE_STYLE[tone], ...outlineStyle }}
      >
        {isGroup && (
          <span aria-hidden="true" className="absolute top-[7px] left-[9px] text-muted-foreground">
            <Icon name="link-2" size={14} />
          </span>
        )}
        {tone !== 'calm' && (
          <span aria-hidden="true" className="absolute top-[7px] right-2 size-[7px] rounded-full" style={{ backgroundColor: TONE_DOT[tone] }} />
        )}
        <b className="break-words font-mono text-[12px] leading-4 font-medium text-foreground md:truncate md:whitespace-nowrap">
          {tile.label}
        </b>
        <small
          className="mt-0.5 truncate text-[11.5px] leading-4 text-muted-foreground"
          style={TILE_SUB_COLOR[tone] ? { color: TILE_SUB_COLOR[tone] } : undefined}
        >
          {subtitle}
        </small>
      </button>

      {selected && (
        <TilePopover
          tile={tile}
          tone={tone}
          finding={finding}
          alignRight={alignRight}
          busyAction={busyAction}
          onFixWithLead={onFixWithLead}
          onKeepAsIs={onKeepAsIs}
          onClose={onClose}
        />
      )}
    </div>
  );
}

function RegionCard({ part, tiles, lens, maxEdits, maxWeight, slot, findings, selectedId, alignRight, busyAction, onToggleTile, onFixWithLead, onKeepAsIs, onClosePopover, className }: {
  readonly part: ArchitecturePart;
  readonly tiles: readonly ArchitectureTile[];
  readonly lens: BentoLens;
  readonly maxEdits: number;
  readonly maxWeight: number;
  readonly slot: 'eng' | 'srv' | 'web' | 'small' | 'auto';
  readonly findings: readonly ArchitectureFinding[];
  readonly selectedId: string | null;
  readonly alignRight: boolean;
  readonly busyAction: boolean;
  readonly onToggleTile: (id: string) => void;
  readonly onFixWithLead: (tile: ArchitectureTile, finding: ArchitectureFinding | null) => void;
  readonly onKeepAsIs: (finding: ArchitectureFinding) => void;
  readonly onClosePopover: () => void;
  readonly className?: string | undefined;
}) {
  const hasSelected = tiles.some((tile) => tile.id === selectedId);
  const shown = tiles.slice(0, REGION_SHOW_LIMIT[slot]);
  const remaining = Math.max(0, part.fileCount - shown.length);
  const badgeText = regionBadgeText(slot, part);

  return (
    <div
      data-bento-region={part.id}
      className={cn(
        'relative flex min-w-0 flex-col rounded-[12px] border border-edge bg-foreground/[0.025] p-2',
        hasSelected && 'z-20',
        className,
      )}
    >
      <div className="flex items-center gap-2 px-1 pb-2 text-xs whitespace-nowrap">
        <b className="truncate text-[12.5px] font-semibold text-foreground">{part.name}</b>
        <span className="text-muted-foreground tabular-nums">{part.fileCount} files</span>
        {badgeText !== null && (
          <StatusPill tone={part.tone} label={badgeText} className="ml-auto h-5 text-[11px]" />
        )}
      </div>

      <div className={cn('grid min-h-0 flex-1 gap-1', gridClassFor(slot))}>
        {shown.map((tile, idx) => {
          const finding = matchingFinding(tile, findings);
          return (
            <BentoTileCard
              key={tile.id}
              tile={tile}
              lens={lens}
              maxEdits={maxEdits}
              maxWeight={maxWeight}
              selected={selectedId === tile.id}
              spanClass={spanClassFor(idx, shown.length, slot)}
              finding={finding}
              alignRight={alignRight || (slot === 'eng' && idx >= 1)}
              busyAction={busyAction}
              onToggle={() => onToggleTile(tile.id)}
              onFixWithLead={() => onFixWithLead(tile, finding)}
              onKeepAsIs={finding ? () => onKeepAsIs(finding) : null}
              onClose={onClosePopover}
            />
          );
        })}
        {remaining > 0 && (
          <div
            className={cn(
              'flex min-h-[60px] min-w-0 items-center justify-center rounded-[8px] border border-dashed border-edge px-[9px] py-[7px] text-center',
              slot === 'eng' && 'md:col-span-2',
            )}
          >
            <small className="text-[11.5px] leading-4 text-muted-foreground tabular-nums">
              + {remaining} smaller {remaining === 1 ? 'file' : 'files'}
            </small>
          </div>
        )}
      </div>
    </div>
  );
}

function orderedTilesForPart(partId: string, tiles: readonly ArchitectureTile[], lens: BentoLens): ArchitectureTile[] {
  const own = tiles.filter((tile) => tile.partId === partId);
  return [...own].sort((a, b) => {
    if (lens === 'edits') return b.edits - a.edits || b.weight - a.weight;
    if (lens === 'size') return b.weight - a.weight || b.failedBuilds - a.failedBuilds;
    const rank = (tone: ArchitectureTone) => (tone === 'trouble' ? 2 : tone === 'watch' ? 1 : 0);
    return rank(b.tone) - rank(a.tone) || b.failedBuilds - a.failedBuilds || b.weight - a.weight;
  });
}

function legendSwatches(lens: BentoLens) {
  if (lens === 'edits') {
    return [
      { label: 'Quiet — rarely touched', bg: 'var(--card)', border: 'var(--edge)' },
      { label: 'Active in this window', bg: 'color-mix(in srgb, var(--warning) 13%, var(--card))', border: 'color-mix(in srgb, var(--warning) 50%, transparent)' },
      { label: 'Edited the most', bg: 'color-mix(in srgb, var(--destructive) 15%, var(--card))', border: 'color-mix(in srgb, var(--destructive) 55%, transparent)' },
    ];
  }
  if (lens === 'size') {
    return [
      { label: 'Calm — big files are fine if they\'re stable', bg: 'var(--card)', border: 'var(--edge)' },
      { label: 'Largest files to keep an eye on', bg: 'color-mix(in srgb, var(--warning) 13%, var(--card))', border: 'color-mix(in srgb, var(--warning) 50%, transparent)' },
    ];
  }
  return [
    { label: 'Calm — big files are fine if they\'re stable', bg: 'var(--card)', border: 'var(--edge)' },
    { label: 'Changes often or mixes jobs', bg: 'color-mix(in srgb, var(--warning) 13%, var(--card))', border: 'color-mix(in srgb, var(--warning) 50%, transparent)' },
    { label: 'Keeps failing builds', bg: 'color-mix(in srgb, var(--destructive) 15%, var(--card))', border: 'color-mix(in srgb, var(--destructive) 55%, transparent)' },
  ];
}

/** Grouped proportional Bento Heatmap of the codebase with interactive trouble-spot popover and 3 lens views. */
export function CodebaseBentoMap({ parts, tiles, findings, busyAction, onFixWithLead, onKeepAsIs }: CodebaseBentoMapProps) {
  const [lens, setLens] = useState<BentoLens>('trouble');
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    if (selectedId === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSelectedId(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedId]);

  const sortedParts = [...parts].sort((a, b) => (b.troubleCount * 100 + b.fileCount) - (a.troubleCount * 100 + a.fileCount));
  const maxEdits = Math.max(0, ...tiles.map((t) => t.edits));
  const maxWeight = Math.max(0, ...tiles.map((t) => t.weight));
  const useFiveSlot = sortedParts.length === 5;
  const toggleTile = (id: string) => setSelectedId((curr) => (curr === id ? null : id));

  const slotFor = (index: number): 'eng' | 'srv' | 'web' | 'small' | 'auto' => {
    if (!useFiveSlot) return 'auto';
    if (index === 0) return 'eng';
    if (index === 1) return 'srv';
    if (index === 2) return 'web';
    return 'small';
  };

  const regionProps = (part: ArchitecturePart, index: number, className?: string) => ({
    part,
    tiles: orderedTilesForPart(part.id, tiles, lens).slice(0, REGION_LIMITS[index] ?? 4),
    lens,
    maxEdits,
    maxWeight,
    slot: slotFor(index),
    findings,
    selectedId,
    alignRight: index >= 2,
    busyAction,
    onToggleTile: toggleTile,
    onFixWithLead: (tile: ArchitectureTile, finding: ArchitectureFinding | null) => {
      onFixWithLead(tile, finding);
      setSelectedId(null);
    },
    onKeepAsIs: (finding: ArchitectureFinding) => {
      onKeepAsIs(finding);
      setSelectedId(null);
    },
    onClosePopover: () => setSelectedId(null),
    className,
  });

  return (
    <section aria-labelledby="arch-bento-heading" className="flex flex-col gap-3.5 tabular-nums">
      <div className="flex flex-col items-start gap-3 md:flex-row md:items-end md:justify-between">
        <div>
          <h2 id="arch-bento-heading" className="m-0 text-[15px] leading-5 font-semibold tracking-[-0.015em] text-foreground">
            Codebase map
          </h2>
          <p className="mt-0.5 mb-0 text-[13px] leading-[18px] text-muted-foreground">
            Tile size shows file size. Warm tiles are complex files that keep breaking or changing together.
          </p>
        </div>
        <SegmentedControl
          size="sm"
          pressedButtons
          aria-label="Colour tiles by"
          items={LENS_ITEMS}
          value={lens}
          onValueChange={(next) => {
            if (next === 'trouble' || next === 'edits' || next === 'size') {
              setLens(next);
              setSelectedId(null);
            }
          }}
        />
      </div>

      {useFiveSlot ? (
        <div className="flex flex-col gap-2.5 md:grid md:grid-cols-[4.4fr_2.6fr_3fr] md:grid-rows-[220px_176px]">
          <RegionCard {...regionProps(sortedParts[0]!, 0, 'md:row-span-2')} />
          <RegionCard {...regionProps(sortedParts[1]!, 1, 'md:row-span-2')} />
          <RegionCard {...regionProps(sortedParts[2]!, 2)} />
          <div className="flex min-w-0 flex-col gap-2.5 md:grid md:grid-cols-2">
            <RegionCard {...regionProps(sortedParts[3]!, 3)} />
            <RegionCard {...regionProps(sortedParts[4]!, 4)} />
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
          {sortedParts.map((part, idx) => (
            <RegionCard key={part.id} {...regionProps(part, idx)} />
          ))}
        </div>
      )}

      <div className="flex flex-wrap gap-x-[18px] gap-y-2 text-xs text-muted-foreground">
        {legendSwatches(lens).map((swatch) => (
          <span key={swatch.label} className="inline-flex items-center gap-[7px]">
            <i
              aria-hidden="true"
              className="h-2.5 w-3.5 shrink-0 rounded-[3px] border"
              style={{ backgroundColor: swatch.bg, borderColor: swatch.border }}
            />
            {swatch.label}
          </span>
        ))}
      </div>
    </section>
  );
}
