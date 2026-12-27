import type { ReactNode } from 'react';
import { cn } from '../ui/cn';

interface RailGroupProps {
  readonly title: string;
  readonly count: number;
  readonly queued?: boolean;
  readonly phase: 'still' | 'enter' | 'exit';
  /** What the heading's row offers for the whole group. */
  readonly action?: ReactNode;
  readonly children: ReactNode;
}

export const RAIL_EXIT_MS = 160;
export const RAIL_ENTER_MOTION = 'duration-[180ms] ease-[cubic-bezier(0.2,0.9,0.25,1)]';

export function RailGroup({ title, count, queued, phase, action, children }: RailGroupProps) {
  const exiting = phase === 'exit';
  return (
    <section aria-label={title} data-group-presence={phase} inert={exiting} className="min-w-0">
      <div className={cn('grid transition-[grid-template-rows]', exiting ? 'grid-rows-[0fr] ease-in' : 'grid-rows-[1fr]',
        phase === 'enter' && `starting:grid-rows-[0fr] ${RAIL_ENTER_MOTION}`)}
        style={exiting ? { transitionDuration: `${RAIL_EXIT_MS}ms` } : undefined}>
        <div className="min-h-0 overflow-clip">
          {/* Space belongs to the lower group, so it can collapse as soon as the upper group starts leaving. */}
          <div aria-hidden="true" className="grid grid-rows-[0fr] [section:not([data-group-presence=exit])~section_&]:grid-rows-[1fr] motion-safe:transition-[grid-template-rows] motion-safe:ease-in"
            style={{ transitionDuration: `${RAIL_EXIT_MS}ms` }}>
            <div className="min-h-0 overflow-clip"><div className="border-t border-edge pb-5" /></div>
          </div>
          <div className="mb-1.5 flex min-w-0 items-center justify-between gap-2 px-2">
            <h3 className="text-xs font-medium text-muted-foreground">{title} · {count}</h3>
            {action}
          </div>
        </div>
      </div>
      <div className={cn('flex flex-col [&>*]:rounded-xl', queued
        ? '[&>*:hover]:bg-card'
        : 'gap-1.5 [&>*]:bg-card [&>*]:ring-1 [&>*]:ring-edge [&>*]:ring-inset [&>*:hover]:bg-secondary')}>
        {children}
      </div>
    </section>
  );
}
