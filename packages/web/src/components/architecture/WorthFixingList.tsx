import { useState } from 'react';
import { cn } from '../../ui/cn';
import { Button } from '../relay/Button';
import { Icon } from '../relay/Icon';
import { FlatGroup, FlatList, FlatListRow } from '../relay/Panel';
import { enqueueLeadDraftHandoff } from './lead-draft-handoff';
import { FINDING_LABELS, type ArchitectureFinding } from './tone';

interface WorthFixingListProps {
  readonly projectId: string;
  readonly findings: readonly ArchitectureFinding[];
  readonly busyAction: boolean;
  readonly onKeepAsIs: (finding: ArchitectureFinding) => void;
  /** Compact mode for the `?part=` drill-down: tighter padding and `"Worth fixing here"` overline heading. */
  readonly variant?: 'section' | 'drill';
}

const TOP_FIXES = 3;
const DRILL_VISIBLE_FINDINGS = 10;

const SEVERITY_DOT: Readonly<Record<ArchitectureFinding['severity'], { readonly color: string; readonly label: string }>> = {
  trouble: { color: 'var(--destructive)', label: 'Needs attention' },
  watch: { color: 'var(--warning)', label: 'Worth a look' },
  info: { color: 'var(--info)', label: 'Minor' },
};

const SEVERITY_RANK: Readonly<Record<ArchitectureFinding['severity'], number>> = {
  trouble: 2,
  watch: 1,
  info: 0,
};

const SEMANTIC_GUIDANCE: Readonly<Partial<Record<ArchitectureFinding['kind'], string>>> = {
  pattern_drift: 'Bring this back in line with the project convention it drifted from.',
  mixed_responsibilities: 'Separate the mixed jobs into focused modules, one job per part.',
  duplicated_logic: 'Consolidate the duplicated logic into one shared helper so the rule lives in one place.',
  boundary_leak: 'Route this through the owning part instead of reaching across internals.',
};

const displayLabelOf = (finding: ArchitectureFinding): string => FINDING_LABELS[finding.kind] ?? finding.label;

const isGone = (finding: ArchitectureFinding): number => Number(finding.status === 'may_be_fixed');

// The engine already ranks findings by impact; a stable sort keeps that order within each severity, "May be fixed" last.
export function rankFindings(findings: readonly ArchitectureFinding[]): ArchitectureFinding[] {
  return [...findings].sort((a, b) => isGone(a) - isGone(b) || SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);
}

/** Builds a concise, plain-English brief handed to Lead Chat's composer without auto-sending. */
function buildFindingBrief(finding: ArchitectureFinding): string {
  const category = displayLabelOf(finding);
  const guidance = finding.simplerAlternative ?? SEMANTIC_GUIDANCE[finding.kind];
  const lead = finding.actionLabel === 'Update with Lead'
    ? `Please refresh ${finding.subject} (${finding.path}) to match the current code.`
    : `Please fix ${finding.subject} (${finding.path}) — flagged for ${category} on the Architecture map — and propose a small, safe cleanup slice.`;
  const lines = [lead, '', `${category}: ${finding.why}`];
  if (finding.status === 'may_be_fixed') lines.push('The quoted code has changed, so first check whether this is already fixed.');
  if (finding.costToOwner) lines.push(`What it costs: ${finding.costToOwner}`);
  if (guidance) lines.push(`Goal: ${guidance}`);
  if (finding.quote) lines.push(`Code (line ${finding.quoteLine ?? '?'}):`, finding.quote);
  if (finding.stats.trim() !== '') lines.push(`Details: ${finding.stats}`);
  if (finding.linkedFiles.length > 0 && finding.kind !== 'outdated_doc') {
    lines.push(`Related files: ${finding.linkedFiles.join(', ')}`);
  }
  return lines.join('\n');
}

const PILL = 'inline-flex h-5 w-fit shrink-0 items-center rounded-full border border-edge bg-foreground/[0.03] px-2 text-[11.5px] whitespace-nowrap text-muted-foreground';

/** The quoted code behind a finding, closed until asked for. */
function Evidence({ finding }: { readonly finding: ArchitectureFinding }) {
  const [open, setOpen] = useState(false);
  if (!finding.quote) return null;
  const gone = finding.status === 'may_be_fixed';
  const place = finding.quoteLine ? `${finding.path}:${finding.quoteLine}` : finding.path;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((was) => !was)}
        className="flex w-fit cursor-pointer items-center gap-1 text-[12.5px] text-muted-foreground touch-row hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary"
      >
        <span>{open ? 'Hide code' : 'Show code'}</span>
        <Icon name="chevron-down" size={14} className={cn('transition-transform duration-150', open && 'rotate-180')} />
      </button>
      {open && (
        <figure className="m-0 min-w-0 rounded-[var(--radius-md)] bg-foreground/[0.04] px-3 py-2">
          <figcaption className="mb-1 font-mono text-[11px] leading-4 break-all text-foreground/42">
            {gone ? `Code as it was, ${place}` : place}
          </figcaption>
          <pre className="m-0 overflow-x-auto font-mono text-[11.5px] leading-[17px] text-foreground">{finding.quote}</pre>
        </figure>
      )}
    </div>
  );
}

function FindingRow({ finding, compact, recommended, busyAction, suppressed, onFix, onToggleKeep }: {
  readonly finding: ArchitectureFinding;
  readonly compact: boolean;
  /** The one row whose button is primary: the place to start. */
  readonly recommended?: boolean;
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
          'grid grid-cols-1 items-start gap-x-4 px-2 md:grid-cols-[minmax(0,1fr)_auto]',
          compact ? 'py-2.5 max-md:py-3' : 'py-3 max-md:py-3.5',
          suppressed && 'opacity-70',
        )}
      >
        <div className="flex min-w-0 flex-col gap-1">
          <div className="grid min-w-0 grid-cols-[8px_minmax(0,1fr)] items-center gap-x-2.5 gap-y-1.5 md:flex md:gap-2.5">
            <span
              aria-label={dot.label}
              className="size-2 shrink-0 rounded-full"
              style={{ backgroundColor: dot.color }}
            />
            <span className="truncate font-mono text-[13px] leading-[18px] font-medium text-foreground">
              {finding.subject}
            </span>
            <span className={cn('col-start-2', PILL)}>{category}</span>
            {finding.status === 'may_be_fixed' && <span className={cn('col-start-2', PILL)}>May be fixed</span>}
          </div>

          <div className="flex min-w-0 flex-col gap-1 pl-[18px] text-[12.5px] leading-[18px] text-muted-foreground wrap-anywhere">
            <span>{finding.why}</span>
            {finding.costToOwner && <span>{finding.costToOwner}</span>}
            {finding.simplerAlternative && <span><span className="text-foreground">Simpler way:</span> {finding.simplerAlternative}</span>}
            {finding.stats.trim() !== '' && <span className="text-foreground/42 tabular-nums">{finding.stats}</span>}
            <Evidence finding={finding} />
          </div>
        </div>

        <div className="mt-2.5 flex items-center gap-1.5 pl-[18px] md:mt-0 md:pl-0">
          {suppressed ? (
            <Button variant="ghost" size="sm" icon="undo-2" disabled={busyAction} onClick={onToggleKeep}>
              Undo
            </Button>
          ) : (
            <>
              <Button variant={recommended ? 'primary' : 'outline'} size="sm" icon="sparkles" className="max-md:flex-1" onClick={onFix}>
                Review draft with Lead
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

/** Plain-English action list built on `FlatGroup` + `FlatList` with Lead Chat draft handoff and collapsible Keep as-is footer. */
export function WorthFixingList({ projectId, findings, busyAction, onKeepAsIs, variant = 'section' }: WorthFixingListProps) {
  const [showAll, setShowAll] = useState(false);
  const active = rankFindings(findings.filter((finding) => !finding.keptAsIs));
  const kept = findings.filter((finding) => finding.keptAsIs);
  const emptyMessage = kept.length > 0 ? 'All listed items are marked "Keep as-is".' : 'No open fixes are listed.';
  const limit = variant === 'drill' ? DRILL_VISIBLE_FINDINGS : TOP_FIXES;
  const hiddenCount = Math.max(0, active.length - limit);
  const visible = showAll || hiddenCount === 0 ? active : active.slice(0, limit);

  if (variant === 'drill') {
    return (
      <FlatGroup label="Worth fixing here" count={active.length > 0 ? active.length : undefined} className="pt-0">
        {active.length === 0 ? (
          <p className="m-0 border-t border-hairline px-2 py-3 text-[12.5px] text-muted-foreground">
            {emptyMessage}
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
          Recommended fixes
        </h2>
        <p className="mt-0.5 mb-0 text-[13px] leading-[18px] text-muted-foreground">
          Start at the top. Each one opens a draft for Lead that you check before sending.
        </p>
      </div>
      <div className="min-w-0">
        {active.length === 0 ? (
          <p className="m-0 border-t border-b border-hairline px-2 py-4 text-[13px] text-muted-foreground">
            {emptyMessage}
          </p>
        ) : (
          <FlatList aria-label="Recommended fixes" className="border-t border-hairline md:mx-0">
            {visible.map((finding, index) => (
              <FindingRow
                key={finding.key}
                finding={finding}
                compact={false}
                recommended={index === 0 && finding.status !== 'may_be_fixed'}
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
