import type { ReactNode } from 'react';
import { Panel } from './relay/Panel';
import { RailLabel } from './relay/Templates';
import { TextLink } from './relay/Extras';

interface RailGroupProps {
  readonly title: string;
  /** What the title counts. */
  readonly count?: number;
  /** A quiet link at the title's end (`Open Work`). */
  readonly action?: ReactNode;
  readonly tone?: 'default' | 'attention';
  /** StatusRows. The rail leaves out a group with nothing in it. */
  readonly children: ReactNode;
}

/** One of the rail's groups: an overline with its count over a Panel of rows. */
export function RailGroup({ title, count, action, tone = 'default', children }: RailGroupProps) {
  return (
    <section aria-label={title} className="flex flex-col">
      <div className="flex items-center">
        <RailLabel>{count === undefined ? title : `${title} · ${count}`}</RailLabel>
        <span className="flex-1" />
        {action}
      </div>
      <Panel tone={tone}>{children}</Panel>
    </section>
  );
}

/** One calm line in place of an empty tab, with a way on. */
export function RailNote({ text, onOpenWork }: { readonly text: string; readonly onOpenWork: () => void }) {
  return (
    <div className="flex flex-col items-start gap-1.5 px-2 py-3">
      <p className="small text-muted-foreground">{text}</p>
      <TextLink arrow onClick={onOpenWork}>
        Open Work
      </TextLink>
    </div>
  );
}
