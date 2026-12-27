import { projectDisplayName } from '@relay-v3/contract';
import { useState, type KeyboardEvent, type ReactNode } from 'react';
import { homeHref, navigate, projectHref } from '../layouts/nav';
import type { ViewValue } from '../transport/ws';
import { cn } from '../ui/cn';
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '../ui/popover';
import { AttentionCount, ProjectIconImage, type Attention } from './relay/Badge';
import { Skeleton } from './relay/Extras';
import { Icon } from './relay/Icon';
import { StatusDot } from './relay/Status';

interface Props {
  readonly choices: { readonly projects: ViewValue<'projects'>['projects'] | null; readonly error: string | null } | undefined;
  readonly attention?: ReadonlyMap<string, Attention> | undefined;
  readonly projectId: string | null;
  readonly title: string;
  readonly onNavigate: () => void;
  readonly onOpenQuickSwitcher?: (() => void) | undefined;
  readonly phone?: boolean;
}

type TileTone = 'active' | 'inactive' | 'bare';

const TILE_TONE: Readonly<Record<TileTone, string>> = {
  active: 'bg-foreground/16 text-foreground',
  inactive: 'bg-secondary text-muted-foreground ring-1 ring-inset ring-raised-edge',
  bare: 'text-muted-foreground',
};

const FOCUS_INSET = 'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary';
const ROW_GRID = 'grid grid-cols-[16px_20px_minmax(0,1fr)_auto] items-center gap-x-2 pr-2 pl-1.5';
const SKELETON_WIDTHS = ['w-[70%]', 'w-[52%]', 'w-[62%]'] as const;

function Tile({ tone, active = false, children }: { readonly tone: TileTone; readonly active?: boolean; readonly children: ReactNode }) {
  return (
    <span
      aria-hidden
      className={cn(
        'grid size-5 shrink-0 place-items-center overflow-hidden rounded-[5px] text-[11px] leading-none font-semibold',
        TILE_TONE[tone],
        tone === 'bare' && active && 'text-foreground',
      )}
    >
      {children}
    </span>
  );
}

/** The project's High count, else how much is running. */
function ActivityCount({ attention, active }: { readonly attention: Attention | undefined; readonly active: number }) {
  if (attention && (attention.high > 0 || attention.stale || (attention.unknown && active === 0))) return <AttentionCount attention={attention} />;
  if (active <= 0) return null;
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-muted-foreground tabular-nums" aria-label={`${active} active`}>
      <StatusDot tone="building" />
      {active}
    </span>
  );
}

interface MenuRowProps {
  readonly active?: boolean;
  readonly phone: boolean;
  readonly tile: ReactNode;
  readonly label: string;
  readonly trailing?: ReactNode;
  readonly onClick: () => void;
}

function MenuRow({ active = false, phone, tile, label, trailing, onClick }: MenuRowProps) {
  return (
    <button
      type="button"
      role="menuitem"
      aria-current={active ? 'page' : undefined}
      onClick={onClick}
      className={cn(
        ROW_GRID,
        'w-full cursor-pointer rounded-sm text-left font-medium text-foreground transition-colors duration-100',
        'touch-target hover:bg-secondary',
        FOCUS_INSET,
        phone ? 'min-h-11 text-[15px]' : 'min-h-[30px] text-[13px]',
        active && 'bg-selected font-semibold hover:bg-selected',
      )}
    >
      <span className="grid size-4 shrink-0 place-items-center">
        {active && <Icon name="check" size={14} className="text-foreground" />}
      </span>
      {tile}
      <span className="min-w-0 truncate">{label}</span>
      {trailing ?? <span aria-hidden />}
    </button>
  );
}

interface ProjectListProps {
  readonly choices: Props['choices'];
  readonly attention: Props['attention'];
  readonly projectId: string | null;
  readonly phone: boolean;
  readonly onPick: (id: string) => void;
}

function ProjectList({ choices, attention, projectId, phone, onPick }: ProjectListProps) {
  if (choices?.error) {
    return (
      <div role="alert" className="grid grid-cols-[20px_minmax(0,1fr)] gap-x-2.5 px-2 py-[7px] text-muted-foreground">
        <Icon name="circle-alert" size={16} className="mt-0.5 text-destructive" />
        <div className="min-w-0">
          <p className="font-medium text-foreground">Couldn&apos;t load projects</p>
          <p className="text-xs break-words">{choices.error}</p>
        </div>
      </div>
    );
  }
  if (!choices?.projects) {
    return (
      <div role="status" aria-label="Loading projects" className="space-y-0.5">
        {SKELETON_WIDTHS.map((width) => (
          <div key={width} className={cn(ROW_GRID, phone ? 'min-h-11' : 'min-h-[30px]')}>
            <span aria-hidden />
            <Skeleton className="size-5 rounded-[5px]" />
            <Skeleton className={cn('h-2.5 rounded-[4px]', width)} />
            <span aria-hidden />
          </div>
        ))}
      </div>
    );
  }
  if (choices.projects.length === 0) {
    return (
      <div role="status" className="px-2 py-2 text-muted-foreground">
        <p className="font-medium text-foreground">No projects yet</p>
        <p className="text-xs">Add a repository to get started.</p>
      </div>
    );
  }
  return (
    <div className="space-y-0.5">
      {choices.projects.map(({ projectId: id, path, summary, iconUrl }) => {
        const name = projectDisplayName(summary.title, path);
        const active = id === projectId;
        return (
          <MenuRow
            key={id}
            active={active}
            phone={phone}
            tile={<Tile tone={active ? 'active' : 'inactive'}><ProjectIconImage iconUrl={iconUrl} fallback={name[0]?.toUpperCase()} /></Tile>}
            label={name}
            trailing={<ActivityCount attention={attention?.get(id)} active={summary.active} />}
            onClick={() => onPick(id)}
          />
        );
      })}
    </div>
  );
}

function nextMenuIndex(key: string, current: number, length: number): number | null {
  if (length === 0) return null;
  if (key === 'ArrowDown') return current < 0 ? 0 : (current + 1) % length;
  if (key === 'ArrowUp') return current < 0 ? length - 1 : (current - 1 + length) % length;
  if (key === 'Home') return 0;
  if (key === 'End') return length - 1;
  return null;
}

function focusInitialMenuItem(event: Event): void {
  const content = event.currentTarget;
  if (!(content instanceof HTMLElement)) return;
  const target = content.querySelector<HTMLButtonElement>('[role="menuitem"][aria-current="page"]')
    ?? content.querySelector<HTMLButtonElement>('[role="menuitem"]:not([disabled])');
  if (!target) return;
  event.preventDefault();
  target.focus();
}

function SearchSegment({ phone, disabled, onClick }: { readonly phone: boolean; readonly disabled: boolean; readonly onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label="Quick switcher"
      aria-haspopup="dialog"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'flex shrink-0 cursor-pointer items-center gap-[5px] rounded-r-md text-muted-foreground transition-colors hover:bg-hairline hover:text-foreground',
        'touch-target disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent disabled:hover:text-muted-foreground',
        FOCUS_INSET,
        phone ? 'h-11 w-11 justify-center px-0' : 'h-8 px-[7px]',
      )}
    >
      <Icon name="search" size={phone ? 16 : 14} />
      {!phone && (
        <kbd className="rounded-[4px] bg-secondary px-1 py-[3px] font-sans text-[11px] leading-none font-medium text-muted-foreground">
          ⌘K
        </kbd>
      )}
    </button>
  );
}

/** The trigger's tile: a house on Home, else the open project's icon or initial. */
function TriggerTile({ choices, projectId, title }: Pick<Props, 'choices' | 'projectId' | 'title'>) {
  const iconUrl = choices?.projects?.find((project) => project.projectId === projectId)?.iconUrl;
  return (
    <Tile tone="active">
      {projectId === null ? <Icon name="house" size={12} /> : <ProjectIconImage iconUrl={iconUrl} fallback={title[0]?.toUpperCase()} />}
    </Tile>
  );
}

export function ContextSwitcher({ choices, attention, projectId, title, onNavigate, onOpenQuickSwitcher, phone = false }: Props) {
  const [open, setOpen] = useState(false);
  const go = (href: string) => {
    setOpen(false);
    onNavigate();
    navigate(href);
  };
  const openSearch = () => {
    setOpen(false);
    onNavigate();
    onOpenQuickSwitcher?.();
  };
  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])'));
    const next = nextMenuIndex(event.key, items.indexOf(document.activeElement as HTMLButtonElement), items.length);
    if (next === null) return;
    event.preventDefault();
    items[next]?.focus();
  };
  const isHome = projectId === null;
  const loading = !choices?.projects && !choices?.error;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <div
          data-slot="context-switcher-strip"
          className={cn(
            'flex min-w-0 flex-1 items-stretch rounded-md bg-track ring-1 ring-inset ring-edge',
            phone ? 'h-11' : 'h-8',
          )}
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-haspopup="menu"
              aria-label={`Switch project: ${title}`}
              className={cn(
                'flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-l-md pr-1.5 pl-[9px] text-left font-semibold text-foreground transition-colors hover:bg-hairline aria-expanded:bg-hairline',
                'touch-target',
                FOCUS_INSET,
                phone ? 'h-11 text-[15px]' : 'h-8 text-sm',
              )}
            >
              <TriggerTile choices={choices} projectId={projectId} title={title} />
              <span className="min-w-0 flex-1 truncate">{title}</span>
              <Icon name="chevron-down" size={14} className="text-muted-foreground" />
            </button>
          </PopoverTrigger>
          <span aria-hidden className={cn('w-px shrink-0 bg-hairline', phone ? 'my-2.5' : 'my-[7px]')} />
          <SearchSegment phone={phone} disabled={!onOpenQuickSwitcher} onClick={openSearch} />
        </div>
      </PopoverAnchor>
      <PopoverContent
        variant="menu"
        role="menu"
        aria-label="Projects"
        aria-busy={loading || undefined}
        collisionPadding={10}
        onKeyDown={onMenuKeyDown}
        onOpenAutoFocus={focusInitialMenuItem}
        className={cn(
          'rounded-[11px] p-[5px]',
          phone ? 'w-[var(--radix-popover-trigger-width)] text-[15px]' : 'w-[228px] text-[13px]',
        )}
      >
        <MenuRow
          active={isHome}
          phone={phone}
          tile={<Tile tone="bare" active={isHome}><Icon name="house" size={14} /></Tile>}
          label="Home"
          onClick={() => go(homeHref())}
        />
        <div role="separator" className="-mx-[5px] my-[5px] h-px bg-edge" />
        <ProjectList choices={choices} attention={attention} projectId={projectId} phone={phone} onPick={(id) => go(projectHref(id, 'lead'))} />
        <div role="separator" className="-mx-[5px] my-[5px] h-px bg-edge" />
        <MenuRow
          phone={phone}
          tile={<Tile tone="bare"><Icon name="plus" size={14} /></Tile>}
          label="Add project"
          onClick={() => go(homeHref({ add: '1' }))}
        />
      </PopoverContent>
    </Popover>
  );
}
