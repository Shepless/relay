import type { ReactNode } from 'react';
import { cn } from '../ui/cn';
import { pressable } from './relay/Panel';
import { TextLink } from './relay/Extras';

interface RailGroupProps {
  readonly title: string;
  readonly count: number;
  readonly queued?: boolean;
  readonly phase: 'still' | 'enter' | 'exit';
  readonly children: ReactNode;
}

export const RAIL_EXIT_MS = 160;
export const RAIL_ENTER_MOTION = 'duration-[180ms] ease-[cubic-bezier(0.2,0.9,0.25,1)]';

export function RailGroup({ title, count, queued, phase, children }: RailGroupProps) {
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
          <h3 className="mb-1.5 px-2 text-xs font-medium text-muted-foreground">{title} · {count}</h3>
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

/** One calm line in place of an empty tab, with a way on. */
export function RailNote({ text, onOpenWork }: { readonly text: string; readonly onOpenWork: () => void }) {
  return (
    <div className="flex flex-col items-start gap-1.5 px-2 py-3">
      <p className="small text-muted-foreground">{text}</p>
      <TextLink arrow onClick={onOpenWork}>
        Open Work
      </TextLink>
    </div>
  );
}

interface RailCardProps {
  readonly kind: 'slice' | 'playbook';
  readonly indicator: ReactNode;
  readonly title: string;
  readonly cue: string | undefined;
  readonly onClick: () => void;
  readonly children: ReactNode;
}

export function RailCard({ kind, indicator, title, cue, onClick, children }: RailCardProps) {
  return (
    <div {...pressable(onClick)} data-kind={kind}
      className="flex min-w-0 cursor-pointer flex-col gap-1 p-2.5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary">
      <div className="flex items-center gap-1.5">
        {indicator}
        <p className="line-clamp-2 text-[13px] leading-snug font-semibold wrap-anywhere">{title}</p>
        <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">{cue}</span>
      </div>
      {children}
    </div>
  );
}
