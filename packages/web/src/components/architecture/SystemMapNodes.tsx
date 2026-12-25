// A part on the System Map: the card React Flow draws.
import { Handle, Position, type Node, type NodeHandle, type NodeProps } from '@xyflow/react';
import { memo } from 'react';
import { cn } from '../../ui/cn';
import { Icon } from '../relay/Icon';
import type { Side } from './system-map-layout';
import { PartHealth, partStatusLabel, roleIconOf, type BlueprintRole } from './tone';

export interface PartNodeData extends Record<string, unknown> {
  readonly role: BlueprintRole;
  /** The tighter card drawn where the map area is narrow. */
  readonly compact: boolean;
  readonly selected: boolean;
  readonly onSelect: (id: string) => void;
}

/** The part's name, led by its icon. */
function CardHeading({ role, compact }: Pick<PartNodeData, 'role' | 'compact'>) {
  return (
    <span className="flex h-[18px] shrink-0 items-center gap-1.5">
      <Icon name={roleIconOf(role)} size={compact ? 14 : 16} className="shrink-0 text-muted-foreground" />
      <span className={cn('truncate font-semibold text-foreground', compact ? 'text-xs' : 'text-[13px]')}>{role.name}</span>
    </span>
  );
}

function PartCard({ role, compact, selected, onSelect }: PartNodeData) {
  const external = role.kind === 'external';
  return (
    <button
      type="button" data-role-node={role.id} data-external={external || undefined} data-compact={compact || undefined} aria-pressed={selected}
      aria-label={external ? `${role.name}, external` : `${role.name}, ${partStatusLabel(role)}`}
      onClick={() => onSelect(role.id)}
      className={cn(
        'flex size-full min-w-0 cursor-pointer flex-col items-stretch overflow-hidden rounded-lg border text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary',
        compact ? 'px-2.5 py-2' : 'px-3 py-2.5',
        external ? 'justify-center border-dashed border-hairline hover:bg-card' : 'justify-start border-edge bg-card hover:bg-secondary',
        selected && 'border-primary ring-3 ring-primary/25',
      )}
    >
      <CardHeading role={role} compact={compact} />
      {external ? (
        !compact && <span className="truncate pl-[22px] text-[11px] leading-4 text-muted-foreground">{role.summary}</span>
      ) : (
        <>
          <span data-summary className={cn('mt-0.5 line-clamp-2 text-muted-foreground', compact ? 'text-[11.5px] leading-[15px]' : 'text-xs leading-4')}>{role.summary}</span>
          <span className="mt-auto flex pt-1.5"><PartHealth role={role} /></span>
        </>
      )}
    </button>
  );
}

const POSITIONS: Readonly<Record<Side, Position>> = { top: Position.Top, bottom: Position.Bottom, left: Position.Left, right: Position.Right };
const SIDES = Object.keys(POSITIONS) as Side[];

/** Every node takes a line in or out on each side; declared so edges draw before anything is measured. */
export function declaredHandles(width: number, height: number): NodeHandle[] {
  const at: Readonly<Record<Side, readonly [number, number]>> = {
    top: [width / 2, 0], bottom: [width / 2, height], left: [0, height / 2], right: [width, height / 2],
  };
  return SIDES.flatMap((side) => (['source', 'target'] as const).map((type) => ({
    id: `${type}-${side}`, type, position: POSITIONS[side], x: at[side][0], y: at[side][1], width: 1, height: 1,
  })));
}

export const PartNode = memo(function PartNode({ data }: NodeProps<Node<PartNodeData, 'part'>>) {
  return (
    <>
      {SIDES.flatMap((side) => (['source', 'target'] as const).map((type) => (
        <Handle key={`${type}-${side}`} id={`${type}-${side}`} type={type} position={POSITIONS[side]} isConnectable={false} className="invisible" />
      )))}
      <PartCard {...data} />
    </>
  );
});
