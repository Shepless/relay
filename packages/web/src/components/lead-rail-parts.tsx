import type { ReactNode } from 'react';
import { Badge } from '../ui/badge';
import { cn } from '../ui/cn';
import { AgentStateCue } from './AgentTranscriptSlideOver';

interface SectionProps {
  readonly title: string;
  /** What the title's badge counts; no badge at 0. */
  readonly count: number;
  /** Said in place of the rows when there are none (by default, when `count` is 0). */
  readonly empty: string;
  readonly isEmpty?: boolean;
  /** Leaves the title's badge off, for a section whose `toolbar` already says its counts. */
  readonly hideCount?: boolean;
  /** Controls under the title, kept whether or not there are rows. */
  readonly toolbar?: ReactNode;
  readonly children: ReactNode;
}

/** One of the Lead rail's top-level sections: a titled, counted list of rows. */
export function Section({ title, count, empty, isEmpty = count === 0, hideCount = false, toolbar, children }: SectionProps) {
  return (
    <section aria-label={title} className="flex flex-col gap-1">
      <h2 className="flex items-center gap-2 px-2 text-xs font-medium text-muted-foreground">
        {title}
        {count > 0 && !hideCount && (
          <Badge variant="secondary" size="xs">
            {count}
          </Badge>
        )}
      </h2>
      {toolbar !== undefined && <div className="flex flex-col gap-1 px-1 pb-1">{toolbar}</div>}
      {isEmpty ? <p className="px-2 py-1 text-xs text-muted-foreground/70">{empty}</p> : <ul className="flex flex-col gap-0.5">{children}</ul>}
    </section>
  );
}

interface RowProps {
  readonly icon: ReactNode;
  readonly label: string;
  /** A second line under the label, for a row with more to say than fits beside it. */
  readonly detail?: ReactNode;
  readonly live?: boolean;
  /** How the row's work stands, in place of the plain live dot. */
  readonly status?: ReactNode;
  readonly current?: boolean;
  readonly unread?: boolean;
  readonly onClick?: (() => void) | undefined;
  /** Controls beside the row (a chat's `⋯` menu), outside its button. */
  readonly actions?: ReactNode;
}

/** A rail row: 40 px tall for a finger in the narrow slide-over, 32 px where the rail docks beside the chat (xl). */
export function Row({ icon, label, detail, live = false, status, current = false, unread = false, onClick, actions }: RowProps) {
  const body = (
    <>
      <span className="text-muted-foreground [&>svg]:size-3.5">{icon}</span>
      <RowLabel label={label} detail={detail} />
      {status ?? (live && <AgentStateCue state="running" />)}
      {unread && <span aria-label="Unread" className="size-1.5 shrink-0 rounded-full bg-primary" />}
    </>
  );
  const className = cn(
    'flex min-h-10 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm xl:min-h-8',
    detail !== undefined && 'py-1.5',
    current && 'bg-accent text-accent-foreground',
  );
  return (
    <li className={cn(actions !== undefined && 'group/row flex min-w-0 items-center gap-0.5')}>
      {onClick === undefined ? (
        <div className={className}>{body}</div>
      ) : (
        <button type="button" aria-current={current || undefined} onClick={onClick} className={cn(className, 'cursor-pointer outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50')}>
          {body}
        </button>
      )}
      {actions}
    </li>
  );
}

/** A row's label, on one line, or over its `detail` line when it has one. */
function RowLabel({ label, detail }: Pick<RowProps, 'label' | 'detail'>) {
  if (detail === undefined) return <span className="min-w-0 flex-1 truncate">{label}</span>;
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="truncate">{label}</span>
      <span className="flex min-w-0 gap-1.5 text-[11px] text-muted-foreground">{detail}</span>
    </span>
  );
}
