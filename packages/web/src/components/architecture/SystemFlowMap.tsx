import type { CSSProperties } from 'react';
import { cn } from '../../ui/cn';
import { Icon } from '../relay/Icon';
import { NODE_TONE_STYLE, partIconOf, StatusPill, type ArchitectureLink, type ArchitecturePart } from './tone';

interface SystemFlowMapProps {
  readonly parts: readonly ArchitecturePart[];
  readonly links: readonly ArchitectureLink[];
  readonly systemSummary: string | null;
  readonly selectedPartId?: string | null;
  readonly onSelectPart: (partId: string) => void;
}

const STAGE_W = 920;
const NODE_W = 280;
const NODE_H = 108;
const BASE_W = 840;
const BASE_H = 66;
const COL_GAP = 40;
const ROW_GAP = 58;
const TOP_PAD = 20;

interface PositionedNode {
  readonly part: ArchitecturePart;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly isBase: boolean;
}

interface LayoutResult {
  readonly height: number;
  readonly nodes: readonly PositionedNode[];
  readonly baseId: string | null;
}

const CANVAS_BG: CSSProperties = {
  backgroundColor: 'color-mix(in srgb, var(--background) 55%, var(--card))',
  backgroundImage: 'radial-gradient(var(--hairline) 1px, transparent 1.5px)',
  backgroundSize: '20px 20px',
  backgroundPosition: '10px 10px',
};

type IncomingLinks = ReadonlyMap<string, ReadonlyMap<string, ArchitectureLink>>;

function incomingLinks(parts: readonly ArchitecturePart[], links: readonly ArchitectureLink[]): IncomingLinks {
  const incoming = new Map(parts.map((part) => [part.id, new Map<string, ArchitectureLink>()]));
  for (const link of links) {
    if (link.from !== link.to && incoming.has(link.from)) incoming.get(link.to)?.set(link.from, link);
  }
  return incoming;
}

function findBasePart(parts: readonly ArchitecturePart[], incoming: IncomingLinks): ArchitecturePart | null {
  if (parts.length < 3) return null;
  const threshold = Math.max(2, parts.length - 1);
  const byHint = parts.find((part) => /contract|shared|types|common|core/i.test(part.id) && (incoming.get(part.id)?.size ?? 0) >= Math.max(2, parts.length - 2));
  if (byHint) return byHint;
  return parts.find((part) => (incoming.get(part.id)?.size ?? 0) >= threshold) ?? null;
}

function relayDiamondLayout(parts: readonly ArchitecturePart[]): LayoutResult | null {
  if (parts.length !== 5) return null;
  const match = (pattern: RegExp) => parts.find((part) => pattern.test(part.id));
  const web = match(/(^|\/)web$/i);
  const server = match(/(^|\/)server$/i);
  const engine = match(/(^|\/)engine$/i);
  const storage = match(/(^|\/)storage$/i);
  const contract = match(/(^|\/)contract$/i);
  if (!web || !server || !engine || !storage || !contract) return null;
  return {
    height: 560,
    baseId: contract.id,
    nodes: [
      { part: web, x: 320, y: 20, width: NODE_W, height: NODE_H, isBase: false },
      { part: server, x: 40, y: 188, width: NODE_W, height: NODE_H, isBase: false },
      { part: engine, x: 600, y: 188, width: NODE_W, height: NODE_H, isBase: false },
      { part: storage, x: 320, y: 352, width: NODE_W, height: NODE_H, isBase: false },
      { part: contract, x: 40, y: 484, width: BASE_W, height: BASE_H, isBase: true },
    ],
  };
}

function computeRows(parts: readonly ArchitecturePart[], links: readonly ArchitectureLink[]): ArchitecturePart[][] {
  const inDegree = new Map<string, number>();
  const outDegree = new Map<string, number>();
  for (const part of parts) {
    inDegree.set(part.id, 0);
    outDegree.set(part.id, 0);
  }
  for (const link of links) {
    if (link.from === link.to) continue;
    outDegree.set(link.from, (outDegree.get(link.from) ?? 0) + 1);
    inDegree.set(link.to, (inDegree.get(link.to) ?? 0) + 1);
  }
  const ordered = [...parts].sort((a, b) => {
    const scoreA = (inDegree.get(a.id) ?? 0) - (outDegree.get(a.id) ?? 0);
    const scoreB = (inDegree.get(b.id) ?? 0) - (outDegree.get(b.id) ?? 0);
    return scoreA - scoreB || b.fileCount - a.fileCount;
  });
  if (ordered.length === 4) return [[ordered[0]!], [ordered[1]!, ordered[2]!], [ordered[3]!]];
  const rows: ArchitecturePart[][] = [];
  for (let i = 0; i < ordered.length; i += 3) rows.push(ordered.slice(i, i + 3));
  return rows;
}

function layoutParts(parts: readonly ArchitecturePart[], links: readonly ArchitectureLink[], incoming: IncomingLinks): LayoutResult {
  const diamond = relayDiamondLayout(parts);
  if (diamond) return diamond;
  const base = findBasePart(parts, incoming);
  const above = base ? parts.filter((part) => part.id !== base.id) : [...parts];
  const rows = computeRows(above, links);
  const nodes: PositionedNode[] = [];
  let y = TOP_PAD;
  for (const row of rows) {
    const wideSpread = row.length === 2 && rows.length >= 3;
    const gap = wideSpread ? STAGE_W - NODE_W * 2 - 80 : COL_GAP;
    const totalW = row.length * NODE_W + (row.length - 1) * gap;
    const startX = (STAGE_W - totalW) / 2;
    for (let i = 0; i < row.length; i += 1) {
      nodes.push({ part: row[i]!, x: startX + i * (NODE_W + gap), y, width: NODE_W, height: NODE_H, isBase: false });
    }
    y += NODE_H + ROW_GAP;
  }
  if (base) {
    nodes.push({ part: base, x: 40, y: Math.max(y - 26, TOP_PAD), width: BASE_W, height: BASE_H, isBase: true });
    y = Math.max(y - 26, TOP_PAD) + BASE_H + 20;
  }
  return { height: Math.max(y, 180), nodes, baseId: base?.id ?? null };
}

function curveBetween(from: PositionedNode, to: PositionedNode): string {
  const sameRow = Math.abs(from.y - to.y) < 30;
  if (sameRow) {
    const goRight = to.x > from.x;
    const x1 = goRight ? from.x + from.width : from.x;
    const x2 = goRight ? to.x - 4 : to.x + to.width + 4;
    const y = from.y + from.height / 2;
    const dx = (x2 - x1) * 0.36;
    return `M${x1} ${y} C${x1 + dx} ${y}, ${x2 - dx} ${y}, ${x2} ${y}`;
  }
  const fromAbove = from.y < to.y;
  const x1 = from.x + from.width / 2;
  const y1 = fromAbove ? from.y + from.height : from.y;
  const sideTarget = Math.abs(from.x - to.x) > 120 && fromAbove && to.y - from.y > 100;
  if (sideTarget) {
    const targetLeft = from.x < to.x;
    const x2 = targetLeft ? to.x - 4 : to.x + to.width + 4;
    const y2 = to.y + to.height / 2;
    return `M${x1} ${y1} C${x1} ${y2 - 24}, ${targetLeft ? x2 - 66 : x2 + 66} ${y2}, ${x2} ${y2}`;
  }
  const x2 = to.x + to.width / 2;
  const y2 = fromAbove ? to.y - 4 : to.y + to.height + 4;
  const midY = (y1 + y2) / 2;
  return `M${x1} ${y1} C${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
}

function PartNodeCard({ node, baseUsersCount, selected, onSelect, className, style }: {
  readonly node: PositionedNode;
  readonly baseUsersCount: number;
  readonly selected: boolean;
  readonly onSelect: () => void;
  readonly className?: string;
  readonly style?: CSSProperties;
}) {
  const { part, isBase } = node;
  const roleText = isBase && baseUsersCount > 0
    ? `${part.summary} · used by ${baseUsersCount} ${baseUsersCount === 1 ? 'part' : 'parts'} above`
    : part.summary;
  const toneStyle = NODE_TONE_STYLE[part.tone];
  return (
    <button
      type="button"
      data-part-node={part.id}
      aria-pressed={selected}
      onClick={onSelect}
      className={cn(
        'flex cursor-pointer gap-3 rounded-[12px] border border-raised-edge bg-card text-left shadow-[0_6px_18px_rgb(0_0_0/30%)] transition-colors hover:border-foreground/22 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary',
        isBase ? 'items-center px-3.5 py-3' : 'items-start px-3.5 pt-3.5 pb-3',
        selected && 'ring-2 ring-primary/60',
        className,
      )}
      style={{ ...toneStyle, ...style }}
    >
      <span className="grid size-9 shrink-0 place-items-center rounded-[9px] border border-edge bg-secondary text-foreground">
        <Icon name={partIconOf(part)} size={18} />
      </span>
      <span className={cn('min-w-0 flex-1', isBase && 'flex items-center gap-4')}>
        <span className={cn('flex items-center gap-2 whitespace-nowrap', isBase && 'shrink-0')}>
          <b className="text-[14px] leading-5 font-semibold text-foreground">{part.name}</b>
          <span className="rounded-[5px] border border-edge bg-foreground/5 px-1.5 font-mono text-[11px] leading-4 text-muted-foreground">
            {part.id}
          </span>
        </span>
        <span className={cn('block text-[12.5px] leading-[18px] text-muted-foreground', isBase ? 'min-w-0 truncate' : 'mt-0.5 line-clamp-2')}>
          {roleText}
        </span>
        <StatusPill tone={part.tone} label={part.statusLabel} className={isBase ? 'ml-auto' : 'mt-2.5'} />
      </span>
    </button>
  );
}

function defaultSummary(parts: readonly ArchitecturePart[]): string {
  const names = parts.slice(0, 3).map((part) => part.name);
  if (names.length === 0) return 'Relay tracks how your project parts connect as code changes.';
  if (names.length === 1) return `${names[0]} holds your project code. Tap the part to inspect its files.`;
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} work together across ${parts.length} parts. Tap any part to look inside.`;
}

function StackedFlow({ orderedParts, incoming, selectedPartId, onSelectPart }: {
  readonly orderedParts: readonly PositionedNode[];
  readonly incoming: IncomingLinks;
  readonly selectedPartId: string | null | undefined;
  readonly onSelectPart: (partId: string) => void;
}) {
  return (
    <div className="mx-auto flex max-w-xl flex-col items-stretch px-3 sm:px-4">
      {orderedParts.map((node, idx) => {
        const previous = orderedParts[idx - 1]?.part;
        const link = previous && incoming.get(node.part.id)?.get(previous.id);
        return (
          <div key={node.part.id} className={cn('flex flex-col items-stretch', previous && !link && 'pt-3')}>
            {link && (
              <div role="img" aria-label={`${link.from} uses ${link.to}${link.busy ? ' · Busy link' : ''}`} className="relative flex h-[26px] justify-center">
                <span className={cn('h-full w-0.5 rounded-full', link.busy ? 'bg-warning' : 'bg-foreground/30')} />
                <span
                  className={cn(
                    'absolute bottom-0 left-1/2 size-[7px] -translate-x-1/2 -translate-y-px rotate-45 border-r-2 border-b-2',
                    link.busy ? 'border-warning' : 'border-foreground/30',
                  )}
                />
              </div>
            )}
            <PartNodeCard
              node={{ ...node, isBase: false }}
              baseUsersCount={0}
              selected={selectedPartId === node.part.id}
              onSelect={() => onSelectPart(node.part.id)}
              className="w-full"
            />
          </div>
        );
      })}
    </div>
  );
}

/** Smooth cubic Bezier dot-grid system flow map with responsive vertical stack fallback on narrow screens. */
export function SystemFlowMap({ parts, links, systemSummary, selectedPartId = null, onSelectPart }: SystemFlowMapProps) {
  const incoming = incomingLinks(parts, links);
  const layout = layoutParts(parts, links, incoming);
  const byId = new Map(layout.nodes.map((node) => [node.part.id, node]));
  const visibleLinks = links.filter((link) => {
    if (link.from === link.to) return false;
    if (layout.baseId !== null && link.to === layout.baseId) return false;
    return byId.has(link.from) && byId.has(link.to);
  });
  const baseUsersCount = layout.baseId === null ? 0 : incoming.get(layout.baseId)?.size ?? 0;
  const summary = systemSummary && systemSummary.trim() !== '' ? systemSummary : defaultSummary(parts);

  return (
    <section aria-labelledby="arch-fit-heading" className="flex flex-col gap-3.5">
      <div>
        <h2 id="arch-fit-heading" className="m-0 text-[15px] leading-5 font-semibold tracking-[-0.015em] text-foreground">
          How it fits together
        </h2>
        <p className="mt-0.5 mb-0 text-[13px] leading-[18px] text-muted-foreground">
          The {parts.length} {parts.length === 1 ? 'part' : 'parts'} of this project and who talks to whom. Tap a part to look inside.
        </p>
      </div>

      <div className="overflow-hidden rounded-[var(--radius-lg)] border border-edge bg-card">
        <div className="relative overflow-x-auto py-5" style={CANVAS_BG}>
          <div className="pointer-events-none absolute top-3.5 right-[18px] z-10 hidden items-center gap-3.5 text-[11.5px] text-muted-foreground xl:flex">
            <span className="inline-flex items-center gap-1.5">
              <i aria-hidden="true" className="h-0.5 w-[18px] rounded-[2px] bg-foreground/30" />
              Uses
            </span>
            <span className="inline-flex items-center gap-1.5">
              <i aria-hidden="true" className="h-0.5 w-[18px] rounded-[2px] bg-warning" />
              Busy link
            </span>
          </div>

          <div data-flow-layout="stage" className="relative mx-auto hidden xl:block" style={{ width: STAGE_W, height: layout.height }}>
            <svg
              className="pointer-events-none absolute inset-0"
              width={STAGE_W}
              height={layout.height}
              viewBox={`0 0 ${STAGE_W} ${layout.height}`}
              aria-hidden="true"
            >
              <defs>
                <marker id="arch-ah" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                  <path d="M1 1.5 L8.5 5 L1 8.5" fill="none" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ stroke: 'color-mix(in srgb, var(--foreground) 45%, transparent)' }} />
                </marker>
                <marker id="arch-ah-hot" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                  <path d="M1 1.5 L8.5 5 L1 8.5" fill="none" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ stroke: 'var(--warning)' }} />
                </marker>
              </defs>
              {visibleLinks.map((link) => {
                const from = byId.get(link.from)!;
                const to = byId.get(link.to)!;
                return (
                  <path
                    key={`${link.from}->${link.to}`}
                    d={curveBetween(from, to)}
                    fill="none"
                    stroke={link.busy ? 'var(--warning)' : 'color-mix(in srgb, var(--foreground) 30%, transparent)'}
                    strokeWidth={link.busy ? 2.25 : 1.75}
                    markerEnd={link.busy ? 'url(#arch-ah-hot)' : 'url(#arch-ah)'}
                  />
                );
              })}
            </svg>

            {layout.nodes.map((node) => (
              <PartNodeCard
                key={node.part.id}
                node={node}
                baseUsersCount={baseUsersCount}
                selected={selectedPartId === node.part.id}
                onSelect={() => onSelectPart(node.part.id)}
                className="absolute"
                style={{ left: node.x, top: node.y, width: node.width, minHeight: node.height }}
              />
            ))}
          </div>

          <div data-flow-layout="stack" className="xl:hidden">
            <StackedFlow
              orderedParts={layout.nodes}
              incoming={incoming}
              selectedPartId={selectedPartId}
              onSelectPart={onSelectPart}
            />
          </div>
        </div>

        <div className="flex flex-col items-start gap-2.5 border-t border-hairline px-5 py-3.5 md:flex-row md:items-center md:gap-4">
          <p className="m-0 max-w-3xl text-[13px] leading-5 text-muted-foreground">{summary}</p>
          <span className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border border-edge px-2.5 text-[11.5px] text-muted-foreground md:ml-auto">
            <Icon name="bot" size={14} />
            Shared with AI builders
          </span>
        </div>
      </div>
    </section>
  );
}
