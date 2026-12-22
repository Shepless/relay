// A part on the System Map: the card React Flow draws on desktop and the phone's stacked column reuses.
import { Handle, Position, type Node, type NodeHandle, type NodeProps } from '@xyflow/react';
import { memo } from 'react';
import { cn } from '../../ui/cn';
import { Icon } from '../relay/Icon';
import { MAX_NODE_CHIPS, type Side } from './system-map-layout';
import { roleIconOf, StatusPill, type BlueprintRole } from './tone';

export interface PartNodeData extends Record<string, unknown> {
  readonly role: BlueprintRole;
  readonly subModules: boolean;
  /** Foundations and externals are one line tall: no summary or sub-module chips. */
  readonly short: boolean;
  readonly selected: boolean;
  readonly onSelect: (id: string) => void;
}

function PartStatus({ role }: { readonly role: BlueprintRole }) {
  if (role.kind === 'external') return null;
  if (role.tone !== 'calm') return <StatusPill tone={role.tone} label={role.statusLabel} className="h-5!" />;
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
      <span aria-hidden="true" className="size-1.5 rounded-full bg-success" />{role.statusLabel}
    </span>
  );
}

function SubModuleChips({ role }: { readonly role: BlueprintRole }) {
  return (
    <span data-sub-modules className="mt-2 grid w-full grid-cols-2 gap-1.5">
      {(role.subModules ?? []).slice(0, MAX_NODE_CHIPS).map((sub) => (
        <span key={sub.name} className="flex h-[26px] min-w-0 items-center justify-between gap-1 rounded-sm bg-foreground/5 px-2 text-xs">
          <span className="truncate">{sub.name}</span>
          <span className="text-[11px] text-muted-foreground tabular-nums">{sub.fileCount}</span>
        </span>
      ))}
    </span>
  );
}

export function PartCard({ role, subModules, short, selected, onSelect, className }: PartNodeData & { readonly className?: string }) {
  const external = role.kind === 'external';
  const path = role.paths[0] ?? (external ? role.summary : '');
  return (
    <button
      type="button" data-role-node={role.id} data-external={external || undefined} aria-pressed={selected}
      aria-label={external ? `${role.name}, external` : `${role.name}, ${role.statusLabel}`}
      onClick={() => onSelect(role.id)}
      className={cn(
        'flex size-full min-w-0 cursor-pointer flex-col items-stretch justify-start overflow-hidden rounded-lg border px-3 py-2.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary',
        external ? 'border-dashed border-foreground/30 bg-background hover:bg-card' : 'border-foreground/12 bg-card hover:bg-secondary',
        selected && 'border-primary ring-3 ring-primary/25',
        className,
      )}
    >
      <span className="flex h-5 items-center gap-2">
        <Icon name={roleIconOf(role)} size={16} className="shrink-0 text-muted-foreground" />
        <span className="truncate text-[13px] font-semibold text-foreground">{role.name}</span>
      </span>
      <span className="mt-0.5 flex h-5 items-center justify-between gap-2">
        <span className="min-w-0 truncate font-mono text-[11px] text-muted-foreground">{path}</span>
        <PartStatus role={role} />
      </span>
      {!short && (subModules && role.subModules?.length
        ? <SubModuleChips role={role} />
        : <span data-summary className="mt-1.5 line-clamp-2 text-xs leading-[18px] text-muted-foreground">{role.summary}</span>)}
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
