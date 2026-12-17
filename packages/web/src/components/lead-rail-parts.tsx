import type { ReactNode } from 'react';
import { cn } from '../ui/cn';
import { Icon, type IconName } from './relay/Icon';
import { Panel, pressable } from './relay/Panel';
import { StatusIcon, type StatusTone } from './relay/Status';
import { RailLabel } from './relay/Templates';
import { TextLink } from './relay/Extras';

interface RailGroupProps {
  readonly title: string;
  /** What the title counts. */
  readonly count?: number;
  /** A quiet link at the title's end (`Open Work`). */
  readonly action?: ReactNode;
  readonly tone?: 'default' | 'attention';
  /** StatusRows. The rail leaves out a group with nothing in it. */
  readonly children: ReactNode;
}

/** One of the rail's groups: an overline with its count over a Panel of rows. */
export function RailGroup({ title, count, action, tone = 'default', children }: RailGroupProps) {
  return (
    <section aria-label={title} className="flex flex-col">
      <div className="flex items-center">
        <RailLabel>{count === undefined ? title : `${title} · ${count}`}</RailLabel>
        <span className="flex-1" />
        {action}
      </div>
      <Panel tone={tone}>{children}</Panel>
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

/** The signal colour of a status tone: the 2px stripe's fill and the status line's text. */
const SIGNAL: Readonly<Record<StatusTone, { readonly stripe: string; readonly text: string }>> = (() => {
  const muted = { stripe: 'bg-border', text: 'text-muted-foreground' };
  const info = { stripe: 'bg-info', text: 'text-info' };
  return {
    planned: muted, queued: muted, held: muted, archived: muted,
    building: info, retrying: info, review: info,
    needs_user: { stripe: 'bg-warning', text: 'text-warning' },
    failed: { stripe: 'bg-destructive', text: 'text-destructive' },
    completed: { stripe: 'bg-success', text: 'text-success' },
    released: { stripe: 'bg-released', text: 'text-released' },
  };
})();

interface RailCardProps {
  /** A slice or a Thinking Playbook run: playbooks get a violet wash and border so the two never read alike. */
  readonly kind: 'slice' | 'playbook';
  readonly tone: StatusTone;
  readonly title: string;
  /** Short chips after the type, such as the milestone code. */
  readonly tags?: readonly string[];
  /** Far right of the top line: an age, a queue position. */
  readonly cue?: string | undefined;
  readonly model?: string | undefined;
  /** The status line: what the work is doing, then what is known of it. Absent for queued work. */
  readonly status?: { readonly label: string; readonly detail?: string } | undefined;
  /** The active step's place in its workflow: draws the thin bottom track. */
  readonly progress?: { readonly step: number; readonly total: number } | undefined;
  /** Quiets the title, for work that has not started. */
  readonly dim?: boolean;
  readonly onClick: () => void;
}

const STEP_ICONS = new Map<string, IconName>([
  ['architecture', 'Blueprint'], ['ui design', 'Palette'], ['design', 'Palette'], ['build', 'Wrench'],
  ['review', 'Eye'], ['test', 'Flask'], ['checks', 'Flask'], ['repair', 'FirstAidKit'], ['merge', 'GitMerge'],
]);

function StatusLine({ tone, status, model, progress }: Pick<RailCardProps, 'tone' | 'status' | 'model' | 'progress'>) {
  if (!status) return null;
  const glyph = STEP_ICONS.get(status.label.toLowerCase().replace(/[_-]/g, ' '));
  return (
    <div className="mt-1 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
      {glyph ? <span data-tone={tone} className={SIGNAL[tone].text}><Icon name={glyph} size={14} /></span> : <StatusIcon tone={tone} size={14} />}
      <span className={cn('truncate font-medium', SIGNAL[tone].text)}>{status.label}</span>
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

/** One rail card: type, tags and cue over a 2-line title, a status line and, while a step runs, a thin progress track. */
export function RailCard({ kind, tone, title, tags = [], cue, model, status, progress, dim = false, onClick }: RailCardProps) {
  const playbook = kind === 'playbook';
  return (
    <div
      {...pressable(onClick)}
      data-kind={kind}
      className={cn(
        'relative min-w-0 cursor-pointer py-2.5 pr-3 pl-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary',
        playbook ? 'bg-primary/6 hover:bg-primary/10' : 'hover:bg-secondary',
      )}
    >
      <span aria-hidden="true" className={cn('absolute top-2.5 bottom-2.5 left-0 w-0.5 rounded-sm', SIGNAL[tone].stripe)} />
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <span className={cn('inline-flex items-center gap-1', playbook && 'text-primary')}>
          <Icon name={playbook ? 'FlowArrow' : 'Kanban'} size={12} />
          {playbook ? 'Playbook' : 'Slice'}
        </span>
        {tags.map((tag) => <span key={tag} className="rounded-sm bg-secondary px-1 tabular-nums">{tag}</span>)}
        {cue === undefined ? null : <span className="ml-auto shrink-0 tabular-nums">{cue}</span>}
      </div>
      <p className={cn('mt-0.5 line-clamp-2 break-words text-[13px] leading-snug font-medium', dim && 'font-normal text-muted-foreground')}>{title}</p>
      <StatusLine tone={tone} status={status} progress={progress} model={model} />
      {progress === undefined ? null : <ProgressTrack {...progress} />}
    </div>
  );
}
