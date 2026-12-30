import type { ReactNode } from 'react';
import { cn } from '../../ui/cn';

interface SettingRowProps {
  readonly label: ReactNode;
  /** One short line under the label. */
  readonly hint?: ReactNode;
  readonly children?: ReactNode;
  /** Full-width control under the label (tag lists, commands) instead of right-aligned beside it. */
  readonly stacked?: boolean;
}

/** One setting: label and optional hint on the left, its control on the right; stacks below `md`. Rows in a list are separated by a hairline. */
export function SettingRow({ label, hint, children, stacked }: SettingRowProps) {
  return (
    <div className={cn('flex min-h-13 min-w-0 gap-2 py-2.5 not-first:border-t not-first:border-edge max-md:flex-col max-md:items-stretch md:gap-4', stacked ? 'flex-col items-stretch' : 'md:items-center')}>
      <div className="flex min-w-0 flex-1 flex-col">
        <b className="text-sm leading-5 font-medium">{label}</b>
        {hint ? <span className="text-[13px] leading-[18px] wrap-anywhere text-muted-foreground">{hint}</span> : null}
      </div>
      {children ? <div className={cn('flex min-w-0 flex-wrap items-center gap-2', stacked ? 'justify-start' : 'md:shrink-0 md:justify-end')}>{children}</div> : null}
    </div>
  );
}

/** Section title for a group of rows; a small dot marks unsaved edits in that section. */
export function SettingSectionHeader({ title, dirty, children }: { readonly title: ReactNode; readonly dirty?: boolean; readonly children?: ReactNode }) {
  return (
    <div className="mb-0.5 flex min-h-8 min-w-0 items-center gap-2">
      <h3 className="m-0 flex min-w-0 flex-1 items-center gap-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
        {title}
        {dirty ? <span role="img" aria-label="Unsaved changes" className="size-1.5 shrink-0 rounded-full bg-primary" /> : null}
      </h3>
      {children}
    </div>
  );
}
