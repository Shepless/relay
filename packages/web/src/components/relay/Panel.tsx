import { Fragment, type KeyboardEvent, type ReactNode } from 'react';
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
        <header className="flex min-h-11 items-center gap-2 border-b border-hairline px-4 text-[13px] font-semibold">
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
  /** 52px minimum for touch lists. */
  readonly touch?: boolean;
  /** Top-align the children, for rows whose text wraps. */
  readonly top?: boolean;
  readonly className?: string;
  readonly onClick?: () => void;
  readonly children: ReactNode;
}

export function PanelRow({ touch, top, className, onClick, children }: PanelRowProps) {
  return (
    <div {...pressable(onClick)} className={cn('flex min-w-0 gap-3 px-4', ROW_FOCUS, top ? 'items-start py-3' : 'items-center py-2', touch ? 'min-h-13' : 'min-h-12', onClick && 'cursor-pointer hover:bg-secondary active:bg-foreground/12', className)}>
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

const TILE_SIZE = { sm: 'size-6', md: 'size-7', lg: 'size-10 text-foreground' } as const;
const TILE_ICON = { sm: 12, md: 14, lg: 18 } as const;

interface IconTileProps {
  readonly icon: IconName;
  /** attention: amber wash, for LeadRail items waiting on the owner. */
  readonly tone?: 'neutral' | 'attention';
  readonly size?: keyof typeof TILE_SIZE;
}

export function IconTile({ icon, tone = 'neutral', size = 'md' }: IconTileProps) {
  return (
    <span className={cn('grid shrink-0 place-items-center rounded-md', tone === 'attention' ? 'bg-warning/12 text-warning' : 'bg-secondary text-muted-foreground', TILE_SIZE[size])}>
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
  /** A time or cue just before the badge: "4m 12s", "Ready". */
  readonly cue?: ReactNode;
  /** One StatusBadge with icon={false}. */
  readonly badge?: ReactNode;
  /** Shown at the far right; on desktop reveal on hover or focus, on touch use a chevron. */
  readonly actions?: ReactNode;
  /** stacked: for touch. The title wraps and the code, work type, badge and cue sit on a second line. */
  readonly layout?: 'inline' | 'stacked';
  readonly onClick?: () => void;
}

/** The state glyph, or the row's own icon, that leads a StatusRow. */
function RowLead({ tone, icon }: { readonly tone?: StatusTone | undefined; readonly icon?: IconName | undefined }) {
  if (tone) return <StatusIcon tone={tone} />;
  return icon ? <Icon name={icon} className="text-muted-foreground" /> : null;
}

const CAPTION = 'text-xs tabular-nums text-muted-foreground';

function StackedStatusRow({ tone, icon, code, title, workType, meta, cue, badge, actions, onClick }: StatusRowProps) {
  return (
    <div {...pressable(onClick)} className={cn('flex min-h-13 min-w-0 items-start gap-3 px-4 py-3', ROW_FOCUS, onClick && 'cursor-pointer active:bg-foreground/12')}>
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

function InlineStatusRow({ tone, icon, code, title, workType, meta, cue, badge, actions, onClick }: StatusRowProps) {
  return (
    <div {...pressable(onClick)} className={cn('flex min-h-12 min-w-0 items-center gap-3 px-4 py-2', ROW_FOCUS, onClick && 'cursor-pointer hover:bg-secondary active:bg-foreground/12')}>
      <RowLead tone={tone} icon={icon} />
      {code != null ? <span className={cn('shrink-0', CAPTION)}>{code}</span> : null}
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="label truncate">{title}</span>
        {workType || meta ? (
          <span className="small flex items-center gap-1.5 text-muted-foreground">
            {workType ? <WorkTypeLabel type={workType} /> : null}
            {workType && meta ? <span>·</span> : null}
            {meta ? <span className={cn('truncate', CAPTION)}>{meta}</span> : null}
          </span>
        ) : null}
      </div>
      {cue != null ? <span className={cn('shrink-0', CAPTION)}>{cue}</span> : null}
      {badge}
      {actions}
    </div>
  );
}

export function StatusRow({ layout = 'inline', ...row }: StatusRowProps) {
  return layout === 'stacked' ? <StackedStatusRow {...row} /> : <InlineStatusRow {...row} />;
}

interface EmptyStateProps {
  /** page: whole view, no frame. panel: dashed frame inside a populated page. inline: one muted line. */
  readonly size?: 'page' | 'panel' | 'inline';
  /** The screen's own nav icon. Not used for inline. */
  readonly icon?: IconName;
  readonly title?: string;
  /** One sentence: what will appear here and what creates it. */
  readonly description: string;
  /** At most one Button: the page's primary action. */
  readonly action?: ReactNode;
  readonly role?: 'status';
}

export function EmptyState({ size = 'page', icon, title, description, action, role }: EmptyStateProps) {
  if (size === 'inline') return <div role={role} className="w-full rounded-lg border border-dashed border-input p-4 text-center text-xs text-muted-foreground">{description}</div>;
  return (
    <div
      role={role}
      {...(size === 'page' ? { 'data-empty-state': 'page' } : {})}
      className={cn('flex w-full flex-col items-center gap-1 text-center', size === 'panel' ? 'justify-center rounded-lg border border-dashed border-input p-4' : 'flex-1 justify-center px-6 py-8')}
    >
      {icon ? (
        <span className="mb-2">
          <IconTile icon={icon} size="lg" />
        </span>
      ) : null}
      {title ? <span className="title">{title}</span> : null}
      <span className="small max-w-90 text-muted-foreground">{description}</span>
      {action ? <span className="mt-3">{action}</span> : null}
    </div>
  );
}

interface StepTrackStep {
  readonly label: string;
  readonly state: 'done' | 'active' | 'needs_user' | 'failed' | 'pending';
  /** When given, the step is a button (opening what it did); without it, plain text. */
  readonly onClick?: () => void;
}

const STEP_TONE: Readonly<Record<StepTrackStep['state'], StatusTone>> = { done: 'completed', active: 'building', needs_user: 'needs_user', failed: 'failed', pending: 'planned' };

function StepLabel({ step }: { readonly step: StepTrackStep }) {
  const look = cn('inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap', step.state === 'pending' ? 'text-muted-foreground' : 'text-foreground');
  const content = <><StatusIcon tone={STEP_TONE[step.state]} />{step.label}</>;
  if (step.onClick === undefined) return <span className={look}>{content}</span>;
  return (
    <button type="button" onClick={step.onClick} className={cn(look, 'cursor-pointer rounded-sm hover:text-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11')}>
      {content}
    </button>
  );
}

/** Each step shows the same glyph the state has everywhere else (StatusIcon). */
export function StepTrack({ steps }: { readonly steps: readonly StepTrackStep[] }) {
  return (
    <div className="flex items-center">
      {steps.map((step, index) => (
        // a label may repeat in one track, so the position is part of the key
        <Fragment key={`${step.label}-${index}`}>
          {index > 0 ? <span className={cn('mx-2.5 h-px min-w-3 flex-1', steps[index - 1]?.state === 'done' && step.state !== 'pending' ? 'bg-success/55' : 'bg-border')} /> : null}
          <StepLabel step={step} />
        </Fragment>
      ))}
    </div>
  );
}
