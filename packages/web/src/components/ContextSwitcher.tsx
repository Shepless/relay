import { useState, type ReactNode } from 'react';
import { homeHref, navigate, projectHref } from '../layouts/nav';
import type { ViewValue } from '../transport/ws';
import { cn } from '../ui/cn';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { Icon } from './relay/Icon';
import { StatusDot } from './relay/Status';

interface Props {
  choices: { projects: ViewValue<'projects'>['projects'] | null; error: string | null } | undefined;
  projectId: string | null;
  title: string;
  onNavigate: () => void;
}

type TileTone = 'trigger' | 'active' | 'inactive' | 'plain';

const TILE_TONE: Readonly<Record<TileTone, string>> = {
  trigger: 'border border-raised-edge bg-selected text-sm text-foreground',
  active: 'border border-primary/40 bg-primary/15 text-xs text-primary',
  inactive: 'border border-hairline bg-secondary text-xs text-muted-foreground',
  plain: '',
};

const ROW = 'w-full justify-start gap-2.5 rounded-[10px] px-2.5';
const ACTIVE_ROW = 'bg-selection font-semibold text-foreground ring-1 ring-inset ring-primary/35 hover:bg-selection';

function Tile({ tone, children }: { readonly tone: TileTone; readonly children: ReactNode }) {
  return (
    <span aria-hidden className={cn('grid size-6 shrink-0 place-items-center rounded-md font-semibold', TILE_TONE[tone])}>
      {children}
    </span>
  );
}

function ActivityCount({ waiting, active }: { readonly waiting: number; readonly active: number }) {
  const count = waiting || active;
  if (count <= 0) return null;
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-muted-foreground tabular-nums"
      aria-label={`${count} ${waiting > 0 ? 'waiting' : 'active'}`}
    >
      <StatusDot tone={waiting > 0 ? 'needs_user' : 'building'} />
      {count}
    </span>
  );
}

export function ContextSwitcher({ choices, projectId, title, onNavigate }: Props) {
  const [open, setOpen] = useState(false);
  const go = (href: string) => {
    setOpen(false);
    onNavigate();
    navigate(href);
  };
  const isHome = projectId === null;
  const rowProps = (active: boolean) => ({
    className: cn(ROW, active && ACTIVE_ROW),
    'aria-current': active ? ('page' as const) : undefined,
  });
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="md" iconRight="chevron-down" aria-label={`Switch project: ${title}`}
          className="min-w-0 flex-1 justify-start rounded-md px-1 text-[15px] font-semibold text-foreground">
          <Tile tone="trigger">{isHome ? <Icon name="house" size={14} /> : title[0]?.toUpperCase()}</Tile>
          <span className="truncate">{title}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent variant="menu" aria-label="Projects" collisionPadding={10}>
        <Button variant="ghost" size="sm" {...rowProps(isHome)} onClick={() => go(homeHref())}>
          <Tile tone={isHome ? 'active' : 'plain'}><Icon name="house" size={14} /></Tile>
          <span className="flex-1 truncate text-left">Home</span>
          {isHome && <Icon name="check" size={14} className="shrink-0 text-primary" />}
        </Button>
        <div className="my-1 space-y-1 border-y border-hairline py-1">
          {choices?.projects ? choices.projects.map(({ projectId: id, summary }) => {
            const name = summary.title || id;
            const active = id === projectId;
            return (
              <Button key={id} variant="ghost" size="sm" {...rowProps(active)} onClick={() => go(projectHref(id, 'lead'))}>
                <Tile tone={active ? 'active' : 'inactive'}>{name[0]?.toUpperCase()}</Tile>
                <span className="flex-1 truncate text-left">{name}</span>
                <ActivityCount waiting={summary.needs + summary.releaseReady} active={summary.active} />
                {active && <Icon name="check" size={14} className="shrink-0 text-primary" />}
              </Button>
            );
          }) : choices?.error ? <p role="alert" className="break-words p-2">{choices.error}</p> : <Skeleton className="h-7" />}
          {choices?.projects?.length === 0 && <p role="status" className="p-2 text-muted-foreground">No projects yet</p>}
        </div>
        <Button variant="ghost" size="sm" className={ROW} onClick={() => go(homeHref({ add: '1' }))}>
          <Tile tone="plain"><Icon name="plus" size={14} /></Tile>
          <span className="flex-1 truncate text-left">Add project</span>
        </Button>
      </PopoverContent>
    </Popover>
  );
}
