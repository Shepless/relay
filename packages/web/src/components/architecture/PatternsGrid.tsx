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

const MIXED_CARD_STYLE: CSSProperties = {
  borderColor: 'color-mix(in srgb, var(--warning) 50%, transparent)',
  backgroundColor: 'color-mix(in srgb, var(--warning) 5%, var(--card))',
};

const mixedCountOf = (pattern: ArchitecturePattern): number =>
  pattern.driftCount > 0 ? pattern.driftCount : pattern.driftingFiles.length;

/** `Good`, `Worth rethinking`, or how many files do it differently. */
export function conventionStatusOf(pattern: ArchitecturePattern): string {
  if (pattern.status !== 'mixed') return pattern.status === 'good' ? 'Good' : 'Worth rethinking';
  const count = mixedCountOf(pattern);
  return count > 0 ? `Mixed in ${count} ${count === 1 ? 'file' : 'files'}` : 'Mixed';
}

/** Builds a concise, plain-English brief handed to Lead Chat's composer for a flagged convention. */
function buildPatternBrief(pattern: ArchitecturePattern): string {
  if (pattern.status === 'rethink') {
    return [
      `The Architecture map says the "${pattern.title}" approach is worth rethinking.`,
      'First check whether a simpler or safer approach fits, then propose a small, safe slice.',
      '',
      `Approach (${pattern.category}): ${pattern.rule}`,
      ...(pattern.files.length > 0 ? [`Files to inspect: ${pattern.files.join(', ')}`] : []),
    ].join('\n');
  }
  const count = mixedCountOf(pattern);
  const targets = pattern.driftingFiles.length > 0 ? pattern.driftingFiles : pattern.files;
  const lines = [
    `The Architecture map spotted the "${pattern.title}" convention, followed differently in ${count > 0 ? `${count} ${count === 1 ? 'file' : 'files'}` : 'parts of the code'}.`,
    'First check that this convention is really how the project should work, then propose a small, safe cleanup slice.',
    '',
    `Convention (${pattern.category}): ${pattern.rule}`,
  ];
  if (targets.length > 0) lines.push(`Files to inspect: ${targets.join(', ')}`);
  return lines.join('\n');
}

export const draftPatternReview = (projectId: string, pattern: ArchitecturePattern): void =>
  enqueueLeadDraftHandoff(projectId, buildPatternBrief(pattern));

function PatternCard({ projectId, pattern }: {
  readonly projectId: string;
  readonly pattern: ArchitecturePattern;
}) {
  const flagged = pattern.status !== 'good';
  const files = pattern.status === 'mixed' && pattern.driftingFiles.length > 0 ? pattern.driftingFiles : pattern.files;
  const overflow = files.length - MAX_FILE_CHIPS;
  return (
    <article
      role="listitem"
      data-pattern-id={pattern.id}
      data-pattern-status={pattern.status}
      className="flex min-w-0 flex-col gap-1.5 rounded-[var(--radius-lg)] border border-edge bg-card px-4 py-3.5"
      style={flagged ? MIXED_CARD_STYLE : undefined}
    >
      <div className="flex items-center gap-2.5">
        <span className="relay-overline truncate text-muted-foreground">{pattern.category}</span>
        <span className={cn(
          'ml-auto inline-flex shrink-0 items-center gap-1.5 text-xs whitespace-nowrap',
          flagged ? 'text-warning' : 'text-muted-foreground',
        )}>
          <Icon name={flagged ? 'triangle-alert' : 'circle-check'} size={14} className={flagged ? 'text-warning' : 'text-success'} />
          {conventionStatusOf(pattern)}
        </span>
      </div>

      <h3 className="m-0 text-[14px] leading-5 font-semibold text-foreground">{pattern.title}</h3>
      <p className="m-0 text-[12.5px] leading-[18px] text-muted-foreground">{pattern.rule}</p>

      {(files.length > 0 || flagged) && (
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          {files.slice(0, MAX_FILE_CHIPS).map((file) => (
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
          {flagged && (
            <Button
              variant="outline"
              size="sm"
              icon="sparkles"
              className="ml-auto max-md:mt-1 max-md:ml-0 max-md:w-full"
              onClick={() => draftPatternReview(projectId, pattern)}
            >
              Review draft with Lead
            </Button>
          )}
        </div>
      )}
    </article>
  );
}

/** What the AI review noticed the code doing, and where files do it differently. Renders nothing until it has found some. */
export function PatternsGrid({ projectId, patterns }: PatternsGridProps) {
  if (patterns.length === 0) return null;
  return (
    <section id="arch-patterns" aria-labelledby="arch-patterns-heading" className="flex scroll-mt-4 flex-col gap-3.5 tabular-nums">
      <div>
        <h2 id="arch-patterns-heading" className="m-0 text-[15px] leading-5 font-semibold tracking-[-0.015em] text-foreground">
          Conventions spotted in code
        </h2>
        <p className="mt-0.5 mb-0 text-[13px] leading-[18px] text-muted-foreground">
          Approaches the AI review noticed, and whether each one is a good idea.
        </p>
      </div>
      <div role="list" className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
        {patterns.map((pattern) => (
          <PatternCard key={pattern.id} projectId={projectId} pattern={pattern} />
        ))}
      </div>
    </section>
  );
}
