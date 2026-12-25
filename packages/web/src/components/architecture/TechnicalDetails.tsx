// The folded place for exact evidence (paths, code names, quotes) under a plain-English explanation.
import type { ReactNode } from 'react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../ui/collapsible';
import { Icon } from '../relay/Icon';

export function TechnicalDetails({ children }: { readonly children: ReactNode }) {
  return (
    <Collapsible className="flex min-w-0 flex-col">
      <CollapsibleTrigger className="group flex touch-target cursor-pointer items-center gap-1 self-start rounded-sm py-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary">
        <Icon name="chevron-right" size={14} className="shrink-0 transition-transform duration-150 group-data-[state=open]:rotate-90" />
        Technical details
      </CollapsibleTrigger>
      <CollapsibleContent className="min-w-0 pt-1.5">{children}</CollapsibleContent>
    </Collapsible>
  );
}
