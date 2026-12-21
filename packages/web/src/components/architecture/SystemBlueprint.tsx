import type { CSSProperties } from 'react';
import { cn } from '../../ui/cn';
import { Icon, type IconName } from '../relay/Icon';
import { NODE_TONE_STYLE, partIconOf, StatusPill, type ArchitectureLink, type ArchitecturePart, type ArchitectureView } from './tone';

type BlueprintTier = NonNullable<ArchitectureView['tiers']>[number];
type BlueprintRole = NonNullable<ArchitectureView['roles']>[number];
type BlueprintFlow = NonNullable<ArchitectureView['flows']>[number];
interface PlacedBand { readonly tier: BlueprintTier; readonly y: number; readonly height: number; readonly roles: readonly BlueprintRole[] }
interface PlacedRole { readonly role: BlueprintRole; readonly bandIndex: number; readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly compact: boolean }
interface PlacedPill { readonly flow: BlueprintFlow; readonly x: number; readonly y: number }

const STAGE_W = 920;
const BAND_PAD_Y = 14;
const BAND_GAP = 56;
const CONTENT_LEFT = 167;
const CONTENT_W = 736;
const CARD_H = 136;
const SEC_H = 104;
const ROW_GAP = 14;
const PILL_H = 24;

const CANVAS_BG: CSSProperties = {
  backgroundColor: 'color-mix(in srgb, var(--background) 55%, var(--card))',
  backgroundImage: 'radial-gradient(var(--hairline) 1px, transparent 1.5px)',
  backgroundSize: '20px 20px',
  backgroundPosition: '10px 10px',
};
const DASHED_ROLE_STYLE: CSSProperties = { backgroundColor: 'color-mix(in srgb, var(--background) 70%, var(--card))', borderColor: 'color-mix(in srgb, var(--foreground) 18%, transparent)' };
const BUSY_PILL_STYLE: CSSProperties = { color: 'var(--warning)', backgroundColor: 'color-mix(in srgb, var(--warning) 13%, var(--card))', borderColor: 'color-mix(in srgb, var(--warning) 50%, transparent)' };
const EXTERNAL_PILL_STYLE: CSSProperties = { backgroundColor: 'color-mix(in srgb, var(--foreground) 5%, transparent)', color: 'var(--muted-foreground)' };

const FALLBACK_TIERS: readonly (BlueprintTier & { readonly test: RegExp })[] = [
  { id: 'client', order: 1, label: 'Client', subtitle: 'Browser & app', test: /web|ui|front|client|app|mobile/i },
  { id: 'service', order: 2, label: 'Control & services', subtitle: 'APIs & host', test: /server|api|host|gateway|auth|proxy/i },
  { id: 'core', order: 3, label: 'Core execution', subtitle: 'Main logic & workers', test: /engine|core|worker|runtime|pipeline/i },
  { id: 'foundation', order: 4, label: 'Storage & shared', subtitle: 'On disk · used by all', test: /storage|db|data|sql|contract|shared|types|root/i },
];
const EXTRA_ROLE_ICONS: readonly (readonly [RegExp, IconName])[] = [
  [/docker|sidecar|container|infra/i, 'container'],
  [/ai|runner|agent|claude|codex|cli|model/i, 'terminal'],
  [/blob|sqlite|postgres|redis|database|storage/i, 'database'],
  [/auth|shield|security/i, 'shield'],
  [/mcp|plug|external|webhook/i, 'plug'],
];

const isDashedRole = (role: BlueprintRole): boolean => role.optional || role.kind === 'external';
const hasFlowBetween = (flows: readonly BlueprintFlow[], a: string, b: string): boolean =>
  flows.some((f) => (f.fromRoleId === a && f.toRoleId === b) || (f.fromRoleId === b && f.toRoleId === a));
const roleIconOf = (role: BlueprintRole): IconName => {
  const key = `${role.id} ${role.name}`;
  return EXTRA_ROLE_ICONS.find(([pattern]) => pattern.test(key))?.[1] ?? partIconOf({ id: role.id, name: role.name });
};

function synthesizeFromParts(parts: readonly ArchitecturePart[], links: readonly ArchitectureLink[]) {
  const tierMap = new Map<string, BlueprintTier>();
  const roles: BlueprintRole[] = parts.map((part) => {
    const matched = FALLBACK_TIERS.find((t) => t.test.test(`${part.id} ${part.path} ${part.name}`)) ?? FALLBACK_TIERS[2]!;
    tierMap.set(matched.id, { id: matched.id, order: matched.order, label: matched.label, subtitle: matched.subtitle });
    const shared = /contract|shared|common|types/i.test(`${part.id} ${part.path}`);
    return {
      id: part.id, tierId: matched.id, kind: shared ? 'shared' : 'internal', optional: false,
      name: part.name, summary: part.summary, paths: [part.path], owns: [], staysOutOf: [],
      flowSteps: [], patternIds: [], troubleCount: part.troubleCount, watchCount: part.watchCount,
      tone: part.tone, statusLabel: part.statusLabel, partId: part.id,
    };
  });
  const roleById = new Map(roles.map((r) => [r.id, r]));
  const flows: BlueprintFlow[] = links
    .filter((l) => l.from !== l.to && roleById.has(l.from) && roleById.has(l.to))
    .map((l) => {
      const target = roleById.get(l.to)!;
      const label = target.kind === 'shared' ? `Shared types (${l.count})` : `${l.count} ${l.count === 1 ? 'link' : 'links'}`;
      return { id: `${l.from}->${l.to}`, fromRoleId: l.from, toRoleId: l.to, label, busy: l.busy, dashed: target.kind === 'shared', count: l.count };
    });
  return { tiers: [...tierMap.values()].sort((a, b) => a.order - b.order), roles, flows };
}

function resolveBlueprintData(view: ArchitectureView) {
  if (view.tiers && view.tiers.length > 0 && view.roles && view.roles.length > 0) {
    return { tiers: [...view.tiers].sort((a, b) => a.order - b.order), roles: view.roles, flows: view.flows ?? [] };
  }
  return synthesizeFromParts(view.parts, view.links);
}

function placeBandRoles(bandRoles: readonly BlueprintRole[], bandIndex: number, startY: number, flows: readonly BlueprintFlow[]): PlacedRole[] {
  if (bandRoles.length === 1) {
    return [{ role: bandRoles[0]!, bandIndex, x: CONTENT_LEFT, y: startY + BAND_PAD_Y, width: 352, height: CARD_H, compact: false }];
  }
  if (bandRoles.length === 2 && isDashedRole(bandRoles[1]!) && hasFlowBetween(flows, bandRoles[0]!.id, bandRoles[1]!.id)) {
    return [
      { role: bandRoles[0]!, bandIndex, x: CONTENT_LEFT, y: startY + BAND_PAD_Y, width: 352, height: CARD_H, compact: false },
      { role: bandRoles[1]!, bandIndex, x: 666, y: startY + BAND_PAD_Y + Math.round((CARD_H - SEC_H) / 2), width: 237, height: SEC_H, compact: true },
    ];
  }
  if (bandRoles.length === 2) {
    const gap = hasFlowBetween(flows, bandRoles[0]!.id, bandRoles[1]!.id) ? 140 : 32;
    const width = Math.floor((CONTENT_W - gap) / 2);
    return [
      { role: bandRoles[0]!, bandIndex, x: CONTENT_LEFT, y: startY + BAND_PAD_Y, width, height: CARD_H, compact: false },
      { role: bandRoles[1]!, bandIndex, x: CONTENT_LEFT + width + gap, y: startY + BAND_PAD_Y, width, height: CARD_H, compact: false },
    ];
  }
  const cols = Math.min(3, bandRoles.length);
  const gap = 16;
  const width = Math.floor((CONTENT_W - gap * (cols - 1)) / cols);
  return bandRoles.map((role, i) => ({
    role, bandIndex, x: CONTENT_LEFT + (i % cols) * (width + gap),
    y: startY + BAND_PAD_Y + Math.floor(i / cols) * (CARD_H + ROW_GAP), width, height: CARD_H, compact: cols >= 3,
  }));
}

function layoutStage(tiers: readonly BlueprintTier[], roles: readonly BlueprintRole[], flows: readonly BlueprintFlow[]) {
  const usedTierIds = new Set<string>();
  const orderedTiers = tiers.filter((tier) => {
    const used = roles.some((r) => r.tierId === tier.id);
    if (used) usedTierIds.add(tier.id);
    return used;
  });
  const orphans = roles.filter((r) => !usedTierIds.has(r.tierId));
  if (orphans.length > 0 && orderedTiers.length === 0) orderedTiers.push({ id: 'roles', order: 1, label: 'Roles', subtitle: 'Project parts' });

  const placedBands: PlacedBand[] = [];
  const placedRoles: PlacedRole[] = [];
  let y = 0;
  for (let bandIndex = 0; bandIndex < orderedTiers.length; bandIndex += 1) {
    const tier = orderedTiers[bandIndex]!;
    const bandRoles = [...roles.filter((r) => r.tierId === tier.id), ...(bandIndex === orderedTiers.length - 1 ? orphans : [])];
    const nodes = placeBandRoles(bandRoles, bandIndex, y, flows);
    placedRoles.push(...nodes);
    const maxBottom = Math.max(y + CARD_H + BAND_PAD_Y, ...nodes.map((n) => n.y + n.height));
    const height = maxBottom - y + BAND_PAD_Y;
    placedBands.push({ tier, y, height, roles: bandRoles });
    y += height + (bandIndex < orderedTiers.length - 1 ? BAND_GAP : 0);
  }
  return { height: Math.max(y, 164), bands: placedBands, roles: placedRoles };
}

function connectorFor(from: PlacedRole, to: PlacedRole, bands: readonly PlacedBand[]) {
  if (from.bandIndex === to.bandIndex) {
    const right = to.x > from.x;
    const x1 = right ? from.x + from.width : from.x;
    const x2 = right ? to.x - 3 : to.x + to.width + 3;
    const y1 = from.y + from.height / 2;
    const y2 = to.y + to.height / 2;
    const dx = (x2 - x1) * 0.4;
    return { d: `M${x1} ${y1} C${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`, pillX: (x1 + x2) / 2, pillY: (y1 + y2) / 2 };
  }
  const down = from.bandIndex < to.bandIndex;
  const x1 = from.x + from.width / 2;
  const y1 = down ? from.y + from.height : from.y;
  const x2 = to.x + to.width / 2;
  const y2 = down ? to.y - 3 : to.y + to.height + 3;
  const gapBand = bands[down ? from.bandIndex : to.bandIndex]!;
  const cY = (y1 + y2) / 2;
  return { d: `M${x1} ${y1} C${x1} ${cY}, ${x2} ${cY}, ${x2} ${y2}`, pillX: (x1 + x2) / 2, pillY: gapBand.y + gapBand.height + BAND_GAP / 2 };
}

function resolvePills(candidates: readonly { readonly flow: BlueprintFlow; readonly x: number; readonly y: number; readonly skip: boolean }[]): PlacedPill[] {
  const boxes: { x1: number; y1: number; x2: number; y2: number }[] = [];
  const placed: PlacedPill[] = [];
  for (const cand of candidates) {
    if (cand.skip || !cand.flow.label.trim()) continue;
    const halfW = Math.min(180, Math.max(48, Math.round(cand.flow.label.length * 3.3 + 12)));
    const minX = CONTENT_LEFT + halfW;
    const maxX = CONTENT_LEFT + CONTENT_W - halfW;
    const base = Math.min(maxX, Math.max(minX, cand.x));
    for (const shift of [0, 120, -120, 220, -220]) {
      const tx = Math.min(maxX, Math.max(minX, base + shift));
      const box = { x1: tx - halfW - 4, y1: cand.y - PILL_H / 2 - 2, x2: tx + halfW + 4, y2: cand.y + PILL_H / 2 + 2 };
      if (!boxes.some((b) => box.x1 < b.x2 && box.x2 > b.x1 && box.y1 < b.y2 && box.y2 > b.y1)) {
        boxes.push(box);
        placed.push({ flow: cand.flow, x: Math.round(tx), y: Math.round(cand.y) });
        break;
      }
    }
  }
  return placed;
}

function BlueprintLegend({ className }: { readonly className?: string }) {
  return (
    <div aria-hidden="true" className={cn('flex gap-1.5 text-[11.5px] text-muted-foreground', className)}>
      <span className="inline-flex items-center gap-2 whitespace-nowrap"><i className="h-0 w-5 border-t-2 border-foreground/30" />Data flow</span>
      <span className="inline-flex items-center gap-2 whitespace-nowrap"><i className="h-0 w-5 border-t-2 border-warning" />Busy link</span>
      <span className="inline-flex items-center gap-2 whitespace-nowrap"><i className="h-0 w-5 border-t-2 border-dashed border-foreground/30" />Optional or shared</span>
    </div>
  );
}

function RoleCard({ role, compact, selected, onSelect, className, style }: {
  readonly role: BlueprintRole;
  readonly compact: boolean;
  readonly selected: boolean;
  readonly onSelect: () => void;
  readonly className?: string;
  readonly style?: CSSProperties;
}) {
  const dashed = isDashedRole(role);
  const pathChip = role.paths[0] && role.kind !== 'external' ? role.paths[0] : null;
  return (
    <button
      type="button"
      data-role-node={role.id}
      aria-pressed={selected}
      onClick={onSelect}
      className={cn(
        'flex cursor-pointer items-start gap-3 rounded-[12px] border border-raised-edge bg-card text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary',
        compact ? 'p-3' : 'p-3.5',
        dashed ? 'border-dashed shadow-none hover:border-foreground/30' : 'shadow-[0_6px_18px_rgb(0_0_0/30%)] hover:border-foreground/24',
        selected && 'ring-2 ring-primary/60',
        className,
      )}
      style={{ ...(dashed ? DASHED_ROLE_STYLE : NODE_TONE_STYLE[role.tone]), ...style }}
    >
      <span className={cn('grid shrink-0 place-items-center border border-edge bg-secondary text-foreground', compact ? 'size-[30px] rounded-[8px]' : 'size-9 rounded-[9px]')}>
        <Icon name={roleIconOf(role)} size={compact ? 16 : 18} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col self-stretch">
        <b className="truncate text-[14px] leading-5 font-semibold text-foreground">{role.name}</b>
        <span className="mt-0.5 line-clamp-2 text-[12.5px] leading-[18px] text-muted-foreground">{role.summary}</span>
        <span className="mt-auto flex flex-wrap items-center gap-2 pt-2">
          {pathChip && <span className="max-w-full truncate rounded-[5px] border border-edge bg-foreground/[0.04] px-1.5 font-mono text-[11px] leading-4 text-muted-foreground">{pathChip}</span>}
          {dashed && role.tone === 'calm' ? (
            <span className="inline-flex h-[22px] shrink-0 items-center gap-1.5 rounded-full px-[9px] text-[11.5px] font-medium whitespace-nowrap" style={EXTERNAL_PILL_STYLE}>
              <span aria-hidden="true" className="size-1.5 rounded-full bg-foreground/40" />{role.statusLabel}
            </span>
          ) : (
            <StatusPill tone={role.tone} label={role.statusLabel} />
          )}
        </span>
      </span>
    </button>
  );
}

const FlowPill = ({ flow }: { readonly flow: BlueprintFlow }) => (
  <span data-flow-pill={flow.id} className="inline-flex h-[22px] items-center rounded-full border border-raised-edge bg-secondary px-[9px] text-[11.5px] whitespace-nowrap text-foreground" style={flow.busy ? BUSY_PILL_STYLE : undefined}>
    {flow.label}
  </span>
);

function VerticalFlow({ flow, stem }: { readonly flow: BlueprintFlow; readonly stem: 'h-2.5' | 'h-3' }) {
  const bar = cn(stem, 'w-0.5 rounded-full', flow.busy ? 'bg-warning' : 'bg-foreground/30');
  return (
    <div className="flex flex-col items-center">
      <i aria-hidden="true" className={bar} />
      <FlowPill flow={flow} />
      <i aria-hidden="true" className={bar} />
    </div>
  );
}

function StackedBlueprint({ bands, flows, selectedRoleId, onSelectRole }: {
  readonly bands: readonly PlacedBand[];
  readonly flows: readonly BlueprintFlow[];
  readonly selectedRoleId: string | null | undefined;
  readonly onSelectRole: (roleId: string) => void;
}) {
  return (
    <div className="flex flex-col px-3 sm:px-4">
      {bands.map((band, bandIdx) => {
        const nextBand = bands[bandIdx + 1];
        const nextIds = new Set(nextBand?.roles.map((r) => r.id) ?? []);
        const bandIds = new Set(band.roles.map((r) => r.id));
        const interFlow = flows.find((f) => (bandIds.has(f.fromRoleId) && nextIds.has(f.toRoleId)) || (nextIds.has(f.fromRoleId) && bandIds.has(f.toRoleId)));
        return (
          <div key={band.tier.id} className="flex flex-col">
            <div data-blueprint-tier={band.tier.id} className="flex flex-col rounded-[12px] border border-edge bg-foreground/[0.025] p-3">
              <div className="mx-0.5 mb-2.5 flex flex-wrap items-baseline gap-2">
                <span className="relay-overline text-muted-foreground">{band.tier.label}</span>
                {band.tier.subtitle && <span className="text-xs text-foreground/42">{band.tier.subtitle}</span>}
              </div>
              {band.roles.map((role, roleIdx) => {
                const prev = band.roles[roleIdx - 1];
                const intra = prev ? flows.find((f) => (f.fromRoleId === prev.id && f.toRoleId === role.id) || (f.fromRoleId === role.id && f.toRoleId === prev.id)) : undefined;
                return (
                  <div key={role.id} className={cn('flex flex-col', roleIdx > 0 && !intra && 'mt-2.5')}>
                    {intra && <VerticalFlow flow={intra} stem="h-2.5" />}
                    <RoleCard role={role} compact={false} selected={selectedRoleId === role.id} onSelect={() => onSelectRole(role.id)} className="w-full" />
                  </div>
                );
              })}
            </div>
            {nextBand && (interFlow ? <VerticalFlow flow={interFlow} stem="h-3" /> : <div className="flex justify-center" aria-hidden="true"><i className="h-5 border-l-2 border-dashed border-foreground/25" /></div>)}
          </div>
        );
      })}
    </div>
  );
}

function defaultSummary(roles: readonly BlueprintRole[]): string {
  const names = roles.slice(0, 3).map((r) => r.name);
  if (names.length === 0) return 'Relay maps how project roles connect and what crosses each boundary.';
  if (names.length === 1) return `${names[0]} owns this project. Tap the role to look inside.`;
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} work together across ${roles.length} roles. Tap any role to look inside.`;
}

/** Tiered System Blueprint diagram: horizontal tier bands, solid/dashed role cards, non-overlapping flow pills, and vertical stack fallback. */
export function SystemBlueprint({ view, selectedRoleId = null, onSelectRole }: {
  readonly view: ArchitectureView;
  readonly selectedRoleId?: string | null;
  readonly onSelectRole: (roleId: string) => void;
}) {
  const { tiers, roles, flows } = resolveBlueprintData(view);
  const layout = layoutStage(tiers, roles, flows);
  const roleById = new Map(layout.roles.map((r) => [r.role.id, r]));
  const visibleFlows = flows.filter((f) => f.fromRoleId !== f.toRoleId && roleById.has(f.fromRoleId) && roleById.has(f.toRoleId));
  const legendInBand = layout.bands[0]?.roles.length === 1;
  const curves = visibleFlows.map((flow) => {
    const from = roleById.get(flow.fromRoleId)!;
    const to = roleById.get(flow.toRoleId)!;
    const dashed = Boolean(flow.dashed || isDashedRole(to.role) || to.role.kind === 'shared');
    return { flow, dashed, ...connectorFor(from, to, layout.bands), skip: Math.abs(from.bandIndex - to.bandIndex) > 1 };
  });
  const pills = resolvePills(curves.map((c) => ({ flow: c.flow, x: c.pillX, y: c.pillY, skip: c.skip })));
  const summary = view.systemSummary && view.systemSummary.trim() !== '' ? view.systemSummary : defaultSummary(roles);

  return (
    <section id="arch-blueprint" aria-labelledby="arch-blueprint-heading" className="flex scroll-mt-4 flex-col gap-3.5 tabular-nums">
      <div>
        <h2 id="arch-blueprint-heading" className="m-0 text-[15px] leading-5 font-semibold tracking-[-0.015em] text-foreground">System blueprint — roles &amp; responsibilities</h2>
        <p className="mt-0.5 mb-0 text-[13px] leading-[18px] text-muted-foreground">What each part of this project is in charge of, and what crosses between them. Tap a role to look inside.</p>
      </div>
      <div className="overflow-hidden rounded-[var(--radius-lg)] border border-edge bg-card">
        <div className="overflow-x-auto pt-5 pb-6" style={CANVAS_BG}>
          {!legendInBand && <div className="mx-auto mb-3 hidden justify-end xl:flex" style={{ width: STAGE_W }}><BlueprintLegend className="flex-row gap-4" /></div>}
          <div data-blueprint-layout="stage" className="relative mx-auto hidden xl:block" style={{ width: STAGE_W, height: layout.height }}>
            <svg className="pointer-events-none absolute inset-0 z-[1]" width={STAGE_W} height={layout.height} viewBox={`0 0 ${STAGE_W} ${layout.height}`} aria-hidden="true">
              <defs>
                <marker id="arch-bp-ah" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1 1.5 L8.5 5 L1 8.5" fill="none" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ stroke: 'var(--muted-foreground)' }} /></marker>
                <marker id="arch-bp-ahw" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1 1.5 L8.5 5 L1 8.5" fill="none" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ stroke: 'var(--warning)' }} /></marker>
              </defs>
              {curves.map(({ flow, d, dashed }) => (
                <path key={flow.id} d={d} fill="none" stroke={flow.busy ? 'var(--warning)' : 'color-mix(in srgb, var(--foreground) 32%, transparent)'} strokeWidth={flow.busy ? 2.25 : 1.75} strokeDasharray={dashed ? '5 5' : undefined} markerEnd={flow.busy ? 'url(#arch-bp-ahw)' : 'url(#arch-bp-ah)'} />
              ))}
            </svg>
            {layout.bands.map((band, idx) => (
              <div key={band.tier.id} data-blueprint-tier={band.tier.id} className="absolute left-0 w-full rounded-[12px] border border-edge bg-foreground/[0.025]" style={{ top: band.y, height: band.height }}>
                <div className="absolute top-4 left-4 w-[136px]">
                  <span className="relay-overline block text-muted-foreground">{band.tier.label}</span>
                  {band.tier.subtitle && <small className="mt-0.5 block text-xs leading-4 text-foreground/42">{band.tier.subtitle}</small>}
                </div>
                {idx === 0 && legendInBand && <BlueprintLegend className="absolute top-4 right-4 flex-col" />}
              </div>
            ))}
            {layout.roles.map((node) => (
              <RoleCard key={node.role.id} role={node.role} compact={node.compact} selected={selectedRoleId === node.role.id} onSelect={() => onSelectRole(node.role.id)} className="absolute z-[2]" style={{ left: node.x, top: node.y, width: node.width, height: node.height }} />
            ))}
            {pills.map(({ flow, x, y }) => (
              <div key={flow.id} className="pointer-events-none absolute z-[3] -translate-x-1/2 -translate-y-1/2" style={{ left: x, top: y }}><FlowPill flow={flow} /></div>
            ))}
          </div>
          <div data-blueprint-layout="stack" className="xl:hidden">
            <StackedBlueprint bands={layout.bands} flows={visibleFlows} selectedRoleId={selectedRoleId} onSelectRole={onSelectRole} />
          </div>
        </div>
        <div className="flex flex-col items-start gap-2.5 border-t border-hairline px-5 py-3.5 md:flex-row md:items-center md:gap-4">
          <p className="m-0 max-w-3xl text-[13px] leading-5 text-muted-foreground">{summary}</p>
          <span className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border border-edge px-2.5 text-[11.5px] text-muted-foreground md:ml-auto"><Icon name="bot" size={14} />Shared with AI builders</span>
        </div>
      </div>
    </section>
  );
}
