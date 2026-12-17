import type { ReactNode } from 'react';
import { cn } from '../ui/cn';
import { Icon, type IconName } from './relay/Icon';
import { pressable } from './relay/Panel';
import { StatusIcon, type StatusTone } from './relay/Status';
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

const SIGNAL: Record<StatusTone, string> = {
  planned: 'text-muted-foreground', queued: 'text-muted-foreground', held: 'text-muted-foreground', archived: 'text-muted-foreground',
  building: 'text-info', retrying: 'text-info', review: 'text-info', needs_user: 'text-warning',
  failed: 'text-destructive', completed: 'text-success', released: 'text-released',
};

interface RailCardProps {
  readonly tone: StatusTone;
  readonly title: string;
  /** Far right of the top line: an age, a queue position. */
  readonly cue?: string | undefined;
  readonly model?: string | undefined;
  /** The status line: what the work is doing, then what is known of it. Absent for queued work. */
  readonly status?: { readonly label: string; readonly icon?: IconName | undefined; readonly detail?: string } | undefined;
  /** The active step's place in its workflow: draws the thin bottom track. */
  readonly progress?: { readonly step: number; readonly total: number } | undefined;
  readonly onClick: () => void;
}

function StatusLine({ tone, status, model, progress }: Pick<RailCardProps, 'tone' | 'status' | 'model' | 'progress'>) {
  if (!status) return null;
  const glyph = status.icon;
  return (
    <div className="mt-1 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
      {glyph ? <span data-tone={tone} className={SIGNAL[tone]}><Icon name={glyph} size={14} /></span> : <StatusIcon tone={tone} size={14} />}
      <span className={cn('truncate font-medium', SIGNAL[tone])}>{status.label}</span>
      {progress && <span className="shrink-0">{progress.step}/{progress.total}</span>}
      {model && <span title={model} className="truncate rounded-sm bg-secondary px-1 font-mono text-[11px]">{model}</span>}
      {status.detail && <span className="truncate">· {status.detail}</span>}
    </div>
  );
}

function ProgressTrack({ step, total }: NonNullable<RailCardProps['progress']>) {
  // Keep even unusually long workflows within the width of the track.
  const segments = Math.min(total, 48);
  const current = Math.floor((step - 1) * segments / total);
  return (
    <div role="progressbar" aria-label={`Step ${step} of ${total}`} aria-valuenow={step - 1} aria-valuemin={0} aria-valuemax={total} className="mt-2 flex h-1 gap-1">
      {Array.from({ length: segments }, (_, index) => (
        <span key={index} className={cn('flex-1 rounded-sm', index < current ? 'bg-success' : index === current ? 'bg-primary' : 'bg-secondary')} />
      ))}
    </div>
  );
}

export function RailCard({ tone, title, cue, model, status, progress, onClick }: RailCardProps) {
  return (
    <div {...pressable(onClick)} data-kind="playbook" className="min-w-0 cursor-pointer p-2.5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary">
      <div className="flex items-center gap-1 text-xs text-muted-foreground">
        <Icon name="FlowArrow" size={12} />
        Playbook
        <span className="ml-auto shrink-0 tabular-nums">{cue}</span>
      </div>
      <p className="mt-0.5 line-clamp-2 break-words text-[13px] leading-snug font-medium">{title}</p>
      <StatusLine tone={tone} status={status} progress={progress} model={model} />
      {progress === undefined ? null : <ProgressTrack {...progress} />}
    </div>
  );
}
