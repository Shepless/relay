import { type KeyboardEvent, type ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { Icon, type IconName } from './Icon';
import { StatusIcon, WorkTypeLabel, type StatusTone, type WorkType } from './Status';

/** Makes a non-button row behave like one: focusable, and Enter or Space activate it. Nothing without an `onClick`. */
export function pressable(onClick?: () => void) {
  if (!onClick) return {};
  const onKeyDown = (event: KeyboardEvent) => {
    if ((event.key === 'Enter' || event.key === ' ') && event.target === event.currentTarget) {
      event.preventDefault();
      onClick();
    }
  };
  return { role: 'button', tabIndex: 0, onClick, onKeyDown };
}

const ROW_FOCUS = 'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary';

interface PanelProps {
  readonly title?: ReactNode;
  readonly count?: number | string;
  /** Right side of the header: size="sm" buttons, a badge, or a small control. */
  readonly actions?: ReactNode;
  /** attention: amber border (waiting on the owner). failed: red border. */
  readonly tone?: 'default' | 'attention' | 'failed';
  readonly className?: string;
  /** PanelRow, SettingRow or StatusRow. Never a Card. */
  readonly children: ReactNode;
}

const NESTED_SURFACE = 'in-[[data-slot=panel]]:border-0 in-[[data-slot=panel]]:bg-secondary';
const PANEL_BORDER = { default: 'border-edge', attention: 'border-warning/35', failed: 'border-destructive/35' } as const;

export function Panel({ title, count, actions, tone = 'default', className, children }: PanelProps) {
  return (
    <section data-slot="panel" className={cn('shrink-0 overflow-hidden rounded-lg border bg-card', NESTED_SURFACE, PANEL_BORDER[tone], className)}>
      {title != null ? (
        <header className="flex min-h-11 items-center gap-2 border-b border-hairline px-4 text-[13px] font-semibold max-md:min-h-7 max-md:relay-overline max-md:text-muted-foreground">
          {title}
          {count != null ? <span className="text-xs font-medium tabular-nums text-muted-foreground">{count}</span> : null}
          <span className="flex-1" />
          {actions}
        </header>
      ) : null}
      <div className="flex flex-col divide-y divide-hairline">{children}</div>
    </section>
  );
}

interface PanelRowProps {
  /** 44px minimum for touch lists. */
  readonly touch?: boolean;
  /** Top-align the children, for rows whose text wraps. */
  readonly top?: boolean;
  readonly className?: string;
  readonly onClick?: () => void;
  readonly children: ReactNode;
}

export function PanelRow({ touch, top, className, onClick, children }: PanelRowProps) {
  return (
    <div {...pressable(onClick)} className={cn('flex min-w-0 gap-3 px-4', ROW_FOCUS, top ? 'items-start py-3' : 'items-center py-2', touch ? 'min-h-11' : 'min-h-12', onClick && 'cursor-pointer hover:bg-secondary active:bg-foreground/12', className)}>
      {children}
    </div>
  );
}

interface SettingRowProps {
  readonly label: string;
  readonly description?: ReactNode;
  /** One control. Below md it drops under the label at full width. */
  readonly control: ReactNode;
  /** `stack` always puts a wide control (a picker grid) under the label at full width. */
  readonly layout?: 'row' | 'stack';
}

export function SettingRow({ label, description, control, layout = 'row' }: SettingRowProps) {
  const stack = layout === 'stack';
  return (
    <div className={cn('flex min-h-12 min-w-0 flex-col gap-2 px-4 py-3', stack ? 'gap-3 pb-4' : 'md:flex-row md:items-center md:gap-3 md:py-2')}>
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="label">{label}</span>
        {description ? <span className="small text-muted-foreground">{description}</span> : null}
      </div>
      <div className={stack ? 'min-w-0' : 'flex items-center gap-2 md:shrink-0'}>{control}</div>
    </div>
  );
}

interface CardProps {
  /** dashed: an "add" placeholder with centred content. */
  readonly dashed?: boolean;
  /** Names the card for assistive tech when its title is not one heading. */
  readonly 'aria-label'?: string;
  readonly className?: string;
  readonly children: ReactNode;
}

export function Card({ dashed, 'aria-label': ariaLabel, className, children }: CardProps) {
  return <article aria-label={ariaLabel} className={cn('flex min-w-0 shrink-0 flex-col gap-3 rounded-lg p-4', dashed ? 'items-center justify-center border border-dashed border-input text-muted-foreground' : 'border border-edge bg-card', !dashed && NESTED_SURFACE, className)}>{children}</article>;
}

const TILE_SIZE = { sm: 'size-6', md: 'size-7', lg: 'size-10' } as const;
const TILE_ICON = { sm: 12, md: 14, lg: 18 } as const;

const TILE_TONE = {
  neutral: 'bg-secondary text-muted-foreground',
  attention: 'bg-warning/12 text-warning',
  error: 'bg-destructive/12 text-destructive',
} as const;

interface IconTileProps {
  readonly icon: IconName;
  /** attention: amber wash, for LeadRail items waiting on the owner. */
  readonly tone?: keyof typeof TILE_TONE;
  readonly size?: keyof typeof TILE_SIZE;
}

export function IconTile({ icon, tone = 'neutral', size = 'md' }: IconTileProps) {
  return (
    <span className={cn('grid shrink-0 place-items-center rounded-md', TILE_TONE[tone], TILE_SIZE[size], size === 'lg' && tone !== 'error' && 'text-foreground')}>
      <Icon name={icon} size={TILE_ICON[size]} />
    </span>
  );
}

interface StatusRowProps {
  /** Leads the row with the state's glyph. Use `icon` instead for things with no lifecycle. */
  readonly tone?: StatusTone;
  readonly icon?: IconName;
  /** Short code in muted caption: "02", "v3.20.0". */
  readonly code?: ReactNode;
  readonly title: ReactNode;
  readonly workType?: WorkType;
  /** Counters on the second line: "0/1 checks · 0/2 tasks". */
  readonly meta?: ReactNode;
  /** A dense row's link stays accessible when secondary details collapse. */
  readonly link?: ReactNode;
  /** A time or cue just before the badge: "4m 12s", "Ready". */
  readonly cue?: ReactNode;
  /** One StatusBadge with icon={false}. */
  readonly badge?: ReactNode;
  /** Shown at the far right; on desktop reveal on hover or focus, on touch use a chevron. */
  readonly actions?: ReactNode;
  /** stacked: always 2 lines, for narrow inspector rails. Defaults to dense (1-line desktop, 2-line phone). */
  readonly layout?: 'dense' | 'stacked';
  readonly onClick?: () => void;
}

/** The state glyph, or the row's own icon, that leads a StatusRow or FlatGroup header. */
function RowLead({ tone, icon, size = 16 }: { readonly tone?: StatusTone | undefined; readonly icon?: IconName | undefined; readonly size?: 14 | 16 }) {
  if (tone) return <StatusIcon tone={tone} size={size} />;
  return icon ? <Icon name={icon} size={size} className="text-muted-foreground" /> : null;
}

const CAPTION = 'text-xs tabular-nums text-muted-foreground';

function StackedStatusRow({ tone, icon, code, title, workType, meta, cue, badge, actions, onClick }: StatusRowProps) {
  return (
    <div {...pressable(onClick)} className={cn('flex min-h-11 min-w-0 items-start gap-3 px-4 py-2 md:min-h-13 md:py-3', ROW_FOCUS, onClick && 'cursor-pointer active:bg-foreground/12')}>
      <span className="flex pt-0.5">
        <RowLead tone={tone} icon={icon} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <span className="text-[15px] leading-5 font-medium">{title}</span>
        <span className="flex flex-wrap items-center gap-2">
          {code != null ? <span className={CAPTION}>{code}</span> : null}
          {workType ? <WorkTypeLabel type={workType} /> : null}
          {badge}
          {meta ? <span className={CAPTION}>{meta}</span> : null}
          {cue != null ? <span className={CAPTION}>{cue}</span> : null}
        </span>
      </div>
      {actions ?? (onClick ? <Icon name="chevron-right" className="mt-0.5 text-muted-foreground" /> : null)}
    </div>
  );
}

/** Flat lists keep the status visible as space narrows. On phones the details move below the title. */
function DenseStatusRow({ tone, icon, code, title, workType, meta, link, cue, badge, actions, onClick }: StatusRowProps) {
  return (
    <div
      {...pressable(onClick)}
      className={cn(
        'grid min-h-11 min-w-0 grid-cols-[1.25rem_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-1 px-4 py-2 tabular-nums md:flex md:min-h-9 md:px-3 md:py-1',
        ROW_FOCUS, onClick && 'cursor-pointer active:bg-foreground/12',
      )}
    >
      <span className="flex w-5 shrink-0 justify-center"><RowLead tone={tone} icon={icon} /></span>
      <div className="flex min-w-0 items-center gap-2.5 md:contents">
        {code != null ? <span className={cn('min-w-5.5 shrink-0', CAPTION)}>{code}</span> : null}
        <span className="label flex-1 max-md:line-clamp-2 max-md:text-sm max-md:whitespace-normal md:min-w-20 md:truncate">{title}</span>
        {link}
      </div>
      <div className={cn('col-start-2 row-start-2 flex min-w-0 items-center gap-2 whitespace-nowrap md:max-w-[55%] md:gap-3.5', CAPTION)}>
        {workType ? <span className="md:[@media(max-width:1100px)]:hidden"><WorkTypeLabel type={workType} /></span> : null}
        {meta != null ? <span className="truncate md:[@media(max-width:1100px)]:hidden">{meta}</span> : null}
        {cue != null ? <span className="shrink-0">{cue}</span> : null}
        {badge != null ? <span className="max-md:order-first max-w-[65%] shrink-0 truncate only:max-w-full md:[@media(max-width:1100px)]:max-w-full md:min-w-16 md:text-right">{badge}</span> : null}
      </div>
      {actions ?? (onClick ? <Icon name="chevron-right" className="col-start-3 row-span-2 row-start-1 text-muted-foreground md:hidden" /> : null)}
    </div>
  );
}

export function StatusRow({ layout = 'dense', ...row }: StatusRowProps) {
  return layout === 'stacked' ? <StackedStatusRow {...row} /> : <DenseStatusRow {...row} />;
}

interface FlatListProps {
  readonly 'aria-label'?: string | undefined;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}

/**
 * Hairline flat list container. `md:-mx-3` cancels `StatusRow`'s desktop `md:px-3` pill padding so icons align to the
 * 24px pane keyline; on mobile inside a flush body, `StatusRow`'s `px-4` aligns icons to the 16px keyline.
 */
export function FlatList({ 'aria-label': ariaLabel, className, children }: FlatListProps) {
  return (
    <div role="list" data-slot="flat-list" aria-label={ariaLabel} className={cn('flex min-w-0 shrink-0 flex-col tabular-nums md:-mx-3', className)}>
      {children}
    </div>
  );
}

type DataAttrs = { readonly [key: `data-${string}`]: string | number | boolean | undefined };

interface FlatListRowProps extends DataAttrs {
  readonly selected?: boolean | undefined;
  readonly highlighted?: boolean | undefined;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}

/** One row inside a `FlatList`: shared hairline divider inset to the title column, neutral selection, hover and highlight states. */
export function FlatListRow({ selected, highlighted, className, children, ...data }: FlatListRowProps) {
  return (
    <div
      {...data}
      role="listitem"
      data-slot="flat-list-row"
      data-highlighted={highlighted || undefined}
      aria-current={selected || undefined}
      className={cn(
        'relative min-w-0 wrap-anywhere md:rounded-md',
        'before:pointer-events-none before:absolute before:top-0 before:right-0 before:left-12 before:h-px before:bg-hairline first:before:hidden md:before:right-3 md:before:left-11',
        '[[aria-current]+&]:before:opacity-0 [[data-highlighted]+&]:before:opacity-0 [[data-slot=flat-list-row]:hover+&]:before:opacity-0 [[data-slot=flat-list-row]:focus-within+&]:before:opacity-0',
        highlighted && 'bg-primary/8 ring-1 ring-inset ring-primary/30 before:opacity-0',
        selected ? 'bg-sidebar-accent before:opacity-0' : 'hover:bg-secondary hover:before:opacity-0 focus-within:bg-secondary focus-within:before:opacity-0',
        className,
      )}
    >
      {children}
    </div>
  );
}

interface FlatGroupProps {
  readonly label: string;
  readonly count?: number | string | undefined;
  readonly tone?: StatusTone | undefined;
  readonly icon?: IconName | undefined;
  readonly leading?: ReactNode | undefined;
  readonly expanded?: boolean | undefined;
  readonly onToggle?: (() => void) | undefined;
  readonly actions?: ReactNode | undefined;
  readonly className?: string | undefined;
  readonly children?: ReactNode;
}

/** Accessible group of flat rows: optional 14px status/neutral icon or leading cue, overline label, muted tabular count, optional collapse toggle and trailing actions. */
export function FlatGroup({ label, count, tone, icon, leading, expanded, onToggle, actions, className, children }: FlatGroupProps) {
  const lead = leading ?? <RowLead tone={tone} icon={icon} size={14} />;
  const collapsible = onToggle !== undefined && expanded !== undefined;
  return (
    <section aria-label={label} className={cn('flex min-w-0 shrink-0 flex-col pt-3 first:pt-1', className)}>
      <h2 className={cn('flex h-8 shrink-0 items-center gap-2 px-4 md:px-0 in-[[data-slot=flat-list]]:md:px-3', collapsible && 'max-md:h-9 max-md:pr-1')}>
        {collapsible ? (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={onToggle}
            className="flex min-w-0 cursor-pointer touch-target items-center gap-2 rounded-sm text-left outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary"
          >
            <Icon name="chevron-down" size={14} className={cn('shrink-0 text-muted-foreground transition-transform duration-150', !expanded && '-rotate-90')} />
            {lead}
            <span className="min-w-0 truncate relay-overline text-muted-foreground">{label}</span>
          </button>
        ) : (
          <>
            {lead}
            <span className="min-w-0 truncate relay-overline text-muted-foreground">{label}</span>
          </>
        )}
        {count != null ? <span className="shrink-0 text-xs font-medium tabular-nums text-muted-foreground">{count}</span> : null}
        {actions != null ? <span className="ml-auto flex shrink-0 items-center gap-2 md:gap-3">{actions}</span> : null}
      </h2>
      {children}
    </section>
  );
}

const EMPTY_TONE = {
  default: { role: undefined, tile: 'neutral', text: 'text-muted-foreground' },
  error: { role: 'alert', tile: 'error', text: 'text-destructive wrap-anywhere' },
} as const;

interface EmptyStateProps {
  readonly tone?: keyof typeof EMPTY_TONE;
  /** page: whole view, no frame. panel: dashed frame inside a populated page. inline: one muted line. */
  readonly size?: 'page' | 'panel' | 'inline';
  /** The screen's own nav icon. Not used for inline. */
  readonly icon?: IconName;
  readonly title?: string;
  /** One sentence: what will appear here and what creates it. */
  readonly description: string;
  /** At most one Button: the page's primary action. */
  readonly action?: ReactNode;
  readonly role?: 'status' | 'alert';
}

export function EmptyState({ size = 'page', icon, title, description, action, tone = 'default', role }: EmptyStateProps) {
  const { role: defaultRole, tile, text } = EMPTY_TONE[tone];
  const announcement = role ?? defaultRole;
  if (size === 'inline') return <div role={announcement} className={cn('w-full rounded-lg border border-dashed border-input p-4 text-center text-xs', text)}>{description}</div>;
  return (
    <div
      role={announcement}
      {...(size === 'page' ? { 'data-empty-state': 'page' } : {})}
      className={cn('flex w-full flex-col items-center gap-1 text-center', size === 'panel' ? 'justify-center rounded-lg border border-dashed border-input p-4' : 'flex-1 justify-center px-6 py-8', tone === 'error' && text)}
    >
      {icon ? (
        <span className="mb-2">
          <IconTile icon={icon} size="lg" tone={tile} />
        </span>
      ) : null}
      {title ? <span className="title">{title}</span> : null}
      <span className={cn('small max-w-90', tone === 'default' && text)}>{description}</span>
      {action ? <span className="mt-3">{action}</span> : null}
    </div>
  );
}
