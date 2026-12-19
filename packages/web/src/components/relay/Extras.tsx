import { Children, type ComponentProps, type KeyboardEvent, type ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { RelayLogo } from '../../ui/relay-logo';
import { Icon, type IconName } from './Icon';
import { Monogram } from './Badge';

type ChipProps = {
  readonly icon?: IconName;
  /** Monospace, for file paths. */
  readonly code?: boolean;
  readonly children: ReactNode;
} & (
  | { readonly onRemove: () => void; readonly removeLabel: string }
  | { readonly onRemove?: never; readonly removeLabel?: never }
);

/** Drawn 32px on touch, 28px for a removable one (the active-filter line); `touch-target` gives both the 44x44 reach. A removable
 * chip's reach belongs to its remove button: REMOVE_TOUCH stacks the button's own 44x44 above the chip's, or the chip's ::after takes the tap. */
const CHIP_TOUCH = { plain: 'touch-target pointer-coarse:h-8', removable: 'touch-target pointer-coarse:h-7' } as const;
const REMOVE_TOUCH = 'touch-target z-10';

/** A small attached object: a file, a path, a mention. */
export function Chip({ icon, onRemove, removeLabel, code, children }: ChipProps) {
  return (
    <span className={cn('inline-flex h-6 max-w-full shrink-0 items-center gap-1.5 rounded-sm bg-secondary px-2 text-xs text-foreground', onRemove ? CHIP_TOUCH.removable : CHIP_TOUCH.plain, code && 'font-mono')}>
      {icon ? <Icon name={icon} size={12} className="text-muted-foreground" /> : null}
      <span className="truncate">{children}</span>
      {onRemove ? (
        <button type="button" aria-label={removeLabel} onClick={onRemove} className={cn(REMOVE_TOUCH, '-mr-1 grid size-4 place-items-center rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary')}>
          <Icon name="x" size={12} />
        </button>
      ) : null}
    </span>
  );
}

interface PillItem {
  readonly value: string;
  readonly label: ReactNode;
  readonly count?: number;
  /** A StatusDot or small icon before the label. */
  readonly leading?: ReactNode;
}

interface PillsProps {
  readonly items: readonly PillItem[];
  /** The one source of truth: the pill lit is always this. */
  readonly value: string;
  readonly onValueChange?: (value: string) => void;
  readonly 'aria-label'?: string;
}

/** Where an arrow, Home or End key moves the choice from `index` among `count` pills (wrapping), or null for any other key. */
function pillTarget(key: string, index: number, count: number): number | null {
  if (key === 'ArrowRight' || key === 'ArrowDown') return (index + 1) % count;
  if (key === 'ArrowLeft' || key === 'ArrowUp') return (index - 1 + count) % count;
  if (key === 'Home') return 0;
  return key === 'End' ? count - 1 : null;
}

/** Touch only: a horizontally scrolling single-choice filter (board lanes, file kinds). On desktop use SegmentedControl. */
export function Pills({ items, value, onValueChange, 'aria-label': ariaLabel }: PillsProps) {
  // one pill is in the tab order: the chosen one, or the first while none is
  const tabStop = items.some((item) => item.value === value) ? value : items[0]?.value;
  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const target = pillTarget(event.key, index, items.length);
    const next = target === null ? undefined : items[target];
    if (target === null || next === undefined) return;
    event.preventDefault();
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[target]?.focus();
    onValueChange?.(next.value);
  };
  return (
    <div role="radiogroup" aria-label={ariaLabel} className="flex shrink-0 gap-2 overflow-x-auto">
      {items.map((item, index) => {
        const on = item.value === value;
        return (
          <button
            key={item.value}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={item.value === tabStop ? 0 : -1}
            onClick={() => onValueChange?.(item.value)}
            onKeyDown={(event) => move(event, index)}
            className={cn('touch-target inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md pointer-coarse:rounded-full border px-3 text-sm font-medium whitespace-nowrap focus-visible:outline-2 focus-visible:outline-primary', on ? 'border-transparent bg-foreground/[0.13] text-foreground' : 'border-raised-edge text-muted-foreground')}
          >
            {item.leading}
            {item.label}
            {item.count != null ? <span className="text-xs tabular-nums text-muted-foreground">{item.count}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

interface BannerProps {
  readonly icon?: IconName;
  /** One line; it truncates. */
  readonly children: ReactNode;
  /** size="sm" buttons. */
  readonly actions?: ReactNode;
}

/** A full-width notice under the top bar that applies to the whole page. */
export function Banner({ icon = 'lightbulb', children, actions }: BannerProps) {
  return (
    <div className="flex min-h-11 shrink-0 items-center gap-2.5 border-b border-hairline bg-card px-4 text-[13px]">
      <Icon name={icon} className="text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {actions}
    </div>
  );
}

type CalloutTone = 'attention' | 'neutral' | 'destructive';

const CALLOUT_BORDER: Readonly<Record<CalloutTone, string>> = { attention: 'border-warning/35', neutral: 'border-hairline', destructive: 'border-destructive/35' };
const CALLOUT_TILE: Readonly<Record<CalloutTone, string>> = { attention: 'bg-warning/12 text-warning', neutral: 'bg-secondary text-muted-foreground', destructive: 'bg-destructive/12 text-destructive' };

interface CalloutProps {
  /** attention: amber border and tile, for something waiting on the owner. destructive: red, for something that failed. */
  readonly tone?: CalloutTone;
  readonly icon: IconName;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  /** Badges on the right of the title (desktop) or above it (stacked). */
  readonly badges?: ReactNode;
  /** Buttons. On desktop they sit in a second row; with `stacked` they fill the width. */
  readonly actions?: ReactNode;
  /** A quiet link at the far right of the action row. Not shown when stacked. */
  readonly aside?: ReactNode;
  /** Touch layout. */
  readonly stacked?: boolean;
  /** Structured body between the header and the actions, e.g. a log tail. */
  readonly children?: ReactNode;
}

/** The action row under a Callout, or nothing when it would be empty. */
function CalloutActions({ actions, aside, stacked }: Pick<CalloutProps, 'actions' | 'aside' | 'stacked'>) {
  if (!(stacked ? actions : actions || aside)) return null;
  return (
    <div className={cn('flex flex-wrap items-center gap-2 px-4', stacked ? 'pb-4 [&>button]:flex-1' : 'border-t border-hairline py-2.5')}>
      {actions}
      {stacked ? null : <span className="flex-1" />}
      {stacked ? null : aside}
    </div>
  );
}

/** A decision card: what happened, then the one or two things the owner can do about it. */
export function Callout({ tone = 'attention', icon, title, description, badges, actions, aside, stacked = false, children }: CalloutProps) {
  return (
    <section className={cn('shrink-0 overflow-hidden rounded-lg border bg-card', CALLOUT_BORDER[tone])}>
      <div className={cn('flex items-start gap-3 px-4', stacked ? 'py-3.5' : 'py-3')}>
        <span className={cn('grid size-7 shrink-0 place-items-center rounded-md', CALLOUT_TILE[tone])}>
          <Icon name={icon} size={14} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          {stacked && badges ? <div className="mb-1 flex items-center gap-2">{badges}</div> : null}
          <span className="label">{title}</span>
          {description ? <span className="small text-muted-foreground">{description}</span> : null}
        </div>
        {!stacked && badges ? <div className="flex shrink-0 items-center gap-2">{badges}</div> : null}
      </div>
      {children ? <div className="px-4 pb-3">{children}</div> : null}
      <CalloutActions actions={actions} aside={aside} stacked={stacked} />
    </section>
  );
}

interface StatProps {
  readonly label: string;
  readonly value: ReactNode;
  /** A caption under the value. */
  readonly sub?: ReactNode;
  /** A Progress between the value and the caption. */
  readonly meter?: ReactNode;
  /** lg: 20px figure, for KPI cards. */
  readonly size?: 'md' | 'lg';
}

/** A labelled figure. */
export function Stat({ label, value, sub, meter, size = 'md' }: StatProps) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="small text-muted-foreground">{label}</span>
      <span className={cn('wrap-anywhere tabular-nums text-foreground', size === 'lg' ? 'display' : 'text-[13px] leading-5 font-medium')}>{value}</span>
      {meter ? <span className="my-1 block">{meter}</span> : null}
      {sub ? <span className="caption text-muted-foreground">{sub}</span> : null}
    </div>
  );
}

const STAT_COLS = { 2: 'md:grid-cols-2', 3: 'md:grid-cols-3', 4: 'md:grid-cols-4' } as const;

interface StatGridProps {
  /** Columns from md up; two below. */
  readonly cols?: keyof typeof STAT_COLS;
  /** framed: its own border and card fill. Leave off inside a Panel. */
  readonly framed?: boolean;
  /** Stat elements; a conditional one that is false leaves no empty cell. */
  readonly children: ReactNode;
}

/** Stats side by side with hairlines between them. */
export function StatGrid({ cols = 4, framed, children }: StatGridProps) {
  return (
    <div className={cn('grid shrink-0 grid-cols-2 gap-px overflow-hidden bg-hairline tabular-nums [&>*:last-child:nth-child(odd)]:col-span-2 md:[&>*:last-child:nth-child(odd)]:col-span-1', STAT_COLS[cols], framed && 'rounded-lg border border-hairline')}>
      {Children.toArray(children).map((child, index) => (
        // the cells are positional: stats are a fixed list, never reordered
        <div key={index} className="bg-card px-4 py-3">
          {child}
        </div>
      ))}
    </div>
  );
}

interface SectionProps {
  readonly title: string;
  readonly count?: number | string;
  /** A muted note after the count. */
  readonly hint?: string;
  /** A Grid of Cards, or Panels. */
  readonly children: ReactNode;
}

/** A headed group on a Page whose content is not rows (a card grid). For rows use Panel. */
export function Section({ title, count, hint, children }: SectionProps) {
  return (
    <section className="flex shrink-0 flex-col gap-3">
      <h2 className="heading m-0 flex items-center gap-2">
        {title}
        {count != null ? <span className="text-xs font-medium tabular-nums text-muted-foreground">{count}</span> : null}
        {hint ? <span className="small text-muted-foreground">{hint}</span> : null}
      </h2>
      {children}
    </section>
  );
}

interface TextLinkProps {
  /** Shows a trailing arrow: this goes to another screen. */
  readonly arrow?: boolean;
  readonly onClick?: () => void;
  readonly children: ReactNode;
}

/** An inline navigation link. Actions are Buttons; this only goes somewhere. */
export function TextLink({ arrow, onClick, children }: TextLinkProps) {
  return (
    <button type="button" onClick={onClick} className="inline-flex shrink-0 items-center gap-1 rounded-sm text-[13px] font-medium whitespace-nowrap text-foreground underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
      {children}
      {arrow ? <Icon name="arrow-right" size={14} className="text-muted-foreground" /> : null}
    </button>
  );
}

interface ContextSwitcherProps extends Omit<ComponentProps<'button'>, 'children'> {
  /** A project name shows its Monogram; omit for the Relay mark (All projects). */
  readonly project?: string;
  readonly label: string;
}

/** The brand and project switcher: Relay's mark on Home, the project's Monogram inside one. Use it as the trigger of a Popover (desktop) or to open a picker Sheet (mobile). */
export function ContextSwitcher({ project, label, type = 'button', className, ...rest }: ContextSwitcherProps) {
  return (
    <button
      type={type}
      className={cn('flex h-9 w-full min-w-0 items-center gap-2 rounded-md px-1.5 text-sm font-medium text-foreground hover:bg-secondary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary aria-expanded:bg-secondary', className)}
      {...rest}
    >
      {project ? <Monogram name={project} /> : <RelayLogo className="size-5" />}
      <span className="min-w-0 flex-1 truncate text-left">{label}</span>
      <Icon name="chevrons-up-down" size={14} className="shrink-0 text-muted-foreground" />
    </button>
  );
}

/** The loading placeholder. Lists load as skeleton rows, never a centred spinner in a populated page. `className` carries the width and height: "h-3 w-1/2". */
export function Skeleton({ className }: { readonly className?: string }) {
  return <div className={cn('rounded-sm bg-secondary shimmer shrink-0', className)} aria-hidden="true" />;
}
