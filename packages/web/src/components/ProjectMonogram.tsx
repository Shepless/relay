import { cn } from '../ui/cn';

const TILE_COUNT = 8;

/** FNV-1a of the id, so a project keeps its tile on every screen and reload with no stored choice. */
const tileOf = (projectId: string): number => {
  let hash = 0x811c9dc5;
  for (let at = 0; at < projectId.length; at += 1) hash = Math.imul(hash ^ projectId.charCodeAt(at), 0x01000193);
  return ((hash >>> 0) % TILE_COUNT) + 1;
};

const SIZE = { sm: 'size-[22px] rounded-md text-xs', lg: 'size-9 rounded-lg text-base' } as const;

/** A project's pastel tile with its initial; decoration beside the project's name, so hidden from assistive tech. */
export function ProjectMonogram({ projectId, title, size = 'sm', className }: { readonly projectId: string; readonly title: string; readonly size?: keyof typeof SIZE; readonly className?: string }) {
  const initial = Array.from(title.trim())[0]?.toUpperCase() ?? '?';
  return (
    <span
      aria-hidden
      data-slot="project-monogram"
      data-tile={tileOf(projectId)}
      style={{ backgroundColor: `var(--monogram-${tileOf(projectId)})` }}
      className={cn('inline-grid shrink-0 place-items-center font-bold text-monogram-foreground', SIZE[size], className)}
    >
      {initial}
    </span>
  );
}
