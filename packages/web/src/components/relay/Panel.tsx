import { type KeyboardEvent, type ReactElement, type ReactNode } from 'react';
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

const TILE_SIZE = { sm: 'size-6', md: 'size-7', lg: 'size-10' } as const;
const TILE_ICON = { sm: 12, md: 14, lg: 18 } as const;

const TILE_TONE = {
  neutral: 'bg-secondary text-muted-foreground',
  attention: 'bg-warning/12 text-warning',
  error: 'bg-destructive/12 text-destructive',
} as const;

interface IconTileProps {
  /** A glyph name, or an element for a live one (a `StatusIcon`). */
  readonly icon: IconName | ReactElement;
  /** attention: amber wash, for LeadRail items waiting on the owner. */
  readonly tone?: keyof typeof TILE_TONE;
  readonly size?: keyof typeof TILE_SIZE;
}

export function IconTile({ icon, tone = 'neutral', size = 'md' }: IconTileProps) {
  return (
    <span className={cn('grid shrink-0 place-items-center rounded-md', TILE_TONE[tone], TILE_SIZE[size], size === 'lg' && tone !== 'error' && 'text-foreground')}>
      {typeof icon === 'string' ? <Icon name={icon} size={TILE_ICON[size]} /> : icon}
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
  /** On phones the badge takes its own full line under the title (a long live status) instead of sharing one with the details. */
  readonly phoneBadgeLine?: boolean;
  /** Shown at the far right; on desktop reveal on hover or focus, on touch use a chevron. */
  readonly actions?: ReactNode;
  /** stacked: always 2 lines, for narrow inspector rails. Defaults to dense (1-line desktop, 2-line phone). */
  readonly layout?: 'dense' | 'stacked';
  readonly onClick?: () => void;
}

/** The state glyph, or the row's own icon, that leads a StatusRow or FlatGroup header. */
function RowLead({ tone, icon, size = 16, animate = true }: { readonly tone?: StatusTone | undefined; readonly icon?: IconName | undefined; readonly size?: 14 | 16; readonly animate?: boolean }) {
  if (tone) return <StatusIcon tone={tone} size={size} animate={animate} />;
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
function DenseStatusRow({ tone, icon, code, title, workType, meta, link, cue, badge, phoneBadgeLine, actions, onClick }: StatusRowProps) {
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
      <div className={cn('col-start-2 row-start-2 flex min-w-0 items-center gap-2 whitespace-nowrap md:max-w-[55%] md:gap-3.5', phoneBadgeLine && 'max-md:flex-wrap max-md:gap-y-1', CAPTION)}>
        {workType ? <span className="md:[@media(max-width:1100px)]:hidden"><WorkTypeLabel type={workType} /></span> : null}
        {meta != null ? <span className="truncate md:[@media(max-width:1100px)]:hidden">{meta}</span> : null}
        {cue != null ? <span className="shrink-0">{cue}</span> : null}
        {badge != null ? <span className={cn('max-md:order-first max-w-[65%] shrink-0 truncate only:max-w-full md:[@media(max-width:1100px)]:max-w-full md:min-w-16 md:text-right', phoneBadgeLine && 'max-md:max-w-full max-md:basis-full max-md:whitespace-normal')}>{badge}</span> : null}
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
  /** `bar`: a framed, full-width header whose whole surface toggles the group. */
  readonly variant?: 'plain' | 'bar' | undefined;
  readonly children?: ReactNode;
}

/** Accessible group of flat rows: optional 14px status/neutral icon or leading cue, label, muted tabular count, optional collapse toggle and trailing actions. */
export function FlatGroup({ variant = 'plain', ...props }: FlatGroupProps) {
  return variant === 'bar' ? <BarGroup {...props} /> : <PlainGroup {...props} />;
}

/** `actions` sits beside the toggle, never inside it, so pressing one leaves the group as it is. */
function BarGroup({ label, count, tone, icon, leading, expanded = true, onToggle, actions, className, children }: Omit<FlatGroupProps, 'variant'>) {
  return (
    <section aria-label={label} className={cn('flex min-w-0 shrink-0 flex-col gap-1 pt-2 first:pt-0', className)}>
      <div data-slot="flat-group-bar" className="flex h-9 shrink-0 items-center gap-2 rounded-lg border border-edge bg-card/70 has-[>h3>button:hover]:bg-secondary">
        <h3 className="m-0 h-full min-w-0 flex-1">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={onToggle}
            className="flex size-full min-w-0 cursor-pointer touch-target items-center gap-2 rounded-lg px-2.5 text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
          >
            <Icon name="chevron-down" size={14} className={cn('shrink-0 text-muted-foreground transition-transform duration-150', !expanded && '-rotate-90')} />
            {leading ?? <RowLead tone={tone} icon={icon} size={14} animate={false} />}
            <span className="min-w-0 truncate text-[13px] font-semibold">{label}</span>
            {count != null ? <span className="inline-flex h-[18px] min-w-5 shrink-0 items-center justify-center rounded-full bg-secondary px-1.5 text-[11px] font-bold tabular-nums text-muted-foreground">{count}</span> : null}
          </button>
        </h3>
        {actions ? <span className="flex shrink-0 items-center gap-2 pr-1">{actions}</span> : null}
      </div>
      {children}
    </section>
  );
}

function PlainGroup({ label, count, tone, icon, leading, expanded, onToggle, actions, className, children }: Omit<FlatGroupProps, 'variant'>) {
  const lead = leading ?? <RowLead tone={tone} icon={icon} size={14} animate={false} />;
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
  /** page: whole view. panel: a section inside a populated page. inline: one muted line. All centered and frameless. */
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
  if (size === 'inline') return <div role={announcement} className={cn('w-full px-4 py-6 text-center text-xs', text)}>{description}</div>;
  return (
    <div
      role={announcement}
      {...(size === 'page' ? { 'data-empty-state': 'page' } : {})}
      className={cn('flex w-full flex-1 flex-col items-center justify-center gap-1 px-6 py-8 text-center', tone === 'error' && text)}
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

interface PanelHeaderProps {
  readonly title?: ReactNode;
  readonly count?: number | string | undefined;
  readonly leading?: ReactNode;
  readonly actions?: ReactNode;
  readonly className?: string | undefined;
}

/** Calm sticky header bar shared by docked `SidePanel`s and elevated `SurfacePanel`s. */
export function PanelHeader({ title, count, leading, actions, className }: PanelHeaderProps) {
  return (
    <div className={cn('flex min-h-11 shrink-0 items-center gap-2 border-b border-edge bg-background/95 px-4 py-2 backdrop-blur-sm', className)}>
      {leading}
      {title != null && (
        <h3 className="m-0 min-w-0 truncate text-[13px] leading-5 font-semibold tracking-tight text-foreground">
          {title}
        </h3>
      )}
      {count != null && (
        <span className="shrink-0 text-xs font-medium tabular-nums text-muted-foreground">{count}</span>
      )}
      {actions != null && <div className="ml-auto flex shrink-0 items-center gap-1.5">{actions}</div>}
    </div>
  );
}

interface SidePanelProps {
  readonly 'aria-label': string;
  readonly side?: 'left' | 'right';
  readonly header?: ReactNode;
  readonly footer?: ReactNode;
  /** Flush lets a `FlatList` control its own horizontal gutter inside the panel. */
  readonly flush?: boolean;
  readonly className?: string | undefined;
  readonly bodyClassName?: string | undefined;
  readonly children: ReactNode;
}

/**
 * Reusable matte docked workspace panel (`bg-background` separated by a 1px `--hairline`).
 * Designed for inspectors, walkthroughs, and detail sidebars beside canvases or lists.
 */
export function SidePanel({
  'aria-label': ariaLabel,
  side = 'right',
  header,
  footer,
  flush = false,
  className,
  bodyClassName,
  children,
}: SidePanelProps) {
  return (
    <aside
      aria-label={ariaLabel}
      className={cn(
        'flex min-h-0 flex-col bg-background',
        side === 'right' ? 'border-hairline lg:border-l' : 'border-hairline lg:border-r',
        className,
      )}
    >
      {header}
      <div className={cn('chat-scroll min-h-0 flex-1 overflow-y-auto', flush ? 'px-2 py-2' : 'px-4 py-3', bodyClassName)}>
        {children}
      </div>
      {footer ? <div className="shrink-0 border-t border-edge bg-background px-4 py-2.5">{footer}</div> : null}
    </aside>
  );
}

interface SurfacePanelProps {
  readonly 'aria-label'?: string | undefined;
  readonly header?: ReactNode;
  readonly flush?: boolean;
  readonly className?: string | undefined;
  readonly bodyClassName?: string | undefined;
  readonly children: ReactNode;
}

/**
 * Reusable elevated matte panel (`rounded-lg border border-edge bg-card/85`) for summary cards,
 * diagram stages, and structured data surfaces without heavy nested borders.
 */
export function SurfacePanel({
  'aria-label': ariaLabel,
  header,
  flush = false,
  className,
  bodyClassName,
  children,
}: SurfacePanelProps) {
  return (
    <section
      aria-label={ariaLabel}
      className={cn('flex min-w-0 flex-col overflow-hidden rounded-lg border border-edge bg-card/85', className)}
    >
      {header}
      <div className={cn('min-h-0 min-w-0', !flush && 'px-4 py-3', bodyClassName)}>
        {children}
      </div>
    </section>
  );
}

interface PanelSectionProps {
  readonly title: string;
  readonly count?: number | string | undefined;
  readonly meta?: ReactNode;
  /** `plain` sits frameless on the panel ground; `inset` frames grouped code, metadata or forms cleanly. */
  readonly variant?: 'plain' | 'inset';
  readonly className?: string | undefined;
  readonly children: ReactNode;
}

/** Standard section heading + content rhythm inside any `SidePanel`, `SurfacePanel`, or `Sheet`. */
export function PanelSection({ title, count, meta, variant = 'plain', className, children }: PanelSectionProps) {
  return (
    <section aria-label={title} className={cn('space-y-2', className)}>
      <div className="flex items-center gap-2">
        <h4 className="m-0 min-w-0 truncate relay-overline text-muted-foreground">{title}</h4>
        {count != null && <span className="shrink-0 text-xs font-medium tabular-nums text-muted-foreground">{count}</span>}
        {meta != null && <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">{meta}</span>}
      </div>
      {variant === 'inset' ? (
        <div className="rounded-md border border-edge bg-card/65 p-3">{children}</div>
      ) : (
        children
      )}
    </section>
  );
}

interface PanelToolbarProps {
  readonly 'aria-label'?: string | undefined;
  readonly role?: 'toolbar' | undefined;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}

/** Unified calm single-row workspace bar (`bg-background` with a crisp `1px border-edge`). */
export function PanelToolbar({ 'aria-label': ariaLabel, role, className, children }: PanelToolbarProps) {
  return (
    <div
      role={role}
      aria-label={ariaLabel}
      className={cn('flex shrink-0 flex-wrap items-center gap-2 border-b border-edge bg-background px-4 py-2', className)}
    >
      {children}
    </div>
  );
}

/** Centred, bounded column for full-canvas empty, scanning, and error states (consistent from 390px to ultrawide). */
export function CenteredPanel({
  width = 'md',
  children,
}: {
  readonly width?: 'md' | 'lg';
  readonly children: ReactNode;
}) {
  return (
    <div className="grid min-h-0 flex-1 place-items-start overflow-auto p-4 md:place-items-center md:p-6">
      <div className={cn('flex w-full flex-col gap-3', width === 'lg' ? 'max-w-xl' : 'max-w-md')}>
        {children}
      </div>
    </div>
  );
}
