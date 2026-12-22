import type { ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { Icon } from '../relay/Icon';

interface HomeTileProps {
  readonly title: string;
  readonly count?: number | undefined;
  /** At the right of the heading. */
  readonly actions?: ReactNode;
  readonly className?: string;
  readonly children: ReactNode;
}

/** One matte card of Home's Bento grid. */
export function HomeTile({ title, count, actions, className, children }: HomeTileProps) {
  return (
    <section aria-label={title} className={cn('flex min-w-0 flex-col rounded-lg border border-edge bg-card px-4 py-3 md:px-5 md:py-4', className)}>
      <div className="mb-2 flex min-h-7 items-center gap-2">
        <h2 className="m-0 text-[15px] leading-5 font-semibold tracking-tight">{title}</h2>
        {count !== undefined && <span className="text-muted-foreground tabular-nums">{count}</span>}
        <span className="min-w-0 flex-1" />
        {actions}
      </div>
      {children}
    </section>
  );
}

/** A quiet "go there" link in a tile heading. */
export function TileLink({ onClick, children }: { readonly onClick: () => void; readonly children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} className="-mr-2 inline-flex cursor-pointer touch-target items-center gap-1 rounded-sm px-2 py-1 text-[13px] font-medium whitespace-nowrap text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary">
      {children}
      <Icon name="arrow-right" size={14} />
    </button>
  );
}
