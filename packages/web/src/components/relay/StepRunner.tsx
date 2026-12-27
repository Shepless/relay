import { useEffect, useState, type ComponentProps } from 'react';
import { cn } from '../../ui/cn';
import { BrandIcon } from './BrandIcon';
import { modelBrandOf } from './brands';
import { Icon } from './Icon';

/** Steps Relay runs itself (a project check, the merge and its queue's rebase re-test): no model is involved. */
const isRelayStep = (stepType: string | undefined) => stepType === 'command' || stepType === 'merge';

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
};

const MODEL_TOKEN_LABELS: Readonly<Record<string, string>> = {
  gpt: 'GPT',
};

const joinModelToken = (parts: string[], token: string): void => {
  const prev = parts.at(-1);
  if (prev === 'GPT' && /^\d/.test(token)) parts[parts.length - 1] = `GPT-${token}`;
  else if (prev !== undefined && /^\d+$/.test(prev) && /^\d+$/.test(token)) parts[parts.length - 1] = `${prev}.${token}`;
  else parts.push(MODEL_TOKEN_LABELS[token] ?? token.charAt(0).toUpperCase() + token.slice(1));
};

/** Converts a raw model slug into a display label while preserving already-formatted labels. */
export function formatModelName(model: string): string {
  const trimmed = model.trim();
  if (trimmed === '' || /[\sA-Z]/.test(trimmed)) return trimmed;
  // Drop trailing YYYYMMDD release snapshots (e.g. claude-haiku-4-5-20251001).
  const tokens = trimmed.replace(/-\d{8}$/, '').split(/[-_]+/).filter(Boolean);
  const parts: string[] = [];
  for (const token of tokens) joinModelToken(parts, token);
  return parts.join(' ');
}

/** Converts a raw effort slug into a display label while preserving already-formatted labels. */
export function formatEffortName(effort: string): string {
  const trimmed = effort.trim();
  if (trimmed === '') return '';
  const known = EFFORT_LABELS[trimmed.toLowerCase()];
  if (known !== undefined) return known;
  if (/[A-Z]/.test(trimmed)) return trimmed;
  const words = trimmed.replace(/[-_]+/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

interface ModelBadgeProps {
  readonly model: string;
  readonly runner?: string | undefined;
  readonly effort?: string | undefined;
  readonly size?: ComponentProps<typeof BrandIcon>['size'];
  readonly className?: string;
}

/** A model's brand mark, formatted display name (raw slug in `title`), and optional formatted effort. */
export function ModelBadge({ model, runner, effort, size = 16, className = 'flex min-w-0 items-center gap-1' }: ModelBadgeProps) {
  const label = formatModelName(model);
  const effortLabel = effort ? formatEffortName(effort) : '';
  return (
    <span className={className}>
      <BrandIcon name={modelBrandOf(model, runner ?? '')} size={size} />
      <span className="truncate" title={model}>{label}</span>
      {effortLabel && <span className="shrink-0"> · {effortLabel}</span>}
    </span>
  );
}

/** The machine a step runs or ran on: the named remote worker, or the main Relay host when `worker` is left out. */
export function HostBadge({ worker, machineName }: { readonly worker?: string | undefined; readonly machineName?: string | undefined }) {
  const remote = worker !== undefined;
  const name = worker ?? machineName ?? 'Main host';
  return (
    <span className="inline-flex w-fit max-w-full min-w-0 items-center gap-1 rounded-full border border-edge bg-secondary px-2 py-0.5 text-[11.5px] text-muted-foreground">
      <Icon name={remote ? 'server' : 'monitor'} size={12} />
      {remote && <span className="sr-only">Remote worker: </span>}
      <span className="truncate" title={name}>{name}</span>
    </span>
  );
}

const RUNNER_EXIT_MS = 300;

interface RunnerSnapshot {
  readonly key: string;
  readonly isRelay: boolean;
  readonly model: string | undefined;
  readonly runner: string | undefined;
  readonly effort: string | undefined;
}

/** Stable identity of what `StepRunner` displays, so Relay→Relay and casing-only effort changes stay still. */
function runnerSnapshotOf(
  stepType: string | undefined,
  model: string | undefined,
  runner: string | undefined,
  effort: string | undefined,
): RunnerSnapshot {
  if (isRelayStep(stepType)) {
    return { key: 'relay', isRelay: true, model: undefined, runner: undefined, effort: undefined };
  }
  if (!model) {
    return { key: '', isRelay: false, model: undefined, runner: undefined, effort: undefined };
  }
  const effortLabel = effort ? formatEffortName(effort) : '';
  return { key: `model:${model}:${runner ?? ''}:${effortLabel}`, isRelay: false, model, runner, effort };
}

/** Pure mount/identity guard: initial mount (`prev === undefined`) and identical keys never animate. */
export function swapOf(prev: string | undefined, next: string): 'none' | 'swap' {
  if (prev === undefined || prev === next) return 'none';
  return 'swap';
}

interface RunnerSwapState {
  readonly current: RunnerSnapshot;
  readonly exiting: RunnerSnapshot | null;
  readonly seq: number;
  readonly animating: boolean;
}

function advanceRunnerSwap(state: RunnerSwapState, next: RunnerSnapshot): RunnerSwapState {
  if (swapOf(state.current.key, next.key) === 'none') return state;
  // Replacing `exiting` directly caps mounted badges at 2 across rapid A→B→C transitions.
  return {
    current: next,
    exiting: state.current.key === '' ? null : state.current,
    seq: state.seq + 1,
    animating: next.key !== '',
  };
}

function RunnerBadge({ snapshot, size, className }: {
  readonly snapshot: RunnerSnapshot;
  readonly size: NonNullable<ComponentProps<typeof BrandIcon>['size']>;
  readonly className: string;
}) {
  if (snapshot.isRelay) {
    return (
      <span className={className}>
        <BrandIcon name="relay" size={size} />
        <span className="truncate"><span className="sr-only">Run by </span>Relay</span>
      </span>
    );
  }
  if (!snapshot.model) return null;
  return <ModelBadge model={snapshot.model} runner={snapshot.runner} effort={snapshot.effort} size={size} className={className} />;
}

interface StepRunnerProps {
  /** The current step's type; a gate or an unknown step keeps the model badge. */
  readonly stepType: string | undefined;
  readonly model: string | undefined;
  readonly runner: string | undefined;
  readonly effort?: string | undefined;
  readonly size?: NonNullable<ComponentProps<typeof BrandIcon>['size']>;
  readonly className?: string;
}

/** Who is running a step: the Relay mark and "Relay" for Relay's own steps, else the model's brand, name and effort. */
export function StepRunner({
  stepType,
  model,
  runner,
  effort,
  size = 16,
  className = 'flex min-w-0 items-center gap-1',
}: StepRunnerProps) {
  const snapshot = runnerSnapshotOf(stepType, model, runner, effort);
  const [state, setState] = useState<RunnerSwapState>(() => ({
    current: snapshot,
    exiting: null,
    seq: 0,
    animating: false,
  }));
  if (swapOf(state.current.key, snapshot.key) === 'swap') {
    setState(advanceRunnerSwap(state, snapshot));
  }
  const active = state.exiting !== null || state.animating;
  useEffect(() => {
    if (!active) return undefined;
    const seq = state.seq;
    const timer = window.setTimeout(() => {
      setState((prev) => (prev.seq === seq ? { ...prev, exiting: null, animating: false } : prev));
    }, RUNNER_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [state.seq, active]);

  if (state.current.key === '' && state.exiting === null) return null;

  const hasAutoMargin = /\bml-auto\b/.test(className);
  const badgeClass = className.replace(/\bml-auto\b/g, '').trim() || 'flex min-w-0 items-center gap-1';

  return (
    <span className={cn('grid min-w-0 grid-cols-[minmax(0,max-content)] overflow-hidden', hasAutoMargin && 'ml-auto')}>
      {state.exiting !== null && (
        <span
          key={`out-${state.seq}`}
          aria-hidden="true"
          inert
          onAnimationEnd={(event) => {
            if (event.target !== event.currentTarget) return;
            const seq = state.seq;
            setState((prev) => (prev.seq === seq ? { ...prev, exiting: null } : prev));
          }}
          className="runner-dock-out col-start-1 row-start-1 min-w-0 max-w-full justify-self-end"
        >
          <RunnerBadge snapshot={state.exiting} size={size} className={badgeClass} />
        </span>
      )}
      {state.current.key !== '' && (
        <span
          key={`in-${state.seq}`}
          onAnimationEnd={(event) => {
            if (event.target !== event.currentTarget) return;
            const seq = state.seq;
            setState((prev) => (prev.seq === seq ? { ...prev, animating: false } : prev));
          }}
          className={cn(
            'col-start-1 row-start-1 min-w-0 max-w-full justify-self-end',
            state.animating && 'runner-dock-in',
          )}
        >
          <RunnerBadge snapshot={state.current} size={size} className={badgeClass} />
        </span>
      )}
    </span>
  );
}
