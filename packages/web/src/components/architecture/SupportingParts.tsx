// The folded row under the map for the supporting parts nearly everything uses, kept off the canvas so no line crosses it.
import { useState } from 'react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../ui/collapsible';
import { cn } from '../../ui/cn';
import { Icon } from '../relay/Icon';
import { PartCard } from './SystemMapNodes';
import { markOf, type Walk } from './system-map-data';
import type { BlueprintRole } from './tone';

interface SupportingPartsProps {
  readonly parts: readonly BlueprintRole[];
  readonly selectedId: string | null;
  /** The details panel floats over the right edge, so the row keeps clear of it. */
  readonly besidePanel: boolean;
  readonly walk: Walk | null;
  /** The row sits in a page that already scrolls, so the list takes its full height. */
  readonly inline?: boolean;
  readonly onSelect: (id: string) => void;
}

export function SupportingParts({ parts, selectedId, besidePanel, walk, inline, onSelect }: SupportingPartsProps) {
  // Folded until the owner says otherwise, but a link straight to a supporting part shows it.
  const [toggled, setToggled] = useState<boolean | null>(null);
  if (parts.length === 0) return null;
  const count = `${parts.length} ${parts.length === 1 ? 'part that supports' : 'parts that support'} everything above`;
  return (
    <Collapsible open={toggled ?? parts.some((part) => part.id === selectedId || walk?.roles.has(part.id))} onOpenChange={setToggled} className={cn('shrink-0 border-t border-hairline px-4 py-1.5', besidePanel && 'pr-94')}>
      <CollapsibleTrigger className="group flex min-h-7 touch-target cursor-pointer items-center gap-2 rounded-sm text-left text-[13px] text-muted-foreground">
        <Icon name="chevron-right" size={14} className="shrink-0 transition-transform duration-150 group-data-[state=open]:rotate-90" />
        <b className="font-semibold whitespace-nowrap text-foreground">Behind the scenes</b>
        <span className="truncate max-md:hidden">{count}</span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul aria-label="Supporting parts" className={cn('m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-2 p-1', !inline && 'max-h-[35dvh] overflow-y-auto')}>
          {parts.map((role) => (
            <li key={role.id} className="min-h-24"><PartCard role={role} compact={false} selected={role.id === selectedId} mark={markOf(walk, role.id)} onSelect={onSelect} /></li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}
