import { useEffect, useRef, useState } from 'react';
import type { ProjectsNow } from '../projects';
import type { NeedKind } from '../../../src/shared/needs';
import { Button, Menu } from '../kit';
import { NeedDots, ProjectMark } from './Home';

/**
 * The project switcher (the owner, 2026-11-27): at the top of the sidebar, the project the window shows, or All
 * projects. Opened, it lists All projects, then each project with who is at work and what needs the owner in it,
 * then Add a project. ⌘0 shows all projects, ⌘1 to ⌘9 a project, in the list's order. Each project's "…", where its
 * shortcut is while the pointer or the keyboard is on it, has "Remove from Relay…" for that project (the owner,
 * 2026-11-30); projects removed with their data kept are listed last, each with "Add it again".
 */
export function ProjectSwitch({ now, onSwitch, onAdd, onRemove, onAddAgain, opened, onOpenSheet }: { now: ProjectsNow; onSwitch(to: string): void; onAdd(): void; /** Opens the drawer that removes that project. */ onRemove?(id: string): void; /** Adds a removed project's folder again. */ onAddAgain?(root: string): void; /** Drawn open (a test, the gallery). */ opened?: boolean; /** Mobile (<900px): opens the Switch Project bottom sheet instead of the desktop popover. */ onOpenSheet?(): void }) {
  const [open, setOpen] = useState(!!opened);
  const box = useRef<HTMLDivElement>(null);
  // (the sidebar scrolls, so it cuts off anything that pokes out of it: the menu is placed on the window, under the button)
  const [at, setAt] = useState<{ top: number; left: number } | null>(null);
  const current = now.projects.find((row) => row.id === now.shown);
  const several = now.projects.length > 1;
  // What needs the owner, by kind: in every project (All projects), and in the others (a dot on the button, so a
  // project that needs them is seen without opening the menu)
  const sum = (rows: typeof now.projects) => rows.reduce<Partial<Record<NeedKind, number>>>((all, row) => {
    for (const [kind, n] of Object.entries(row.kinds ?? {}) as [NeedKind, number][]) {
      all[kind] = (all[kind] ?? 0) + n;
    }
    return all;
  }, {});
  const every = sum(now.projects);
  const others = sum(now.projects.filter((row) => row.id !== now.shown && now.shown !== 'all'));
  useEffect(() => {
    if (!open) {
      return;
    }
    const away = (event: MouseEvent) => (box.current && !box.current.contains(event.target as globalThis.Node) ? setOpen(false) : undefined);
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', away);
    window.addEventListener('keydown', key, true);
    return () => (window.removeEventListener('mousedown', away), window.removeEventListener('keydown', key, true));
  }, [open]);
  const go = (to: string) => {
    setOpen(false);
    if (to !== now.shown) {
      onSwitch(to);
    }
  };
  return (
    <div className="k-pswitch" ref={box}>
      <button
        type="button"
        className="k-pswitch-btn sf-proj"
        aria-haspopup={onOpenSheet ? 'dialog' : 'menu'}
        aria-expanded={onOpenSheet ? undefined : open}
        onClick={(event) => {
          if (onOpenSheet) {
            setOpen(false);
            onOpenSheet();
            return;
          }
          const edge = event.currentTarget.getBoundingClientRect();
          setAt({ top: edge.bottom + 4, left: edge.left });
          setOpen((was) => !was);
        }}
        title={current?.root ?? 'Every project'}
      >
        {current ? (
          <ProjectMark project={current} size="sm" />
        ) : (
          <span className="k-pmark k-pmark-all k-pmark-sm" aria-hidden="true">
            ALL
          </span>
        )}
        <b>{current?.name ?? 'All projects'}</b>
        <NeedDots kinds={others} />
        <span className="codicon codicon-chevron-down k-pswitch-chev" aria-hidden="true" />
      </button>
      {open ? (
        <div className="k-pswitch-menu" role="menu" aria-label="Projects" style={at ?? undefined}>
          {several ? (
            <>
              <button type="button" role="menuitemradio" aria-checked={now.shown === 'all'} className="k-pswitch-item" onClick={() => go('all')}>
                <span className="k-pmark k-pmark-all k-pmark-sm" aria-hidden="true">
                  ALL
                </span>
                <span className="k-pswitch-name">
                  All projects
                  <small>Home across every project</small>
                </span>
                <NeedDots kinds={every} counts />
                <kbd>⌘0</kbd>
              </button>
              <hr />
            </>
          ) : null}
          {now.projects.map((row, index) => (
            <div key={row.id} className="rm-row">
              <button type="button" role="menuitemradio" aria-checked={now.shown === row.id} className="k-pswitch-item" onClick={() => go(row.id)}>
                <ProjectMark project={row} size="sm" />
                <span className="k-pswitch-name">
                  {row.name}
                  <small className={row.problem ? 'k-pswitch-bad' : undefined}>
                    {row.problem ? 'Could not start' : !row.up || row.needs === null ? 'Starting…' : [row.working ? `${row.working} at work` : '', row.needs ? `${row.needs} need${row.needs === 1 ? 's' : ''} you` : 'nothing needs you'].filter(Boolean).join(' · ')}
                  </small>
                </span>
                <NeedDots kinds={row.kinds} counts />
                {index < 9 ? <kbd>⌘{index + 1}</kbd> : null}
              </button>
              {onRemove && row.up ? <Menu label={`More for ${row.name}`} items={[{ label: 'Remove from Relay…', run: () => (setOpen(false), onRemove(row.id)) }]} /> : null}
            </div>
          ))}
          <hr />
          <button type="button" role="menuitem" className="k-pswitch-item k-pswitch-add" onClick={() => (setOpen(false), onAdd())}>
            <span className="codicon codicon-add" aria-hidden="true" />
            <span className="k-pswitch-name">Add a project…</span>
          </button>
          {now.removed?.length && onAddAgain ? (
            <>
              <hr />
              <div className="rm-menu-sep">Removed · data kept</div>
              {now.removed.map((gone) => (
                <div key={gone.id} className="k-pswitch-item rm-gone" title={gone.root}>
                  <ProjectMark project={gone} size="sm" />
                  <span className="k-pswitch-name">{gone.name}</span>
                  <Button size="sm" onClick={() => (setOpen(false), onAddAgain(gone.root))}>
                    Add it again
                  </Button>
                </div>
              ))}
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Which project ⌘ and a digit shows: 0 all projects, 1 to 9 a project in the list's order. */
export function switchKey(key: string, now: ProjectsNow): string | undefined {
  if (!/^[0-9]$/.test(key)) {
    return undefined;
  }
  const digit = Number(key);
  return digit === 0 ? (now.projects.length > 1 ? 'all' : undefined) : now.projects[digit - 1]?.id;
}
