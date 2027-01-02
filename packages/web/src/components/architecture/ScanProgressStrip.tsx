// Slim, transparent 4-step progress strip shown only while an architecture scan is running, paused, or errored.
import type { ArchifyDiagramView, ArchifyStage2Progress } from '@relay-v3/contract';
import { useEffect, useState } from 'react';
import { cn } from '../../ui/cn';
import { Button, IconButton } from '../relay/Button';
import { Icon } from '../relay/Icon';
import { StatusIcon, type StatusTone } from '../relay/Status';

export interface ScanProgressStripProps {
  readonly diagram: ArchifyDiagramView | null;
  readonly scanning: boolean;
  readonly onPause: () => void;
  readonly onResume: () => void;
  readonly onRescan: () => void;
}

type StepState = 'pending' | 'running' | 'done' | 'paused';
type PhaseKey = 'modules' | 'concerns' | 'smells';
type PhaseCount = NonNullable<ArchifyStage2Progress['phases']>[PhaseKey];

interface StepRow {
  readonly id: string;
  readonly label: string;
  readonly state: StepState;
  readonly detail: string;
}

export const SCAN_PHASE_LABELS: Readonly<Record<PhaseKey, string>> = {
  modules: 'Modules',
  concerns: 'Concerns',
  smells: 'Findings',
};

const PHASE_COPY: Readonly<Record<PhaseKey, { readonly active: string; readonly paused: string }>> = {
  modules: { active: 'Summarizing modules', paused: 'modules' },
  concerns: { active: 'Reviewing concerns', paused: 'concerns' },
  smells: { active: 'Reviewing findings', paused: 'findings' },
};

const PHASE_SPECS: readonly { readonly key: PhaseKey; readonly label: string; readonly unit: string }[] = [
  { key: 'modules', label: '2. Summarize modules', unit: 'batches' },
  { key: 'concerns', label: '3. Review concerns', unit: 'concerns' },
  { key: 'smells', label: '4. Review findings', unit: 'batches' },
];

function formatDuration(ms: number | null | undefined): string | null {
  if (ms == null || ms < 0) return null;
  const secs = Math.max(1, Math.round(ms / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

function phaseDetail(phase: PhaseCount | undefined, unitLabel: string): string {
  if (!phase) return 'Queued';
  const dur = formatDuration(phase.durationMs);
  if (phase.state === 'done') {
    const count = phase.total !== null ? `${phase.total} ${unitLabel}` : 'Done';
    return dur ? `${count} · ${dur}` : count;
  }
  if (phase.state === 'pending') {
    return phase.total !== null ? `${phase.total} ${unitLabel} queued` : 'After modules';
  }
  const progress = phase.total !== null ? `${phase.done} of ${phase.total} ${unitLabel}` : `${phase.done} done`;
  return phase.state === 'paused' ? `Paused · ${progress}` : progress;
}

function stage2Headline(
  stage2: ArchifyStage2Progress,
  p: PhaseCount | null,
): { readonly headline: string; readonly tone: StatusTone } {
  const counts = p && p.total !== null ? `${p.done} of ${p.total}` : null;
  const phase = stage2.phase;
  if (stage2.state === 'paused') {
    const suffix = counts && phase ? ` (${counts} ${PHASE_COPY[phase].paused})` : '';
    return { headline: `Scan paused${suffix}`, tone: 'held' };
  }
  if (!phase) return { headline: 'Finishing scan…', tone: 'building' };
  const item = stage2.currentItem ? ` · ${stage2.currentItem}` : '';
  return { headline: `${PHASE_COPY[phase].active}${counts ? ` · ${counts}` : ''}${item}`, tone: 'building' };
}

function failureHeadline(stage2: ArchifyStage2Progress): string {
  const failedCount = stage2.failed ?? 0;
  const prefix = failedCount > 0 ? `${failedCount} ${failedCount === 1 ? 'unit' : 'units'} failed · ` : '';
  return stage2.error ? `${prefix}${stage2.error}` : 'Architecture review stopped with an error';
}

function activePhaseMeta(
  scanning: boolean,
  stage2: ArchifyStage2Progress | null | undefined,
): { readonly headline: string; readonly pct: number | null; readonly tone: StatusTone } {
  if (scanning) return { headline: 'Scanning codebase structure…', pct: null, tone: 'building' };
  if (!stage2) return { headline: 'Scanning…', pct: null, tone: 'building' };
  if (stage2.state === 'error' || (stage2.failed ?? 0) > 0) {
    return { headline: failureHeadline(stage2), pct: null, tone: 'failed' };
  }
  const p = stage2.phase && stage2.phases ? stage2.phases[stage2.phase] : null;
  const pct = p?.total ? Math.min(100, Math.round((p.done / p.total) * 100)) : null;
  return { ...stage2Headline(stage2, p), pct };
}

function buildSteps(diagram: ArchifyDiagramView | null, scanning: boolean): StepRow[] {
  const phases = diagram?.stage2?.phases;
  const scanDur = formatDuration(diagram?.scanMs);
  const files = diagram?.stats.files ?? 0;
  const first: StepRow = {
    id: 'structure',
    label: '1. Scan structure',
    state: scanning ? 'running' : 'done',
    detail: scanning ? 'Mapping files and imports' : `${files.toLocaleString()} files${scanDur ? ` · ${scanDur}` : ''}`,
  };
  const rest: StepRow[] = PHASE_SPECS.map((spec) => {
    const p = phases?.[spec.key];
    return {
      id: spec.key,
      label: spec.label,
      state: scanning ? 'pending' : (p?.state ?? 'pending'),
      detail: phaseDetail(p, spec.unit),
    };
  });
  return [first, ...rest];
}

function StepIcon({ state }: { readonly state: StepState }) {
  if (state === 'done') return <Icon name="circle-check" size={14} className="shrink-0 text-success" />;
  if (state === 'running') return <StatusIcon tone="building" size={14} />;
  if (state === 'paused') return <Icon name="circle-pause" size={14} className="shrink-0 text-warning" />;
  return <Icon name="circle-dashed" size={14} className="shrink-0 text-muted-foreground/60" />;
}

function StripAction({
  stage2,
  onPause,
  onResume,
  onRescan,
}: {
  readonly stage2: ArchifyStage2Progress | null | undefined;
  readonly onPause: () => void;
  readonly onResume: () => void;
  readonly onRescan: () => void;
}) {
  if (stage2?.state === 'running') return <Button size="sm" variant="ghost" icon="pause" onClick={onPause}>Pause</Button>;
  if (stage2?.state !== 'paused' && stage2?.state !== 'error') return null;
  return (
    <>
      {(stage2.state === 'paused' || stage2.done > 0) && <Button size="sm" variant="ghost" icon="play" onClick={onResume}>Resume</Button>}
      <Button size="sm" variant="ghost" icon="refresh-cw" onClick={onRescan}>Start fresh</Button>
    </>
  );
}

function isStripVisible(scanning: boolean, stage2: ArchifyStage2Progress | null | undefined): boolean {
  return scanning || stage2?.state === 'running' || stage2?.state === 'paused' || stage2?.state === 'error' || (stage2?.failed ?? 0) > 0;
}

function StepGrid({ steps }: { readonly steps: readonly StepRow[] }) {
  return (
    <div className="mt-2 grid grid-cols-1 gap-1.5 border-t border-hairline pt-2 sm:grid-cols-2 lg:grid-cols-4">
      {steps.map((step) => (
        <div
          key={step.id}
          className={cn('flex items-center gap-2 rounded-md px-2 py-1 text-xs', step.state === 'running' && 'bg-secondary/70')}
        >
          <StepIcon state={step.state} />
          <div className="min-w-0 flex-1">
            <div className={cn('truncate font-medium', step.state === 'pending' ? 'text-muted-foreground' : 'text-foreground')}>
              {step.label}
            </div>
            <div className="truncate text-[11px] tabular-nums text-muted-foreground">{step.detail}</div>
          </div>
        </div>
      ))}
    </div>
  );
}

function elapsedLabel(stage2: ArchifyStage2Progress | null | undefined, now: number): string | null {
  if (stage2?.state !== 'running' || typeof stage2.startedAt !== 'number') return null;
  return formatDuration(now - stage2.startedAt);
}

export function ScanProgressStrip({
  diagram,
  scanning,
  onPause,
  onResume,
  onRescan,
}: ScanProgressStripProps) {
  const stage2 = diagram?.stage2;
  const visible = isStripVisible(scanning, stage2);
  const running = scanning || stage2?.state === 'running';
  const [expanded, setExpanded] = useState(true);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [running]);

  if (!visible) return null;

  const { headline, pct, tone } = activePhaseMeta(scanning, stage2);
  const elapsed = elapsedLabel(stage2, now);

  return (
    <div
      role="status"
      aria-label="Architecture scan progress"
      className="shrink-0 border-b border-edge bg-card/65 px-4 py-2"
    >
      <div className="flex flex-wrap items-center gap-2.5">
        <StatusIcon tone={tone} size={14} />
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">{headline}</span>
        {pct !== null && (
          <div className="hidden h-1.5 w-28 overflow-hidden rounded-full bg-secondary sm:block" aria-hidden="true">
            <div className="h-full rounded-full bg-primary transition-all duration-300" style={{ width: `${pct}%` }} />
          </div>
        )}
        {elapsed && <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">{elapsed}</span>}
        <StripAction stage2={stage2} onPause={onPause} onResume={onResume} onRescan={onRescan} />
        <IconButton
          icon={expanded ? 'chevron-up' : 'chevron-down'}
          label={expanded ? 'Hide scan steps' : 'Show scan steps'}
          size="sm"
          onClick={() => setExpanded((v) => !v)}
        />
      </div>

      {expanded && <StepGrid steps={buildSteps(diagram, scanning)} />}
    </div>
  );
}
