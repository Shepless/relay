import type { ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { Icon, type IconName } from './Icon';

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

interface BannerProps {
  readonly icon?: IconName;
  readonly tone?: 'info' | 'warning' | 'destructive';
  /** Notice text; wraps cleanly so errors and warnings are never clipped to one line. */
  readonly children: ReactNode;
  /** size="sm" buttons. */
  readonly actions?: ReactNode;
}

const BANNER_TONE: Readonly<Record<NonNullable<BannerProps['tone']>, { readonly surface: string; readonly icon: string }>> = {
  info: { surface: 'border-hairline bg-card', icon: 'text-muted-foreground' },
  warning: { surface: 'border-warning/30 bg-warning/10', icon: 'text-warning' },
  destructive: { surface: 'border-destructive/30 bg-destructive/10', icon: 'text-destructive' },
};

/** A full-width notice under the top bar that applies to the whole page. */
export function Banner({ icon = 'lightbulb', tone = 'info', children, actions }: BannerProps) {
  const style = BANNER_TONE[tone];
  return (
    <div data-tone={tone} className={cn('flex min-h-11 shrink-0 flex-wrap items-start gap-2.5 border-b px-4 py-2 text-[13px]', style.surface)}>
      <Icon name={icon} className={cn('mt-0.5 shrink-0', style.icon)} />
      <span className="min-w-0 flex-1 whitespace-normal wrap-anywhere">{children}</span>
      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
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

/** The loading placeholder. Lists load as skeleton rows, never a centred spinner in a populated page. `className` carries the width and height: "h-3 w-1/2". */
export function Skeleton({ className }: { readonly className?: string }) {
  return <div className={cn('rounded-sm bg-secondary shimmer shrink-0', className)} aria-hidden="true" />;
}
