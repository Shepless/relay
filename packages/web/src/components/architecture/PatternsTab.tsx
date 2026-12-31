// The Design & Patterns catalog: each approach the AI review spotted, how well the code follows it and where it drifts.
import { ARCHITECTURE_EXCEPTIONS_LABEL, ARCHITECTURE_STATUS_LABELS } from '@relay-v3/contract';
import { useState, type ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { BELOW_MD, useMediaQuery } from '../../ui/use-media-query';
import { Badge } from '../relay/Badge';
import { Button } from '../relay/Button';
import { EmptyState } from '../relay/Panel';
import { SegmentedControl } from '../relay/SegmentedControl';
import { enqueueLeadDraftHandoff } from '../lead-draft-handoff';
import { PathLink, type OpenFile } from './PathLink';
import { TechnicalDetails } from './TechnicalDetails';
import { FILTER_SCROLL, isPatternTouched, NOTE_PILL, PatternTag, type ArchitecturePattern } from './tone';

const MAX_PATHS = 4;
const SUBTITLE = 'See how the code is organised, where it follows the same rules and where it differs.';
const INTERFACE_CATEGORY = /interface|adapter|contract|api/i;
const FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'good', label: ARCHITECTURE_STATUS_LABELS.good },
  { value: 'mixed', label: ARCHITECTURE_STATUS_LABELS.mixed },
  { value: 'rethink', label: ARCHITECTURE_STATUS_LABELS.rethink },
] as const;
type Filter = (typeof FILTERS)[number]['value'];

const driftCountOf = (pattern: ArchitecturePattern): number => Math.max(pattern.driftCount, pattern.driftingFiles.length);

/** Builds a concise, plain-English brief handed to Lead Chat's composer for a flagged pattern. */
function buildPatternBrief(pattern: ArchitecturePattern, changed: boolean): string {
  const rethink = pattern.status === 'rethink';
  const count = driftCountOf(pattern);
  const targets = !rethink && pattern.driftingFiles.length > 0 ? pattern.driftingFiles : [...new Set([...pattern.driftingFiles, ...pattern.files])];
  const lines = rethink
    ? [
      `The Architecture map says the "${pattern.title}" approach ${ARCHITECTURE_STATUS_LABELS.rethink.toLowerCase()}.`,
      'First check whether a simpler or safer approach fits, then propose a small, safe slice.',
      '',
      `Approach (${pattern.category}): ${pattern.rule}`,
    ]
    : [
      `The Architecture map spotted the "${pattern.title}" convention, followed differently in ${count > 0 ? `${count} ${count === 1 ? 'file' : 'files'}` : 'parts of the code'}.`,
      'First check that this convention is really how the project should work, then propose a small, safe cleanup slice.',
      '',
      `Convention (${pattern.category}): ${pattern.rule}`,
    ];
  if (changed) lines.push('Its code may have changed since the last review, so first check whether this is already fixed.');
  if (pattern.driftNote) lines.push(`What differs: ${pattern.driftNote}`);
  if (pattern.implementations?.length) lines.push(`Implementations: ${pattern.implementations.join(', ')}`);
  if (targets.length > 0) lines.push(`Files to inspect: ${targets.join(', ')}`);
  return lines.join('\n');
}

function Paths({ paths, total = paths.length, className, onOpenFile }: {
  readonly paths: readonly string[]; readonly total?: number; readonly className?: string; readonly onOpenFile: OpenFile | undefined;
}) {
  const more = total - Math.min(paths.length, MAX_PATHS);
  return (
    <>
      {paths.slice(0, MAX_PATHS).map((path) => (
        <PathLink key={path} path={path} onOpen={onOpenFile} className={className} />
      ))}
      {more > 0 && <span className="text-xs leading-5 text-muted-foreground">+{more} more</span>}
    </>
  );
}

function Fact({ term, row, children }: { readonly term: string; readonly row?: boolean; readonly children: ReactNode }) {
  return (
    <div className="grid grid-cols-[96px_minmax(0,1fr)] max-md:grid-cols-1 max-md:gap-0.5 gap-2 border-t border-edge py-2">
      <dt className="text-xs leading-5 text-muted-foreground">{term}</dt>
      <dd className={cn('m-0 flex min-w-0 items-start', row ? 'flex-row flex-wrap gap-1' : 'flex-col gap-0.5')}>{children}</dd>
    </div>
  );
}

/** The pattern's exact engineering name and area; a category that only repeats the name would state it twice. */
function Kind({ pattern }: { readonly pattern: ArchitecturePattern }) {
  const showCategory = pattern.category.toLowerCase() !== pattern.patternKind?.toLowerCase();
  return (
    <div className="flex min-w-0 items-center gap-2">
      {pattern.patternKind && <Badge data-pattern-kind className="max-w-full"><span className="truncate">{pattern.patternKind}</span></Badge>}
      {showCategory && <span className="relay-overline truncate text-muted-foreground">{pattern.category}</span>}
    </div>
  );
}

function definingTerm(pattern: ArchitecturePattern): string {
  if (pattern.interfaceFiles?.length && (pattern.patternKind || pattern.implementations?.length)) return 'Interface / Contract';
  return INTERFACE_CATEGORY.test(pattern.category) ? 'Interface' : 'Rule';
}

/** Where the pattern is defined, what implements it and who relies on it. */
function Structure({ pattern, onOpenFile }: { readonly pattern: ArchitecturePattern; readonly onOpenFile: OpenFile | undefined }) {
  const defining = pattern.interfaceFiles?.length ? pattern.interfaceFiles : pattern.files;
  const { implementations = [], usedBy = [] } = pattern;
  return (
    <>
      {defining.length > 0 && <Fact term={definingTerm(pattern)}><Paths paths={defining} onOpenFile={onOpenFile} /></Fact>}
      {implementations.length > 0 && (
        <Fact term="Implementations">
          <Paths paths={implementations} onOpenFile={onOpenFile} />
          <span className="text-xs leading-5 text-muted-foreground">When adding another, follow these.</span>
        </Fact>
      )}
      {usedBy.length > 0 && (
        <Fact term="Used by" row>
          {usedBy.map((name) => <code key={name} className="rounded-sm bg-foreground/6 px-1.5 font-mono text-[11.5px] leading-5 wrap-anywhere">{name}</code>)}
        </Fact>
      )}
    </>
  );
}

/** Where the code differs, in plain words, with the request to fix it kept in reach. */
function Exceptions({ projectId, pattern, changed }: {
  readonly projectId: string; readonly pattern: ArchitecturePattern; readonly changed: boolean;
}) {
  const count = driftCountOf(pattern);
  // A pattern can need a redesign without any exception on record; then only the request to fix it shows.
  const recorded = count > 0 || Boolean(pattern.driftNote);
  return (
    <section aria-label={recorded ? ARCHITECTURE_EXCEPTIONS_LABEL : undefined} className="mb-2 flex min-w-0 flex-col items-start gap-0.5 border-t border-edge pt-2">
      {recorded && (
        <h4 className="m-0 text-xs font-normal leading-5 text-muted-foreground">
          {ARCHITECTURE_EXCEPTIONS_LABEL}{count > 0 && ` · ${count} ${count === 1 ? 'file' : 'files'}`}
        </h4>
      )}
      {pattern.driftNote && <span className="text-[13px] leading-[19px] wrap-anywhere">{pattern.driftNote}</span>}
      {changed && <span className="text-[12.5px] leading-[18px] text-muted-foreground">The code may have changed since the last review, so this may already be fixed.</span>}
      <Button size="sm" icon="sparkles" className="my-1 max-md:w-full" onClick={() => enqueueLeadDraftHandoff(projectId, buildPatternBrief(pattern, changed))}>
        Fix with Lead
      </Button>
    </section>
  );
}

function PatternCard({ projectId, pattern, highlighted, changed, onOpenFile }: {
  readonly projectId: string; readonly pattern: ArchitecturePattern; readonly highlighted: boolean; readonly changed: boolean;
  readonly onOpenFile: OpenFile | undefined;
}) {
  return (
    <article
      role="listitem" tabIndex={-1} data-pattern-id={pattern.id} data-pattern-status={pattern.status} data-highlighted={highlighted || undefined}
      className={cn(
        'flex min-w-0 flex-col rounded-[var(--radius-lg)] border border-edge bg-card px-4 pt-3.5 pb-1.5 outline-none focus-visible:outline-2 focus-visible:outline-primary max-md:px-3.5',
        highlighted && 'border-primary ring-2 ring-primary/30',
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h3 className="m-0 min-w-0 flex-1 basis-40 text-[15px] leading-5 font-semibold tracking-[-0.015em] wrap-anywhere">{pattern.title}</h3>
        <div className="flex shrink-0 items-center gap-1.5">
          {changed && <span className={NOTE_PILL}>{pattern.status === 'good' ? 'Changed' : 'May be fixed'}</span>}
          <PatternTag status={pattern.status} />
        </div>
      </div>
      <p className="m-0 mt-1 mb-3 text-[13px] leading-[19px] text-muted-foreground wrap-anywhere">{pattern.rule}</p>
      <div className="mt-auto">
        {pattern.status !== 'good' && <Exceptions projectId={projectId} pattern={pattern} changed={changed} />}
        <TechnicalDetails>
          <Kind pattern={pattern} />
          <dl className="m-0 mt-2">
            <Structure pattern={pattern} onOpenFile={onOpenFile} />
            {pattern.driftingFiles.length > 0 && (
              <Fact term={ARCHITECTURE_EXCEPTIONS_LABEL}>
                <Paths onOpenFile={onOpenFile} paths={pattern.driftingFiles} total={driftCountOf(pattern)} className={pattern.status === 'rethink' ? 'text-destructive' : 'text-warning'} />
              </Fact>
            )}
          </dl>
        </TechnicalDetails>
      </div>
    </article>
  );
}

export function PatternsTab({ projectId, patterns, changedPaths = [], highlightedId = null, onOpenFile }: {
  readonly projectId: string;
  readonly patterns: readonly ArchitecturePattern[];
  /** Files changed since the last review. */
  readonly changedPaths?: readonly string[];
  /** The pattern arrived at from the map. */
  readonly highlightedId?: string | null;
  readonly onOpenFile?: OpenFile | undefined;
}) {
  const [filter, setFilter] = useState<Filter>('all');
  const phone = useMediaQuery(BELOW_MD);
  const subtitle = <p className="m-0 text-[13px] text-muted-foreground wrap-anywhere">{SUBTITLE}</p>;
  if (patterns.length === 0) {
    return (
      <section aria-label="Design patterns" className="flex flex-col gap-3">
        {subtitle}
        <EmptyState icon="layers" title="No patterns yet" description="The AI review lists the approaches it spots in your code here." />
      </section>
    );
  }
  const countOf = (value: Filter) => (value === 'all' ? patterns.length : patterns.filter((pattern) => pattern.status === value).length);
  const shown = patterns.filter((pattern) => filter === 'all' || pattern.status === filter);
  const changed = new Set(changedPaths);
  return (
    <section aria-label="Design patterns" className="flex flex-col gap-3 tabular-nums">
      <div className="flex flex-col items-start gap-2.5">
        {subtitle}
        <div className={FILTER_SCROLL}>
          <SegmentedControl
            aria-label="Filter by status" size="sm" value={filter} onValueChange={(next) => setFilter(next as Filter)}
            items={FILTERS.map((each) => {
              const count = countOf(each.value);
              return { ...each, ...(phone ? {} : { count }), disabled: count === 0 };
            })}
          />
        </div>
      </div>
      <div role="list" className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {shown.map((pattern) => (
          <PatternCard
            key={pattern.id} projectId={projectId} pattern={pattern} highlighted={pattern.id === highlightedId}
            changed={isPatternTouched(pattern, changed)} onOpenFile={onOpenFile}
          />
        ))}
      </div>
    </section>
  );
}
