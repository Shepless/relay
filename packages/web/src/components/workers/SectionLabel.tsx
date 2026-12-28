import type { ReactNode } from 'react';

/** A quiet overline above a detail section, with its count. */
export function SectionLabel({ count, children }: { readonly count?: number | string | undefined; readonly children: ReactNode }) {
  return (
    <h3 className="flex h-8 items-center gap-2">
      <span className="relay-overline text-muted-foreground">{children}</span>
      {count !== undefined && <span className="text-xs font-medium tabular-nums text-muted-foreground">{count}</span>}
    </h3>
  );
}
