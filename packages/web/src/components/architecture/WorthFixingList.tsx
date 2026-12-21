import { useState } from 'react';
import { cn } from '../../ui/cn';
import { Button } from '../relay/Button';
import { Icon } from '../relay/Icon';
import { FlatGroup, FlatList, FlatListRow } from '../relay/Panel';
import { enqueueLeadDraftHandoff } from './lead-draft-handoff';
import type { ArchitectureFinding, ArchitectureTile } from './tone';

interface WorthFixingListProps {
  readonly projectId: string;
  readonly findings: readonly ArchitectureFinding[];
  readonly busyAction: boolean;
  readonly onKeepAsIs: (finding: ArchitectureFinding) => void;
  /** Compact mode for `?role=` / `?part=` drill-down: tighter padding and `"Worth fixing here"` overline heading. */
  readonly variant?: 'section' | 'drill';
}

const INITIAL_VISIBLE_FINDINGS = 10;

const SEVERITY_DOT: Readonly<Record<ArchitectureFinding['severity'], { readonly color: string; readonly label: string }>> = {
  trouble: { color: 'var(--destructive)', label: 'Slowing builds' },
  watch: { color: 'var(--warning)', label: 'Worth a look' },
  info: { color: 'var(--info)', label: 'Doc' },
};

const SEVERITY_RANK: Readonly<Record<ArchitectureFinding['severity'], number>> = {
  trouble: 2,
  watch: 1,
  info: 0,
};

const SEMANTIC_LABELS: Readonly<Partial<Record<ArchitectureFinding['kind'], string>>> = {
  pattern_drift: 'Pattern drift',
  mixed_responsibilities: 'Mixed responsibilities',
  duplicated_logic: 'Duplicated logic',
  boundary_leak: 'Boundary leak',
};

const SEMANTIC_GUIDANCE: Readonly<Partial<Record<ArchitectureFinding['kind'], string>>> = {
  pattern_drift: 'Bring this back in line with the project pattern/convention it drifted from.',
  mixed_responsibilities: 'Separate the mixed jobs into focused modules matching the role boundaries.',
  duplicated_logic: 'Consolidate the duplicated logic into one shared helper so the rule lives in one place.',
  boundary_leak: 'Route this through the owning role boundary instead of reaching across internals.',
};

const displayLabelOf = (finding: ArchitectureFinding): string =>
  SEMANTIC_LABELS[finding.kind] ?? finding.label;

// The engine already ranks findings by impact; a stable severity sort keeps that order within each severity.
function rankFindings(findings: readonly ArchitectureFinding[]): ArchitectureFinding[] {
  return [...findings].sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);
}

/** Builds a concise, plain-English brief handed to Lead Chat's composer without auto-sending. */
function buildFindingBrief(finding: ArchitectureFinding): string {
  const category = displayLabelOf(finding);
  const guidance = SEMANTIC_GUIDANCE[finding.kind];
  const lead = finding.actionLabel === 'Update with Lead'
    ? `Please refresh ${finding.subject} (${finding.path}) to match the current code.`
    : `Please fix ${finding.subject} (${finding.path}) — flagged for ${category} on the Architecture map — and propose a small, safe cleanup slice.`;
  const lines = [lead, '', `${category}: ${finding.why}`];
  if (guidance) lines.push(`Goal: ${guidance}`);
  if (finding.stats.trim() !== '') lines.push(`Details: ${finding.stats}`);
  if (finding.linkedFiles.length > 0 && finding.kind !== 'outdated_doc') {
    lines.push(`Related files: ${finding.linkedFiles.join(', ')}`);
  }
  return lines.join('\n');
}

/** Builds a concise brief from a Bento tile popover click. */
export function buildTileBrief(tile: ArchitectureTile, finding: ArchitectureFinding | null): string {
  if (finding !== null) return buildFindingBrief(finding);
  const lines = [
    `Please review ${tile.label} (${tile.path}) from the Architecture map and propose a small, safe cleanup slice.`,
    '',
    `Why it stands out: ${tile.subtitle || 'This file is complex or changes often enough to inspect.'}`,
  ];
  if (tile.linkedFiles.length > 0) lines.push(`Related files: ${tile.linkedFiles.join(', ')}`);
  return lines.join('\n');
}

function FindingRow({ finding, compact, busyAction, suppressed, onFix, onToggleKeep }: {
  readonly finding: ArchitectureFinding;
  readonly compact: boolean;
  readonly busyAction: boolean;
  readonly suppressed?: boolean;
  readonly onFix: () => void;
  readonly onToggleKeep: () => void;
}) {
  const dot = SEVERITY_DOT[finding.severity];
  const category = displayLabelOf(finding);
  return (
    <FlatListRow
      data-finding-key={finding.key}
      data-finding-kind={finding.kind}
      data-finding-source={finding.source ?? 'static'}
      className="before:left-2 md:before:right-2 md:before:left-2"
    >
      <div
        className={cn(
          'grid grid-cols-1 items-center gap-x-4 px-2 md:grid-cols-[minmax(0,1fr)_auto]',
          compact ? 'py-2.5 max-md:py-3' : 'py-3 max-md:py-3.5',
          suppressed && 'opacity-70',
        )}
      >
        <div className="grid min-w-0 grid-cols-[8px_minmax(0,1fr)] items-center gap-x-2.5 gap-y-1.5 md:flex md:gap-2.5">
          <span
            aria-label={dot.label}
            className="size-2 shrink-0 rounded-full"
            style={{ backgroundColor: dot.color }}
          />
          <span className="truncate font-mono text-[13px] leading-[18px] font-medium text-foreground">
            {finding.subject}
          </span>
          <span className="col-start-2 inline-flex h-5 w-fit shrink-0 items-center rounded-full border border-edge bg-foreground/[0.03] px-2 text-[11.5px] whitespace-nowrap text-muted-foreground">
            {category}
          </span>
        </div>

        <div className="mt-1 flex min-w-0 flex-col gap-0.5 pl-[18px] text-[12.5px] leading-[18px] text-muted-foreground md:col-start-1 md:flex-row md:items-baseline md:gap-3">
          <span className="min-w-0 text-muted-foreground md:truncate">{finding.why}</span>
          {finding.stats.trim() !== '' && (
            <span className="shrink-0 whitespace-nowrap text-foreground/42 tabular-nums">{finding.stats}</span>
          )}
        </div>

        <div className="mt-2.5 flex items-center gap-1.5 pl-[18px] md:col-start-2 md:row-span-2 md:row-start-1 md:mt-0 md:pl-0">
          {suppressed ? (
            <Button variant="ghost" size="sm" icon="undo-2" disabled={busyAction} onClick={onToggleKeep}>
              Undo
            </Button>
          ) : (
            <>
              <Button variant="primary" size="sm" icon="sparkles" className="max-md:flex-1" onClick={onFix}>
                {finding.actionLabel}
              </Button>
              <Button variant="ghost" size="sm" disabled={busyAction} onClick={onToggleKeep}>
                Keep as-is
              </Button>
            </>
          )}
        </div>
      </div>
    </FlatListRow>
  );
}

function KeptAsIsDrawer({ projectId, kept, compact, busyAction, onKeepAsIs }: {
  readonly projectId: string;
  readonly kept: readonly ArchitectureFinding[];
  readonly compact: boolean;
  readonly busyAction: boolean;
  readonly onKeepAsIs: (finding: ArchitectureFinding) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  if (kept.length === 0) return null;
  const label = `${kept.length} ${kept.length === 1 ? 'item' : 'items'} marked "Keep as-is"`;
  return (
    <div className="border-t border-hairline">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((open) => !open)}
        className="flex min-h-9 w-full cursor-pointer items-center gap-1.5 px-2 py-2.5 text-left text-[12.5px] text-muted-foreground transition-colors touch-row hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
      >
        <span>{label}</span>
        <Icon
          name="chevron-down"
          size={14}
          className={cn('shrink-0 transition-transform duration-150', expanded && 'rotate-180')}
        />
      </button>
      {expanded && (
        <FlatList aria-label="Items marked Keep as-is" className="border-t border-hairline md:mx-0">
          {kept.map((finding) => (
            <FindingRow
              key={finding.key}
              finding={finding}
              compact={compact}
              busyAction={busyAction}
              suppressed
              onFix={() => enqueueLeadDraftHandoff(projectId, buildFindingBrief(finding))}
              onToggleKeep={() => onKeepAsIs(finding)}
            />
          ))}
        </FlatList>
      )}
    </div>
  );
}

function ShowMoreFindingsToggle({ hiddenCount, expanded, onToggle }: {
  readonly hiddenCount: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  if (hiddenCount <= 0) return null;
  const label = expanded ? 'Show fewer' : `Show ${hiddenCount} more ${hiddenCount === 1 ? 'item' : 'items'}`;
  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={onToggle}
      className="flex min-h-9 w-full cursor-pointer items-center gap-1.5 border-t border-hairline px-2 py-2.5 text-left text-[12.5px] text-muted-foreground transition-colors touch-row hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
    >
      <span>{label}</span>
      <Icon
        name="chevron-down"
        size={14}
        className={cn('shrink-0 transition-transform duration-150', expanded && 'rotate-180')}
      />
    </button>
  );
}

/** Plain-English 2-line action list built on `FlatGroup` + `FlatList` with Lead Chat draft handoff and collapsible Keep as-is footer. */
export function WorthFixingList({ projectId, findings, busyAction, onKeepAsIs, variant = 'section' }: WorthFixingListProps) {
  const [showAll, setShowAll] = useState(false);
  const active = rankFindings(findings.filter((finding) => !finding.keptAsIs));
  const kept = findings.filter((finding) => finding.keptAsIs);
  const hiddenCount = Math.max(0, active.length - INITIAL_VISIBLE_FINDINGS);
  const visible = showAll || hiddenCount === 0 ? active : active.slice(0, INITIAL_VISIBLE_FINDINGS);

  if (variant === 'drill') {
    return (
      <FlatGroup label="Worth fixing here" count={active.length > 0 ? active.length : undefined} className="pt-0">
        {active.length === 0 ? (
          <p className="m-0 border-t border-hairline px-2 py-3 text-[12.5px] text-muted-foreground">
            {kept.length > 0 ? 'All items here are marked "Keep as-is".' : 'Nothing slowing builds in this role right now.'}
          </p>
        ) : (
          <FlatList aria-label="Worth fixing here" className="border-t border-hairline md:mx-0">
            {visible.map((finding) => (
              <FindingRow
                key={finding.key}
                finding={finding}
                compact
                busyAction={busyAction}
                onFix={() => enqueueLeadDraftHandoff(projectId, buildFindingBrief(finding))}
                onToggleKeep={() => onKeepAsIs(finding)}
              />
            ))}
          </FlatList>
        )}
        <ShowMoreFindingsToggle hiddenCount={hiddenCount} expanded={showAll} onToggle={() => setShowAll((open) => !open)} />
        <KeptAsIsDrawer projectId={projectId} kept={kept} compact busyAction={busyAction} onKeepAsIs={onKeepAsIs} />
      </FlatGroup>
    );
  }

  return (
    <section aria-labelledby="arch-worth-fixing-heading" className="flex flex-col gap-3.5 tabular-nums">
      <div>
        <h2 id="arch-worth-fixing-heading" className="m-0 text-[15px] leading-5 font-semibold tracking-[-0.015em] text-foreground">
          Worth fixing
        </h2>
        <p className="mt-0.5 mb-0 text-[13px] leading-[18px] text-muted-foreground">
          Small, safe clean-ups that make future builds faster. Lead plans each one as a slice you approve.
        </p>
      </div>
      <div className="min-w-0">
        {active.length === 0 ? (
          <p className="m-0 border-t border-b border-hairline px-2 py-4 text-[13px] text-muted-foreground">
            {kept.length > 0 ? 'Everything worth fixing is marked "Keep as-is".' : 'No trouble spots or outdated docs right now.'}
          </p>
        ) : (
          <FlatList aria-label="Worth fixing" className="border-t border-hairline md:mx-0">
            {visible.map((finding) => (
              <FindingRow
                key={finding.key}
                finding={finding}
                compact={false}
                busyAction={busyAction}
                onFix={() => enqueueLeadDraftHandoff(projectId, buildFindingBrief(finding))}
                onToggleKeep={() => onKeepAsIs(finding)}
              />
            ))}
          </FlatList>
        )}
        <ShowMoreFindingsToggle hiddenCount={hiddenCount} expanded={showAll} onToggle={() => setShowAll((open) => !open)} />
        <KeptAsIsDrawer projectId={projectId} kept={kept} compact={false} busyAction={busyAction} onKeepAsIs={onKeepAsIs} />
      </div>
    </section>
  );
}
