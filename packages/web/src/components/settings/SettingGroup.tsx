import type { ReactNode } from 'react';
import { SettingSectionHeader } from './SettingRow';

interface SettingGroupProps {
  readonly title: string;
  /** Unsaved typed edits in this group. */
  readonly dirty?: boolean;
  /** Quiet status or a link at the end of the header. */
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}

/** A titled group of `SettingRow`s; the title names the region for assistive tech. */
export function SettingGroup({ title, dirty, actions, children }: SettingGroupProps) {
  return (
    <section aria-label={title} className="flex min-w-0 shrink-0 flex-col pt-3 first:pt-1">
      <SettingSectionHeader title={title} dirty={dirty ?? false}>{actions}</SettingSectionHeader>
      <div className="flex min-w-0 flex-col">{children}</div>
    </section>
  );
}
