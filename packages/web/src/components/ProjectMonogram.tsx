import { cn } from '../ui/cn';

const SIZE = { sm: 'size-[22px] rounded-md text-xs', lg: 'size-9 rounded-lg text-base' } as const;

/** A project's neutral tile with its initial; decoration beside the project's name, so hidden from assistive tech. */
export function ProjectMonogram({ title, size = 'sm', className }: { readonly title: string; readonly size?: keyof typeof SIZE; readonly className?: string }) {
  const initial = Array.from(title.trim())[0]?.toUpperCase() ?? '?';
  return (
    <span
      aria-hidden
      data-slot="project-monogram"
      className={cn('inline-grid shrink-0 place-items-center bg-secondary font-bold text-foreground', SIZE[size], className)}
    >
      {initial}
    </span>
  );
}
