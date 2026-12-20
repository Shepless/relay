import type { ComponentProps } from 'react';
import { BrandIcon } from './BrandIcon';
import { modelBrandOf } from './brands';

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

interface StepRunnerProps {
  /** The current step's type; a gate or an unknown step keeps the model badge. */
  readonly stepType: string | undefined;
  readonly model: string | undefined;
  readonly runner: string | undefined;
  readonly effort?: string | undefined;
  readonly className?: string;
}

/** Who is running a step: the Relay mark and "Relay" for Relay's own steps, else the model's brand, name and effort. */
export function StepRunner({ stepType, model, runner, effort, className = 'flex min-w-0 items-center gap-1' }: StepRunnerProps) {
  if (isRelayStep(stepType)) {
    return (
      <span className={className}>
        <BrandIcon name="relay" />
        <span className="truncate"><span className="sr-only">Run by </span>Relay</span>
      </span>
    );
  }
  if (!model) return null;
  return <ModelBadge model={model} runner={runner} effort={effort} className={className} />;
}
