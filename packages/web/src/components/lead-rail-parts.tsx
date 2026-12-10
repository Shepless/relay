import type { ReactNode } from 'react';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible';

interface SectionProps {
  readonly title: string;
  /** What the title counts; left out when not given. */
  readonly count?: number;
  /** A quiet link at the title's end (`Open Work`). */
  readonly action?: ReactNode;
  /** Classes for the list itself (Needs you's amber rule). */
  readonly listClassName?: string;
  readonly children: ReactNode;
}

/** One of the rail's groups: a quiet counted title over its rows. The rail leaves out a group with nothing in it. */
export function Section({ title, count, action, listClassName, children }: SectionProps) {
  return (
    <section aria-label={title} className="flex flex-col gap-1.5">
      <h2 className="flex items-baseline gap-2 px-2 text-[11.5px] font-medium text-muted-foreground">
        {title}
        {count !== undefined && <span className="tabular-nums opacity-80">{count}</span>}
        {action !== undefined && <span className="ml-auto font-normal">{action}</span>}
      </h2>
      <ul className={cn('flex flex-col gap-1', listClassName)}>{children}</ul>
    </section>
  );
}

/** A 24 px icon tile for what has no work type: amber for what needs the owner, outlined and muted for an agent. */
export function Tile({ tone, label, children }: { readonly tone: 'needs' | 'agent' | 'release'; readonly label: string; readonly children: ReactNode }) {
  return (
    <span
      role="img"
      aria-label={label}
      className={cn(
        'inline-flex size-6 shrink-0 items-center justify-center rounded-md [&>svg]:size-3.5',
        tone === 'needs' && 'bg-status-needs-user/12 text-status-needs-user',
        tone === 'agent' && 'text-muted-foreground ring-1 ring-border ring-inset',
        tone === 'release' && 'bg-work-release/12 text-work-release',
      )}
    >
      {children}
    </span>
  );
}

/** A row's right cue: its status dot beside a muted word (a step, a wait, an age). */
export function Cue({ dot, children }: { readonly dot: ReactNode; readonly children?: ReactNode }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-[11.5px] whitespace-nowrap text-muted-foreground tabular-nums">
      {dot}
      {children}
    </span>
  );
}

/** One way on from an unfolded row: a callback, or a link to another screen. */
export type RailLink = { readonly label: string; readonly onClick: () => void } | { readonly label: string; readonly href: string; readonly onClick?: () => void };

/** Quiet primary links (`Open slice`, `View transcript`, `Review`, `Open Work`); `button` renders them as outline buttons for a lone call to action. */
export function RailLinks({ links, button = false }: { readonly links: readonly RailLink[]; readonly button?: boolean }) {
  const look = button ? ({ variant: 'outline', size: 'sm' } as const) : ({ variant: 'link', size: 'sm', className: 'h-auto p-0 text-xs font-normal' } as const);
  return (
    <span className="flex flex-wrap gap-x-4 gap-y-1">
      {links.map((link) =>
        'href' in link ? (
          <Button key={link.label} asChild {...look}>
            <a href={link.href} onClick={link.onClick}>
              {link.label}
            </a>
          </Button>
        ) : (
          <Button key={link.label} {...look} onClick={link.onClick}>
            {link.label}
          </Button>
        ),
      )}
    </span>
  );
}

const ROW = 'grid min-h-11 w-full min-w-0 grid-cols-[24px_minmax(0,1fr)_auto] items-center gap-2.5 rounded-md px-2 py-2.5 text-left text-[13.5px] hover:bg-accent';

interface RowProps {
  readonly icon: ReactNode;
  readonly title: string;
  readonly cue: ReactNode;
}

/** A row that goes straight somewhere (a queued or finished slice): icon, one-line title, right cue. */
export function LinkRow({ icon, title, cue, onClick }: RowProps & { readonly onClick: () => void }) {
  return (
    <li>
      <button type="button" onClick={onClick} className={cn(ROW, 'cursor-pointer outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50')}>
        {icon}
        <span className="truncate">{title}</span>
        {cue}
      </button>
    </li>
  );
}

interface DisclosureRowProps extends RowProps {
  /** What the unfolded row says, term by term. */
  readonly facts: readonly (readonly [term: string, value: ReactNode])[];
  readonly links: readonly RailLink[];
  /** Square on the left, where Needs you's amber rule runs. */
  readonly ruled?: boolean;
}

/** A row that unfolds in place: the full title, its facts and its links, folded again by a second click. */
export function DisclosureRow({ icon, title, cue, facts, links, ruled = false }: DisclosureRowProps) {
  const corners = ruled ? 'rounded-l-none' : undefined;
  return (
    <li>
      <Collapsible className={cn('rounded-md data-[state=open]:bg-accent/55', corners)}>
        <CollapsibleTrigger className={cn(ROW, 'group cursor-pointer', corners)}>
          {icon}
          <span className="truncate group-data-[state=open]:whitespace-normal group-data-[state=open]:break-words">{title}</span>
          {cue}
        </CollapsibleTrigger>
        <CollapsibleContent className="flex flex-col gap-2.5 pr-2 pb-3 pl-[42px] text-xs text-muted-foreground">
          {facts.length > 0 && (
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3.5 gap-y-1">
              {facts.map(([term, value]) => (
                <div key={term} className="contents">
                  <dt className="opacity-80">{term}</dt>
                  <dd className="break-words text-foreground">{value}</dd>
                </div>
              ))}
            </dl>
          )}
          <RailLinks links={links} />
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}
