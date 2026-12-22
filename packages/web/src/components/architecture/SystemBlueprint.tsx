import type { CSSProperties } from 'react';
import { cn } from '../../ui/cn';
import { Icon } from '../relay/Icon';
import { IMPORTS_LABEL, layoutStage, placePills, resolveBlueprintData, routeFlows, STAGE_W, type BlueprintFlow, type PlacedBand } from './blueprint-layout';
import { isDashedRole, NODE_TONE_STYLE, roleIconOf, StatusPill, type ArchitectureView, type BlueprintRole } from './tone';

const CANVAS_BG: CSSProperties = {
  backgroundColor: 'color-mix(in srgb, var(--background) 55%, var(--card))',
  backgroundImage: 'radial-gradient(var(--hairline) 1px, transparent 1.5px)',
  backgroundSize: '20px 20px',
  backgroundPosition: '10px 10px',
};
const DASHED_ROLE_STYLE: CSSProperties = { backgroundColor: 'color-mix(in srgb, var(--background) 70%, var(--card))', borderColor: 'color-mix(in srgb, var(--foreground) 18%, transparent)' };
const BUSY_PILL_STYLE: CSSProperties = { color: 'var(--warning)', backgroundColor: 'color-mix(in srgb, var(--warning) 13%, var(--card))', borderColor: 'color-mix(in srgb, var(--warning) 50%, transparent)' };
const EXTERNAL_PILL_STYLE: CSSProperties = { backgroundColor: 'color-mix(in srgb, var(--foreground) 5%, transparent)', color: 'var(--muted-foreground)' };

function BlueprintLegend({ importsOnly, className }: { readonly importsOnly: boolean; readonly className?: string }) {
  return (
    <div aria-hidden="true" className={cn('flex gap-1.5 text-[11.5px] text-muted-foreground', className)}>
      <span className="inline-flex items-center gap-2 whitespace-nowrap"><i className="h-0 w-5 border-t-2 border-foreground/30" />{importsOnly ? IMPORTS_LABEL : 'How parts connect'}</span>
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

/** A connection's label. One only the AI review claims is marked: spelled out where there is room, a "?" on the diagram's lines. */
function FlowPill({ flow, compact = false }: { readonly flow: BlueprintFlow; readonly compact?: boolean }) {
  return (
    <span data-flow-pill={flow.id} className="inline-flex h-[22px] max-w-full items-center gap-1 rounded-full border border-raised-edge bg-secondary px-[9px] text-[11.5px] leading-5 whitespace-nowrap text-foreground" style={flow.busy ? BUSY_PILL_STYLE : undefined}>
      <span className="min-w-0 truncate">{flow.label}</span>
      {!flow.confirmed && compact && <span aria-hidden="true" className="shrink-0 font-semibold text-muted-foreground">?</span>}
      {!flow.confirmed && <span className={compact ? 'sr-only' : 'shrink-0 text-muted-foreground'}> (unconfirmed)</span>}
    </span>
  );
}

const nameOf = (roles: readonly BlueprintRole[], id: string): string => roles.find((role) => role.id === id)?.name ?? id;

/** A connection drawn between two stacked cards, its arrow pointing at the part it goes to. */
function VerticalFlow({ flow, down, roles, stem }: { readonly flow: BlueprintFlow; readonly down: boolean; readonly roles: readonly BlueprintRole[]; readonly stem: 'h-2.5' | 'h-3' }) {
  const bar = <i aria-hidden="true" className={cn(stem, 'w-0.5 rounded-full', flow.busy ? 'bg-warning' : 'bg-foreground/30')} />;
  const head = <Icon name="arrow-up" size={14} className={cn(down ? '-mt-1 rotate-180' : '-mb-1', flow.busy ? 'text-warning' : 'text-muted-foreground')} />;
  return (
    <div data-inline-flow={flow.id} className="flex min-w-0 flex-col items-center">
      {!down && head}
      {bar}
      <span className="sr-only">{`${nameOf(roles, flow.fromRoleId)} to ${nameOf(roles, flow.toRoleId)}: `}</span>
      <FlowPill flow={flow} />
      {bar}
      {down && head}
    </div>
  );
}

/** Connections the drawing has no room to label, spelled out so none is hidden. */
function ConnectionList({ flows, roles, className }: { readonly flows: readonly BlueprintFlow[]; readonly roles: readonly BlueprintRole[]; readonly className?: string }) {
  if (flows.length === 0) return null;
  return (
    <div data-blueprint-connections className={cn('flex flex-col gap-1.5', className)}>
      <span className="relay-overline text-muted-foreground">Other connections</span>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {flows.map((flow) => (
          <li key={flow.id} className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <span className="text-foreground">{nameOf(roles, flow.fromRoleId)}</span>
            <Icon name="arrow-right" size={14} />
            <span className="text-foreground">{nameOf(roles, flow.toRoleId)}</span>
            <FlowPill flow={flow} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The narrow layout: bands stacked, an arrow between directly neighbouring cards and every other connection listed below. */
function StackedBlueprint({ bands, roles, flows, selectedRoleId, onSelectRole }: {
  readonly bands: readonly PlacedBand[];
  readonly roles: readonly BlueprintRole[];
  readonly flows: readonly BlueprintFlow[];
  readonly selectedRoleId: string | null | undefined;
  readonly onSelectRole: (roleId: string) => void;
}) {
  // Only the cards directly above and below a connector can be what it connects.
  const between = (above: BlueprintRole | undefined, below: BlueprintRole | undefined) => {
    const flow = above && below && flows.find((f) => (f.fromRoleId === above.id && f.toRoleId === below.id) || (f.fromRoleId === below.id && f.toRoleId === above.id));
    return flow && { flow, down: flow.fromRoleId === above.id };
  };
  const rows = bands.map((band, bandIdx) => ({
    band,
    intra: band.roles.map((role, idx) => between(band.roles[idx - 1], role)),
    inter: between(band.roles.at(-1), bands[bandIdx + 1]?.roles[0]),
    last: bandIdx === bands.length - 1,
  }));
  const drawn = new Set(rows.flatMap((row) => [...row.intra, row.inter].map((link) => link?.flow)));
  return (
    <div className="flex flex-col px-3 sm:px-4">
      {rows.map(({ band, intra, inter, last }) => (
        <div key={band.tier.id} className="flex flex-col">
          <div data-blueprint-tier={band.tier.id} className="flex flex-col rounded-[12px] border border-edge bg-foreground/[0.025] p-3">
            <div className="mx-0.5 mb-2.5 flex flex-wrap items-baseline gap-2">
              <span className="relay-overline text-muted-foreground">{band.tier.label}</span>
              {band.tier.subtitle && <span className="text-xs text-foreground/42">{band.tier.subtitle}</span>}
            </div>
            {band.roles.map((role, roleIdx) => {
              const link = intra[roleIdx];
              return (
                <div key={role.id} className={cn('flex min-w-0 flex-col', roleIdx > 0 && !link && 'mt-2.5')}>
                  {link && <VerticalFlow {...link} roles={roles} stem="h-2.5" />}
                  <RoleCard role={role} compact={false} selected={selectedRoleId === role.id} onSelect={() => onSelectRole(role.id)} className="w-full" />
                </div>
              );
            })}
          </div>
          {!last && (inter ? <VerticalFlow {...inter} roles={roles} stem="h-3" /> : <div aria-hidden="true" className="h-3" />)}
        </div>
      ))}
      <ConnectionList flows={flows.filter((flow) => !drawn.has(flow))} roles={roles} className="mt-4" />
    </div>
  );
}

function defaultSummary(roles: readonly BlueprintRole[], connected: boolean): string {
  const names = roles.slice(0, 3).map((r) => r.name);
  if (names.length === 0) return 'Relay maps how the parts of a project connect.';
  if (names.length === 1) return `${names[0]} is this project's one part. Tap it to look inside.`;
  if (!connected) return `This project has ${roles.length} parts. Tap any part to look inside.`;
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} work together across ${roles.length} parts. Tap any part to look inside.`;
}

/** The parts diagram: horizontal bands of part cards with labelled connections, stacked on narrow screens. */
export function SystemBlueprint({ view, selectedRoleId = null, onSelectRole }: {
  readonly view: ArchitectureView;
  readonly selectedRoleId?: string | null;
  readonly onSelectRole: (roleId: string) => void;
}) {
  const { tiers, roles, flows } = resolveBlueprintData(view);
  const layout = layoutStage(tiers, roles, flows);
  const ids = new Set(roles.map((r) => r.id));
  const visibleFlows = flows.filter((f) => f.fromRoleId !== f.toRoleId && ids.has(f.fromRoleId) && ids.has(f.toRoleId));
  const legendInBand = layout.bands[0]?.roles.length === 1;
  const importsOnly = visibleFlows.length > 0 && visibleFlows.every((f) => f.label === IMPORTS_LABEL);
  const curves = routeFlows(visibleFlows, layout.roles, layout.bands);
  const pills = placePills(curves, layout.roles);
  const labelled = new Set(pills.map((pill) => pill.flow));
  const summary = view.systemSummary && view.systemSummary.trim() !== '' ? view.systemSummary : defaultSummary(roles, visibleFlows.length > 0);

  return (
    <section id="arch-blueprint" aria-labelledby="arch-blueprint-heading" className="flex scroll-mt-4 flex-col gap-3.5 tabular-nums">
      <div>
        <h2 id="arch-blueprint-heading" className="m-0 text-[15px] leading-5 font-semibold tracking-[-0.015em] text-foreground">How the parts fit together</h2>
        <p className="mt-0.5 mb-0 text-[13px] leading-[18px] text-muted-foreground">What each part of your project is in charge of. Tap a part to look inside.</p>
      </div>
      <div className="overflow-hidden rounded-[var(--radius-lg)] border border-edge bg-card">
        <div className="overflow-x-auto pt-5 pb-6" style={CANVAS_BG}>
          {!legendInBand && <div className="mx-auto mb-3 hidden justify-end xl:flex" style={{ width: STAGE_W }}><BlueprintLegend importsOnly={importsOnly} className="flex-row gap-4" /></div>}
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
                {idx === 0 && legendInBand && <BlueprintLegend importsOnly={importsOnly} className="absolute top-4 right-4 flex-col" />}
              </div>
            ))}
            {layout.roles.map((node) => (
              <RoleCard key={node.role.id} role={node.role} compact={node.compact} selected={selectedRoleId === node.role.id} onSelect={() => onSelectRole(node.role.id)} className="absolute z-[2]" style={{ left: node.x, top: node.y, width: node.width, height: node.height }} />
            ))}
            {pills.map(({ flow, x, y, width }) => (
              <div key={flow.id} className="pointer-events-none absolute z-[3] flex w-max -translate-x-1/2 -translate-y-1/2" style={{ left: x, top: y, maxWidth: width }}><FlowPill flow={flow} compact /></div>
            ))}
          </div>
          <div data-blueprint-unplaced className="mx-auto hidden xl:block" style={{ width: STAGE_W }}>
            <ConnectionList flows={visibleFlows.filter((flow) => !labelled.has(flow))} roles={roles} className="mt-4" />
          </div>
          <div data-blueprint-layout="stack" className="xl:hidden">
            <StackedBlueprint bands={layout.bands} roles={roles} flows={visibleFlows} selectedRoleId={selectedRoleId} onSelectRole={onSelectRole} />
          </div>
        </div>
        <div className="border-t border-hairline px-5 py-3.5">
          <p className="m-0 max-w-3xl text-[13px] leading-5 text-muted-foreground">{summary}</p>
          {visibleFlows.some((flow) => !flow.confirmed) && (
            <p data-unconfirmed-note className="mt-1.5 mb-0 max-w-3xl text-xs leading-[18px] text-muted-foreground">
              <span className="max-xl:hidden">“?” marks an unconfirmed connection: </span><span className="xl:hidden">Unconfirmed connections: </span>
              the AI review described it, but Relay found no import between those parts.
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
