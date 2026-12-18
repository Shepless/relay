import { useState } from 'react';
import { homeHref, navigate, projectHref } from '../layouts/nav';
import type { ViewValue } from '../transport/ws';
import { cn } from '../ui/cn';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';

interface Props {
  choices: { projects: ViewValue<'projects'>['projects'] | null; error: string | null } | undefined;
  projectId: string | null;
  title: string;
  touch: boolean;
  onNavigate: () => void;
}

function Initial({ title }: { title: string }) {
  return <span aria-hidden className="grid size-6 shrink-0 place-items-center rounded-md border border-raised-edge bg-selected text-sm font-semibold text-foreground">{title[0]?.toUpperCase()}</span>;
}

export function ContextSwitcher({ choices, projectId, title, touch, onNavigate }: Props) {
  const [open, setOpen] = useState(false);
  const go = (href: string) => {
    setOpen(false);
    onNavigate();
    navigate(href);
  };
  const size = touch ? 'touch' : 'sm';
  const row = 'w-full justify-start gap-2.5 rounded-[10px] px-2.5 aria-current:bg-sidebar-accent aria-current:text-foreground';
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size={touch ? 'touch' : 'md'} iconRight="chevron-down" aria-label={`Switch project: ${title}`}
          className="min-w-0 flex-1 justify-start rounded-md px-1 text-[15px] font-semibold text-foreground">
          <Initial title={title} /><span className="truncate">{title}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent variant="menu" aria-label="Projects" collisionPadding={10}>
        <Button variant="ghost" size={size} className={row} icon="house" aria-current={projectId === null || undefined} onClick={() => go(homeHref())}>Home</Button>
        <div className="my-1 space-y-1 border-y border-hairline py-1">
          {choices?.projects ? choices.projects.map(({ projectId: id, summary }) => {
            const name = summary.title || id;
            const count = summary.needs || summary.active;
            return (
              <Button key={id} variant="ghost" size={size} className={row} aria-current={id === projectId || undefined} onClick={() => go(projectHref(id, 'lead'))}>
                <Initial title={name} /><span className="flex-1 truncate text-left">{name}</span>
                {count > 0 && <span className={cn('rounded-sm px-1 text-xs tabular-nums', summary.needs && 'bg-secondary')} aria-label={`${count} ${summary.needs ? 'waiting' : 'active'}`}>{count}</span>}
              </Button>
            );
          }) : choices?.error ? <p role="alert" className="break-words p-2">{choices.error}</p> : <Skeleton className="h-7" />}
          {choices?.projects?.length === 0 && <p role="status" className="p-2 text-muted-foreground">No projects yet</p>}
        </div>
        <Button variant="ghost" size={size} className={row} icon="plus" onClick={() => go(homeHref({ add: '1' }))}>Add project</Button>
      </PopoverContent>
    </Popover>
  );
}
