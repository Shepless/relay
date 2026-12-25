// The System Map on a phone: the layers stacked top to bottom as plain cards, with the flow between neighbouring layers.
import { cn } from '../../ui/cn';
import { Icon } from '../relay/Icon';
import { tierGroups, type MapData, type MapFlow } from './system-map-data';
import { PartHealth, partStatusLabel, roleIconOf, type BlueprintRole } from './tone';

interface MobileLayerListProps {
  readonly data: MapData;
  readonly selectedId: string | null;
  readonly onSelect: (id: string) => void;
}

type Selection = Omit<MobileLayerListProps, 'data'>;

function LayerCard({ role, selectedId, onSelect }: Selection & { readonly role: BlueprintRole }) {
  const external = role.kind === 'external';
  const selected = role.id === selectedId;
  return (
    <button
      type="button" data-role-node={role.id} aria-pressed={selected}
      aria-label={external ? `${role.name}, external` : `${role.name}, ${partStatusLabel(role)}`} onClick={() => onSelect(role.id)}
      className={cn(
        'flex w-full min-w-0 cursor-pointer items-center gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary',
        external ? 'border-dashed border-hairline hover:bg-card' : 'border-edge bg-card hover:bg-secondary',
        selected && 'border-primary ring-3 ring-primary/25',
      )}
    >
      <span className="grid size-8 shrink-0 place-items-center rounded-md bg-foreground/6 text-muted-foreground">
        <Icon name={roleIconOf(role)} size={16} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-px">
        <span className="flex items-center justify-between gap-2">
          <b className="truncate text-sm leading-5 font-semibold text-foreground">{role.name}</b>
          <PartHealth role={role} />
        </span>
        <span className="line-clamp-2 text-[13px] leading-[18px] text-muted-foreground">{role.summary}</span>
      </span>
      <Icon name="chevron-right" size={14} className="shrink-0 text-muted-foreground" />
    </button>
  );
}

/** The one connection that stands for the step from a layer to the next: a downward one first. */
function hopBetween({ flows }: MapData, above: readonly BlueprintRole[], below: readonly BlueprintRole[]) {
  const upper = new Set(above.map((role) => role.id));
  const lower = new Set(below.map((role) => role.id));
  const down = (flow: MapFlow) => upper.has(flow.fromRoleId) && lower.has(flow.toRoleId);
  const between = flows.filter((flow) => down(flow) || (lower.has(flow.fromRoleId) && upper.has(flow.toRoleId)));
  const flow = between.find(down) ?? between[0];
  return flow && { label: flow.label, arrow: down(flow) ? '↓' : '↑' };
}

function Layer({ label, subtitle, roles, className, ...selection }: Selection & {
  readonly label: string; readonly subtitle: string; readonly roles: readonly BlueprintRole[]; readonly className?: string;
}) {
  return (
    <section aria-label={label} className={cn('flex flex-col gap-2 rounded-lg p-3', className)}>
      <header className="flex items-baseline justify-between gap-2 px-0.5">
        <h3 className="m-0 text-sm font-semibold text-foreground">{label}</h3>
        <span className="truncate text-xs text-muted-foreground">{subtitle}</span>
      </header>
      {roles.map((role) => <LayerCard key={role.id} role={role} {...selection} />)}
    </section>
  );
}

export function MobileLayerList({ data, ...selection }: MobileLayerListProps) {
  // The diagram moves hubs to the middle of a row; a list reads best in the map's own order.
  const groups = tierGroups(data).map(({ tier, roles }) => {
    const ids = new Set(roles.map((role) => role.id));
    return { tier, roles: data.roles.filter((role) => ids.has(role.id)) };
  });
  const external = data.roles.filter((role) => role.kind === 'external');
  return (
    <div data-map-layers className="flex flex-col">
      <div className="flex flex-col px-4 pb-3">
        {groups.map(({ tier, roles }, index) => {
          // Common modules are used from everywhere, so no one connection stands for the step into them.
          const common = roles.every((role) => role.kind === 'shared');
          const hop = index > 0 && !common ? hopBetween(data, groups[index - 1]!.roles, roles) : undefined;
          return (
            <div key={tier.id} className={cn('flex flex-col', index > 0 && !hop && 'mt-3')}>
              {hop && (
                <p data-map-hop className="m-0 flex min-h-8 items-center gap-3 py-1 pl-5 text-xs text-muted-foreground">
                  <span aria-hidden className="text-lg">{hop.arrow}</span>
                  {hop.label}
                </p>
              )}
              <Layer label={tier.label} subtitle={tier.subtitle} roles={roles} className="bg-foreground/[0.035]" {...selection} />
            </div>
          );
        })}
        {external.length > 0 && <Layer label="External services" subtitle="Outside this project" roles={external} className="mt-4 border border-dashed border-hairline" {...selection} />}
      </div>
    </div>
  );
}
