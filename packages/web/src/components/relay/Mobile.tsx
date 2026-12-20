import type { ReactNode } from 'react';
import { useHeaderSlot, useMobileBack } from '../../layouts/header-slot';
import { navigate, useDrillDirection, useDrillTargetKey } from '../../layouts/nav';
import { cn } from '../../ui/cn';
import { Icon } from './Icon';
import { PageHeader } from './Shell';
import { IconButton } from './Button';

/** A touch list row used inside picker Sheets. */
export function PickRow({ leading, children, trailing, selected, onClick }: { readonly leading?: ReactNode; readonly children: ReactNode; readonly trailing?: ReactNode; readonly selected?: boolean; readonly onClick?: () => void }) {
  return (
    <button type="button" onClick={onClick} aria-current={selected || undefined} className="flex min-h-11 w-full items-center gap-3 px-4 text-left active:bg-foreground/12 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary">
      {leading}
      <span className="min-w-0 flex-1 truncate text-sm leading-5 font-medium">{children}</span>
      {trailing}
      {selected ? <Icon name="check" size={18} className="text-primary" /> : null}
    </button>
  );
}

/** A top-bar title that opens a picker Sheet (mobile Settings sections, the chat list). */
export function PickerTitle({ children, leading, onClick }: { readonly children: ReactNode; readonly leading?: ReactNode; readonly onClick?: () => void }) {
  return (
    <button type="button" aria-haspopup="dialog" onClick={onClick} className="title flex h-11 min-w-0 items-center gap-1.5 rounded-md focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary">
      {leading}
      <span className="truncate">{children}</span>
      <Icon name="chevrons-up-down" size={14} className="shrink-0 text-muted-foreground" />
    </button>
  );
}

function BodyPane({ children, flush, end, dir }: { readonly children: ReactNode; readonly flush?: boolean | undefined; readonly end?: boolean | undefined; readonly dir: 'push' | 'pop' | null }) {
  // `mt-auto` on the first child, not `justify-end` on the scroller: a justified overflow clips its start above the scroll top
  return (
    <div
      data-dir={dir ?? undefined}
      className={cn(
        'flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto [&>*]:shrink-0',
        !flush && 'p-4',
        end && '[&>*:first-child]:mt-auto',
        dir && 'motion-drill',
      )}
    >
      {children}
    </div>
  );
}

/** The scrolling body of a mobile screen; `end` sits a short body at the bottom while a tall one still scrolls from its top. */
export function MobileBody({ children, flush, end }: { readonly children: ReactNode; readonly flush?: boolean | undefined; readonly end?: boolean }) {
  return <BodyPane flush={flush} end={end} dir={useDrillDirection()}>{children}</BodyPane>;
}

/** Sticky action bar above the tab bar. */
export function MobileFooter({ children }: { readonly children: ReactNode }) {
  return <div className="flex shrink-0 gap-2 border-t border-border bg-background px-4 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] [&>button]:flex-1">{children}</div>;
}

interface DrillPageProps {
  /** The item's name (or short code/breadcrumb when `header` renders the full wrapped title); it becomes the top-bar title. */
  readonly title: ReactNode;
  /** The parent list's name, shown beside the back arrow. */
  readonly backLabel: string;
  /** The parent list's route (a hash link): Back goes there. */
  readonly backTo: string;
  /** Right side of the back bar: the item's status. */
  readonly meta?: ReactNode;
  /** IconButton size="md", at most two. */
  readonly actions?: ReactNode;
  /** Full wrapped detail header rendered once above the scrolling body. */
  readonly header?: ReactNode;
  /** Fixed row below `header` (such as segmented tabs) above the scrolling body. */
  readonly below?: ReactNode;
  /** Sticky buttons for the item's own actions. */
  readonly footer?: ReactNode;
  /** Sheets that belong to this page. */
  readonly overlays?: ReactNode;
  /** flush: the body sets its own padding. */
  readonly flush?: boolean;
  readonly children: ReactNode;
}

/**
 * The mobile half of MasterDetail: the page an item opens into from a list. Every list-to-item step on mobile uses
 * this (milestone, trigger, knowledge pack), so going in and coming back always works the same way.
 */
export function DrillPage({ title, backLabel, backTo, meta, actions, header, below, footer, overlays, flush, children }: DrillPageProps) {
  const slot = useHeaderSlot();
  const dir = useDrillDirection();
  const drillKey = useDrillTargetKey();
  useMobileBack({ label: backLabel, onBack: () => navigate(backTo) });
  return (
    <>
      <PageHeader title={title} meta={meta} actions={actions} />
      {slot === null && <DrillBar backLabel={backLabel} onBack={() => navigate(backTo)} meta={meta} />}
      <div key={drillKey} data-dir={dir ?? undefined} className={cn('flex min-h-0 flex-1 flex-col', dir && 'motion-drill')}>
        {header != null ? <div className="shrink-0">{header}</div> : null}
        {below != null ? <div className="shrink-0">{below}</div> : null}
        <BodyPane flush={flush} dir={null}>{children}</BodyPane>
      </div>
      {footer ? <MobileFooter>{footer}</MobileFooter> : null}
      {overlays}
    </>
  );
}

interface DrillBarProps {
  /** The parent list's name: "Agents". */
  readonly backLabel: string;
  readonly onBack?: () => void;
  readonly autoFocus?: boolean;
  /** Right side: an Unsaved indicator or a status badge. */
  readonly meta?: ReactNode;
}

/** Mobile: sits under the top bar when a list item has been opened. */
export function DrillBar({ backLabel, onBack, meta, autoFocus = false }: DrillBarProps) {
  return (
    <div className="flex h-11 shrink-0 items-center gap-1 pr-4 pl-1">
      <IconButton icon="arrow-left" label={`Back to ${backLabel}`} size="md" autoFocus={autoFocus} onClick={onBack} />
      <span className="flex-1 text-sm font-medium">{backLabel}</span>
      {meta}
    </div>
  );
}
