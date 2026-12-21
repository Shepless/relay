import type { CSSProperties } from 'react';
import { cn } from '../../ui/cn';
import { Button } from '../relay/Button';
import { Icon } from '../relay/Icon';
import { enqueueLeadDraftHandoff } from './lead-draft-handoff';
import type { ArchitectureView } from './tone';

type ArchitecturePattern = NonNullable<ArchitectureView['patterns']>[number];

interface PatternsGridProps {
  readonly projectId: string;
  readonly patterns: readonly ArchitecturePattern[];
}

const MAX_FILE_CHIPS = 3;

const DRIFT_CARD_STYLE: CSSProperties = {
  borderColor: 'color-mix(in srgb, var(--warning) 50%, transparent)',
  backgroundColor: 'color-mix(in srgb, var(--warning) 5%, var(--card))',
};

/** Builds a concise, plain-English brief handed to Lead Chat's composer for a drifting pattern. */
function buildPatternBrief(pattern: ArchitecturePattern): string {
  const count = pattern.driftCount > 0 ? pattern.driftCount : pattern.driftingFiles.length;
  const targets = pattern.driftingFiles.length > 0 ? pattern.driftingFiles : pattern.files;
  const lines = [
    `Please align the ${count > 0 ? `${count} drifting ${count === 1 ? 'file' : 'files'}` : 'codebase'} with the "${pattern.title}" pattern from the Architecture map.`,
    '',
    `Rule (${pattern.category}): ${pattern.rule}`,
  ];
  if (targets.length > 0) lines.push(`Files to inspect: ${targets.join(', ')}`);
  return lines.join('\n');
}

function patternMeta(pattern: ArchitecturePattern) {
  const drifting = pattern.status === 'drifting';
  const driftCount = pattern.driftCount > 0 ? pattern.driftCount : pattern.driftingFiles.length;
  const sourceFiles = drifting && pattern.driftingFiles.length > 0 ? pattern.driftingFiles : pattern.files;
  const statusLabel = !drifting
    ? 'Consistent'
    : driftCount > 0 ? `Drifting in ${driftCount} ${driftCount === 1 ? 'file' : 'files'}` : 'Drifting';
  return {
    drifting,
    statusLabel,
    shownFiles: sourceFiles.slice(0, MAX_FILE_CHIPS),
    overflow: Math.max(0, sourceFiles.length - MAX_FILE_CHIPS),
  };
}

function PatternCard({ projectId, pattern }: {
  readonly projectId: string;
  readonly pattern: ArchitecturePattern;
}) {
  const { drifting, statusLabel, shownFiles, overflow } = patternMeta(pattern);
  return (
    <article
      role="listitem"
      data-pattern-id={pattern.id}
      data-pattern-status={pattern.status}
      className="flex min-w-0 flex-col gap-1.5 rounded-[var(--radius-lg)] border border-edge bg-card px-4 py-3.5"
      style={drifting ? DRIFT_CARD_STYLE : undefined}
    >
      <div className="flex items-center gap-2.5">
        <span className="relay-overline truncate text-muted-foreground">{pattern.category}</span>
        <span className={cn(
          'ml-auto inline-flex shrink-0 items-center gap-1.5 text-xs whitespace-nowrap',
          drifting ? 'text-warning' : 'text-muted-foreground',
        )}>
          <Icon name={drifting ? 'triangle-alert' : 'circle-check'} size={14} className={drifting ? 'text-warning' : 'text-success'} />
          {statusLabel}
        </span>
      </div>

      <h3 className="m-0 text-[14px] leading-5 font-semibold text-foreground">{pattern.title}</h3>
      <p className="m-0 text-[12.5px] leading-[18px] text-muted-foreground">{pattern.rule}</p>

      {(shownFiles.length > 0 || drifting) && (
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          {shownFiles.map((file) => (
            <span
              key={file}
              className="max-w-full truncate rounded-[5px] border border-edge bg-foreground/[0.04] px-1.5 font-mono text-[11px] leading-4 text-muted-foreground"
            >
              {file}
            </span>
          ))}
          {overflow > 0 && (
            <span className="rounded-[5px] border border-edge bg-foreground/[0.04] px-1.5 font-mono text-[11px] leading-4 text-muted-foreground">
              +{overflow}
            </span>
          )}
          {drifting && (
            <Button
              variant="primary"
              size="sm"
              icon="sparkles"
              className="ml-auto max-md:mt-1 max-md:ml-0 max-md:w-full"
              onClick={() => enqueueLeadDraftHandoff(projectId, buildPatternBrief(pattern))}
            >
              Fix with Lead
            </Button>
          )}
        </div>
      )}
    </article>
  );
}

/** 2-column Patterns & conventions grid showing house rules, canonical/drifting file chips, and Fix with Lead draft handoff. */
export function PatternsGrid({ projectId, patterns }: PatternsGridProps) {
  return (
    <section id="arch-patterns" aria-labelledby="arch-patterns-heading" className="flex scroll-mt-4 flex-col gap-3.5 tabular-nums">
      <div className="flex flex-col items-start gap-2.5 md:flex-row md:items-end md:gap-4">
        <div>
          <h2 id="arch-patterns-heading" className="m-0 text-[15px] leading-5 font-semibold tracking-[-0.015em] text-foreground">
            Patterns &amp; conventions
          </h2>
          <p className="mt-0.5 mb-0 text-[13px] leading-[18px] text-muted-foreground">
            House rules the Architect found by reading the code, and where code has drifted from them.
          </p>
        </div>
        <span className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border border-edge px-2.5 text-[11.5px] text-muted-foreground md:ml-auto">
          <Icon name="bot" size={14} />
          Shared with AI builders
        </span>
      </div>

      {patterns.length === 0 ? (
        <p className="m-0 rounded-[var(--radius-lg)] border border-edge bg-card px-4 py-4 text-[13px] text-muted-foreground">
          No patterns mapped yet. Update the blueprint to discover house rules and drift.
        </p>
      ) : (
        <div role="list" className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
          {patterns.map((pattern) => (
            <PatternCard key={pattern.id} projectId={projectId} pattern={pattern} />
          ))}
        </div>
      )}
    </section>
  );
}
