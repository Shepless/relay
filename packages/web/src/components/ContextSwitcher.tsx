import { type ComponentProps, useState } from 'react';
import { homeHref, navigate, projectHref } from '../layouts/nav';
import { useLastReady, useView } from '../transport/react';
import { cn } from '../ui/cn';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { Separator } from '../ui/separator';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { Monogram } from './relay/Badge';
import { Button } from './relay/Button';
import { Input } from './relay/Form';
import { Icon } from './relay/Icon';
import { Column, Text } from './relay/Layout';
import { PickRow } from './relay/Mobile';
import { StatusBadge } from './relay/Status';
import { ContextSwitcher as ContextButton } from './relay/Extras';
import { Sheet } from './relay/Templates';

const PROJECTS_VIEW = { name: 'projects' } as const;

const titleOf = (project: { readonly projectId: string; readonly summary: { readonly title: string } }): string => project.summary.title || project.projectId;

const ROW = 'flex h-9 w-full items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring';

/**
 * The brand column's one switcher: the Relay mark ("All projects") on Home or the project's monogram and name inside one,
 * opening a popover on a desktop and the same choices as a bottom sheet on a phone. Fed by the
 * host-wide `projects` view, so it wakes no engine.
 */
export function ContextSwitcher({ selected }: { readonly selected: string | null }) {
  const phone = useMediaQuery(BELOW_MD);
  const choices = useChoices(selected);
  return phone ? <PhoneSwitcher {...choices} /> : <DesktopSwitcher {...choices} />;
}

/** The project list and the owner's place in it, shared by both forms of the switcher. */
function useChoices(selected: string | null) {
  const view = useView(PROJECTS_VIEW);
  const last = useLastReady(view);
  const projects = last?.projects ?? [];
  const chosen = projects.find((project) => project.projectId === selected);
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const shown = needle === '' ? projects : projects.filter((project) => titleOf(project).toLowerCase().includes(needle));
  const note = noteOf(last === null ? view : null, projects.length, shown.length);
  // Closing is the caller's: the filter is cleared here with the move, so neither form reopens on a stale search.
  const go = (href: string) => {
    setQuery('');
    navigate(href);
  };
  return { chosen, shown, note, query, setQuery, go };
}

type Choices = ReturnType<typeof useChoices>;

/** The visible switcher button, shared by both forms: the project when inside one, else the Relay mark and "All projects". */
function Trigger({ chosen, ...rest }: { readonly chosen: Choices['chosen'] } & Omit<ComponentProps<typeof ContextButton>, 'label' | 'project'>) {
  const name = chosen === undefined ? null : titleOf(chosen);
  return name === null ? <ContextButton label="All projects" aria-label="Switch project" {...rest} /> : <ContextButton project={name} label={name} aria-label="Switch project" {...rest} />;
}

function DesktopSwitcher({ chosen, shown, note, query, setQuery, go }: Choices) {
  const [open, setOpen] = useState(false);
  const pick = (href: string) => {
    setOpen(false);
    go(href);
  };
  return (
    <>
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setQuery('');
        }}
      >
        <PopoverTrigger asChild>
          <Trigger chosen={chosen} />
        </PopoverTrigger>
        <PopoverContent align="start" className="flex w-72 max-w-[calc(100vw-1rem)] flex-col gap-1 p-1.5 text-sm">
          <p className="px-2 pt-1 pb-0.5 text-xs font-medium text-muted-foreground">Switch context</p>
          <button type="button" className={ROW} aria-current={chosen === undefined || undefined} onClick={() => pick(homeHref())}>
            <Icon name="house" className="text-muted-foreground" />
            <span className="flex-1 truncate">Home</span>
            {chosen === undefined && <Icon name="check" className="text-primary" />}
          </button>
          <Separator />
          <Text variant="overline" as="div" className="px-2 pt-1">Projects</Text>
          <Input aria-label="Find a project" placeholder="Find a project…" value={query} onChange={(event) => setQuery(event.target.value)} size="sm" />
          <ul aria-label="Projects" className="flex max-h-64 flex-col gap-0.5 overflow-y-auto">
            {note !== null && <Note>{note}</Note>}
            {shown.map((project) => {
              const current = project.projectId === chosen?.projectId;
              return (
                <li key={project.projectId}>
                  <button type="button" className={cn(ROW, current && 'bg-accent/50')} aria-current={current || undefined} onClick={() => pick(projectHref(project.projectId, 'lead'))}>
                    <Monogram name={titleOf(project)} />
                    <span className="flex-1 truncate">{titleOf(project)}</span>
                    {project.summary.needs > 0 && <StatusBadge tone="needs_user">Needs you</StatusBadge>}
                    {current && <Icon name="check" className="text-primary" />}
                  </button>
                </li>
              );
            })}
          </ul>
          <Separator />
          <button type="button" className={ROW} onClick={() => pick(homeHref({ add: '1' }))}>
            <Icon name="plus" className="text-muted-foreground" />
            Add project
          </button>
        </PopoverContent>
      </Popover>
    </>
  );
}

function PhoneSwitcher({ chosen, shown, note, query, setQuery, go }: Choices) {
  const [open, setOpen] = useState(false);
  const pick = (href: string) => {
    setOpen(false);
    go(href);
  };
  return (
    <>
      <Trigger chosen={chosen} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)} className="h-11 w-auto max-w-full" />
      <Sheet
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setQuery('');
        }}
        kind="picker"
        side="bottom"
        title="Switch context"
        footer={
          <Button size="touch" icon="plus" block onClick={() => pick(homeHref({ add: '1' }))}>
            Add project
          </Button>
        }
      >
        <PickRow selected={chosen === undefined} onClick={() => pick(homeHref())} leading={<Icon name="house" size={18} className="text-muted-foreground" />}>
          Home
        </PickRow>
        <Column gap={2} className="px-4 py-2">
          <Text variant="overline">Projects</Text>
          <Input icon="search" size="touch" placeholder="Find a project…" aria-label="Find a project" value={query} onChange={(event) => setQuery(event.target.value)} />
        </Column>
        {note !== null && <p className="px-4 py-2 text-sm text-muted-foreground">{note}</p>}
        {shown.map((project) => (
          <PickRow
            key={project.projectId}
            selected={project.projectId === chosen?.projectId}
            onClick={() => pick(projectHref(project.projectId, 'lead'))}
            leading={<Monogram name={titleOf(project)} />}
            trailing={project.summary.needs > 0 ? <StatusBadge tone="needs_user">Needs you</StatusBadge> : undefined}
          >
            {titleOf(project)}
          </PickRow>
        ))}
      </Sheet>
    </>
  );
}

/**
 * Why the project list is empty, if it is: loading or failed before the first read (`unread`), none yet, or none
 * matching the filter. Once read, a reconnect keeps the last list rather than a note.
 */
function noteOf(unread: ReturnType<typeof useView<typeof PROJECTS_VIEW>> | null, total: number, matching: number): string | null {
  if (unread?.status === 'loading') return 'Loading projects…';
  if (unread?.status === 'error') return unread.message;
  if (total === 0) return 'No projects yet';
  return matching === 0 ? 'No projects match' : null;
}

function Note({ children }: { readonly children: string }) {
  return <li className="px-2 py-1.5 text-sm text-muted-foreground">{children}</li>;
}
