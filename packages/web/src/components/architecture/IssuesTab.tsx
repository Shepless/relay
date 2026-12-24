// The Issues triage list: each finding as one expandable row with its checked code quotes, impact, simpler fix and cleanup plan.
import { findingAreaOf } from '@relay-v3/contract';
import { useId, useState, type ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { BELOW_MD, useMediaQuery } from '../../ui/use-media-query';
import { ago } from '../work-index';
import { Button, IconButton } from '../relay/Button';
import { Icon } from '../relay/Icon';
import { EmptyState, FlatList, FlatListRow } from '../relay/Panel';
import { SegmentedControl } from '../relay/SegmentedControl';
import { enqueueLeadDraftHandoff } from './lead-draft-handoff';
import { FINDING_LABELS, isOpenFinding, NOTE_PILL, openAreaCounts, type ArchitectureFinding, type ArchitectureView } from './tone';

type Kind = ArchitectureFinding['kind'];
type Severity = ArchitectureFinding['severity'];

const SEVERITY: Readonly<Record<Severity, { readonly dot: string; readonly label: string; readonly rank: number }>> = {
  trouble: { dot: 'bg-destructive', label: 'Trouble', rank: 2 },
  watch: { dot: 'bg-warning', label: 'Watch', rank: 1 },
  info: { dot: 'bg-info', label: 'Minor', rank: 0 },
};

/** The filter pills; a kind in none of them is listed under `All` only. */
const CATEGORIES: readonly { readonly value: string; readonly label: string; readonly short?: string; readonly kinds: readonly Kind[] }[] = [
  { value: 'fragile', label: 'Fragile', kinds: ['fragile'] },
  { value: 'twice', label: 'Built twice', kinds: ['built_twice', 'duplicated_logic'] },
  { value: 'place', label: 'In the wrong place', short: 'Wrong place', kinds: ['wrong_place', 'boundary_leak'] },
  { value: 'complicated', label: 'More complicated', kinds: ['over_complicated'] },
  { value: 'approach', label: 'Poor approach', kinds: ['poor_approach'] },
  { value: 'competing', label: 'Competing', kinds: ['competing_approaches'] },
  { value: 'docs', label: 'Docs', kinds: ['outdated_doc'] },
];

const AREAS = [
  { value: 'all', label: 'All' },
  { value: 'bug', label: 'Bugs' },
  { value: 'structure', label: 'Structure' },
] as const;
type Area = (typeof AREAS)[number]['value'];

const SEMANTIC_GUIDANCE: Readonly<Partial<Record<Kind, string>>> = {
  pattern_drift: 'Bring this back in line with the project convention it drifted from.',
  mixed_responsibilities: 'Separate the mixed jobs into focused modules, one job per part.',
  duplicated_logic: 'Consolidate the duplicated logic into one shared helper so the rule lives in one place.',
  boundary_leak: 'Route this through the owning part instead of reaching across internals.',
};

const labelOf = (finding: ArchitectureFinding): string => FINDING_LABELS[finding.kind] ?? finding.label;
const fixOf = (finding: ArchitectureFinding): string | undefined => finding.simplerAlternative ?? SEMANTIC_GUIDANCE[finding.kind];
const isGone = (finding: ArchitectureFinding): number => Number(finding.status === 'may_be_fixed');

// The engine already ranks findings by impact; a stable sort keeps that order within each severity, "May be fixed" last.
const rankFindings = (findings: readonly ArchitectureFinding[]): ArchitectureFinding[] =>
  [...findings].sort((a, b) => isGone(a) - isGone(b) || SEVERITY[b.severity].rank - SEVERITY[a.severity].rank);

/** Every quoted site and the cleanup plan, as far as the finding has them. */
function evidenceLines({ quote, quoteLine, support = [], refactor }: ArchitectureFinding): string[] {
  return [
    ...(quote ? [`Code (line ${quoteLine ?? '?'}):`, quote] : []),
    ...support.flatMap((site) => [`Also at ${site.path} (line ${site.quoteLine}):`, site.quote]),
    ...(refactor ? ['Cleanup plan:', `- Preserve: ${refactor.preserve}`, `- First step: ${refactor.firstStep}`, `- Check: ${refactor.check}`] : []),
  ];
}

/** Builds a concise, plain-English brief handed to Lead Chat's composer without auto-sending. */
function buildFindingBrief(finding: ArchitectureFinding): string {
  const category = labelOf(finding);
  const guidance = fixOf(finding);
  const lead = finding.actionLabel === 'Update with Lead'
    ? `Please refresh ${finding.subject} (${finding.path}) to match the current code.`
    : `Please fix ${finding.subject} (${finding.path}) — flagged for ${category} on the Architecture map — and propose a small, safe cleanup slice.`;
  const lines = [lead, '', `${category}: ${finding.why}`];
  if (finding.status === 'may_be_fixed') lines.push('The quoted code has changed, so first check whether this is already fixed.');
  if (finding.costToOwner) lines.push(`What it costs: ${finding.costToOwner}`);
  if (guidance) lines.push(`Goal: ${guidance}`);
  lines.push(...evidenceLines(finding));
  if (finding.stats.trim() !== '') lines.push(`Details: ${finding.stats}`);
  if (finding.linkedFiles.length > 0 && finding.kind !== 'outdated_doc') lines.push(`Related files: ${finding.linkedFiles.join(', ')}`);
  return lines.join('\n');
}

export const draftFindingFix = (projectId: string, finding: ArchitectureFinding): void =>
  enqueueLeadDraftHandoff(projectId, buildFindingBrief(finding));


function Code({ label, quote, quoteLine }: { readonly label: string; readonly quote: string; readonly quoteLine: number | undefined }) {
  return (
    <pre aria-label={label} tabIndex={0} className="m-0 overflow-x-auto rounded-[var(--radius-md)] border border-edge bg-sidebar py-2.5 font-mono text-xs leading-5">
      {quote.split('\n').map((line, index) => (
        <span key={index} className={cn('block w-max min-w-full pr-4', index === 0 ? 'bg-warning/11 text-foreground' : 'text-muted-foreground')}>
          {quoteLine !== undefined && <i className="inline-block w-11 pr-3.5 text-right text-muted-foreground not-italic select-none">{quoteLine + index}</i>}
          {quoteLine === undefined && <i className="inline-block w-3" />}
          {line}
        </span>
      ))}
    </pre>
  );
}

function Quote({ finding, commitSha }: { readonly finding: ArchitectureFinding; readonly commitSha: string | null }) {
  if (!finding.quote) return null;
  const gone = finding.status === 'may_be_fixed';
  return (
    <figure className="m-0 min-w-0">
      <Code label="Quoted code" quote={finding.quote} quoteLine={finding.quoteLine} />
      <figcaption className={cn('mt-1.5 flex items-center gap-1.5 text-[11.5px]', gone ? 'text-warning' : 'text-muted-foreground')}>
        <Icon name={gone ? 'triangle-alert' : 'check'} size={12} className="shrink-0" />
        {gone ? 'The code has changed since this quote was taken' : `Quote matches the code${commitSha ? ` at ${commitSha.slice(0, 8)}` : ''}`}
      </figcaption>
    </figure>
  );
}

/** The other places the finding rests on, each under its own file and line. */
function Support({ sites }: { readonly sites: NonNullable<ArchitectureFinding['support']> }) {
  return sites.map((site) => (
    <figure key={`${site.path}:${site.quoteLine}`} className="m-0 mt-3 min-w-0">
      <figcaption className="mb-1.5 text-[11.5px] wrap-anywhere text-muted-foreground">
        Also at <code className="font-mono">{site.path}:{site.quoteLine}</code>
      </figcaption>
      <Code label={`Quoted code from ${site.path}`} quote={site.quote} quoteLine={site.quoteLine} />
    </figure>
  ));
}

function Fact({ term, children }: { readonly term: string; readonly children: string }) {
  return <div className="min-w-0"><dt className="text-xs text-muted-foreground">{term}</dt><dd className="m-0 mt-0.5 leading-[19px] wrap-anywhere">{children}</dd></div>;
}

function Details({ finding, commitSha }: { readonly finding: ArchitectureFinding; readonly commitSha: string | null }) {
  const fix = fixOf(finding);
  const impact = finding.costToOwner || finding.stats.trim();
  const plan = finding.refactor;
  return (
    <>
      <Quote finding={finding} commitSha={commitSha} />
      {finding.support && <Support sites={finding.support} />}
      <dl className="m-0 mt-3 grid grid-cols-1 text-[13px] gap-2.5 first:mt-1 md:grid-cols-2 md:gap-6">
        {impact && <Fact term="Impact">{impact}</Fact>}
        {fix && <Fact term="Simpler fix">{fix}</Fact>}
      </dl>
      {plan && (
        <section aria-label="Cleanup plan" className="mt-3">
          <h4 className="m-0 text-[11px] font-semibold text-muted-foreground">Cleanup plan</h4>
          <dl className="m-0 mt-1.5 grid grid-cols-1 gap-2.5 text-[13px] md:grid-cols-3 md:gap-6">
            <Fact term="Preserve">{plan.preserve}</Fact>
            <Fact term="First step">{plan.firstStep}</Fact>
            <Fact term="Check">{plan.check}</Fact>
          </dl>
        </section>
      )}
    </>
  );
}

interface RowProps {
  readonly projectId: string;
  readonly finding: ArchitectureFinding;
  readonly commitSha: string | null;
  readonly phone: boolean;
  readonly busyAction: boolean;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly onKeepAsIs: (finding: ArchitectureFinding) => void;
}

function Actions({ projectId, finding, phone, busyAction, onKeepAsIs }: RowProps) {
  const keep = () => onKeepAsIs(finding);
  if (finding.keptAsIs) return <Button variant="ghost" size="sm" icon="undo-2" disabled={busyAction} onClick={keep}>Undo</Button>;
  return (
    <>
      <Button size="sm" icon="sparkles" className={cn(phone && 'flex-1')} onClick={() => draftFindingFix(projectId, finding)}>{finding.actionLabel}</Button>
      <Button variant="ghost" size="sm" disabled={busyAction} onClick={keep}>Keep as-is</Button>
    </>
  );
}

/** Dot, headline, category and place: what a closed row reads as. */
function Heading({ finding, phone }: Pick<RowProps, 'finding' | 'phone'>) {
  const severity = SEVERITY[finding.severity];
  const path = phone ? finding.path.split('/').pop() : finding.path;
  return (
    <>
      <span role="img" aria-label={severity.label} className={cn('mt-1.5 size-2 shrink-0 rounded-full', severity.dot)} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className={cn('text-[13.5px] leading-5 font-medium wrap-anywhere', finding.keptAsIs && 'text-muted-foreground')}>{finding.why}</span>
        <span className="flex min-w-0 flex-wrap items-center gap-2 text-muted-foreground">
          <span className={NOTE_PILL}>{labelOf(finding)}</span>
          {finding.status === 'may_be_fixed' && <span className={NOTE_PILL}>May be fixed</span>}
          <code className="min-w-0 truncate font-mono text-xs" title={finding.path}>{path}{finding.quoteLine ? `:${finding.quoteLine}` : ''}</code>
        </span>
      </span>
    </>
  );
}

function FindingRow(props: RowProps) {
  const { finding, commitSha, phone, expanded, onToggle } = props;
  const bodyId = useId();
  return (
    <FlatListRow data-finding-key={finding.key} data-finding-kind={finding.kind} className="border-b border-edge before:hidden md:rounded-none">
      <div className="flex items-center gap-2">
        <button
          type="button" aria-expanded={expanded} aria-controls={expanded ? bodyId : undefined} onClick={onToggle}
          className="flex min-w-0 flex-1 cursor-pointer items-start gap-3 rounded-md px-3 py-2.5 text-left touch-row focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
        >
          <Heading finding={finding} phone={phone} />
          {phone && <Icon name="chevron-down" size={14} className={cn('mt-1 shrink-0 text-muted-foreground transition-transform duration-150', expanded && 'rotate-180')} />}
        </button>
        {!phone && (
          <div className="flex shrink-0 items-center gap-1 pr-1">
            <Actions {...props} />
            <IconButton
              icon={expanded ? 'chevron-up' : 'chevron-down'} size="sm" label={expanded ? 'Hide details' : 'Show details'}
              aria-expanded={expanded} onClick={onToggle}
            />
          </div>
        )}
      </div>
      {expanded && (
        <div id={bodyId} className="min-w-0 pt-1 pr-3 pb-4 pl-8">
          <Details finding={finding} commitSha={commitSha} />
          {phone && <div className="mt-3 flex items-center gap-1.5"><Actions {...props} /></div>}
        </div>
      )}
    </FlatListRow>
  );
}

/** The chosen group's findings and open total; a group whose last finding was just kept falls back to `All`. */
function byArea(view: ArchitectureView, area: string) {
  const { findings } = view;
  const counts = openAreaCounts(view);
  const ranked = rankFindings(findings.filter((finding) => !finding.keptAsIs));
  // A large map can leave out every row of a group that still has open issues.
  const hasArea = (value: Area) => value === 'all' || counts[value] > 0 || ranked.some((finding) => findingAreaOf(finding) === value);
  const activeArea = AREAS.find((each) => each.value === area && hasArea(each.value))?.value ?? 'all';
  const inArea = (finding: ArchitectureFinding) => activeArea === 'all' || findingAreaOf(finding) === activeArea;
  return { activeArea, hasArea, counts, total: counts[activeArea], listed: ranked.filter(inArea), kept: findings.filter((finding) => finding.keptAsIs && inArea(finding)) };
}

function Summary({ open }: { readonly open: readonly ArchitectureFinding[] }) {
  const docs = open.filter((finding) => finding.kind === 'outdated_doc').length;
  const facts = [
    { dot: SEVERITY.trouble.dot, count: open.filter((finding) => finding.severity === 'trouble').length, label: 'trouble' },
    { dot: SEVERITY.watch.dot, count: open.filter((finding) => finding.severity === 'watch').length, label: 'watch' },
    { dot: SEVERITY.info.dot, count: docs, label: docs === 1 ? 'outdated doc' : 'outdated docs' },
  ];
  return (
    <p className="m-0 flex flex-wrap items-center gap-x-3.5 text-[13px] text-muted-foreground">
      {facts.map((fact) => (
        <span key={fact.label} className="inline-flex items-center gap-1.5">
          <span aria-hidden="true" className={cn('size-2 rounded-full', fact.dot)} />
          <span><b className="font-medium text-foreground">{fact.count}</b> {fact.label}</span>
        </span>
      ))}
    </p>
  );
}

/** The categories the listed findings fall in, each with its open count. */
const presentCategories = (listed: readonly ArchitectureFinding[]) => CATEGORIES.map((each) => {
  const members = listed.filter((finding) => each.kinds.includes(finding.kind));
  return { ...each, listed: members.length, count: members.filter(isOpenFinding).length };
}).filter((each) => each.listed > 0);

function CategoryFilter({ present, total, value, phone, onChange }: {
  readonly present: ReturnType<typeof presentCategories>; readonly total: number; readonly value: string;
  readonly phone: boolean; readonly onChange: (value: string) => void;
}) {
  const items = [{ value: 'all', label: 'All', short: undefined, count: total }, ...present];
  return (
    // Scrolls sideways when the pills don't fit; the padding keeps their tap area unclipped.
    <div className="-my-1.5 max-w-full overflow-x-auto py-1.5">
      <SegmentedControl
        aria-label="Filter by category" size="sm" value={value} onValueChange={onChange}
        items={items.map((each) => ({
          value: each.value,
          label: phone ? each.short ?? each.label : each.label,
          ...(phone ? {} : { count: each.count }),
        }))}
      />
    </div>
  );
}

/** The severity summary beside the filters, and a note when a large map left some open issues out of its list. */
function Toolbar({ listed, total, children }: { readonly listed: readonly ArchitectureFinding[]; readonly total: number; readonly children: ReactNode }) {
  const open = listed.filter(isOpenFinding);
  return (
    <>
      <div className="flex flex-col gap-2.5 lg:flex-row lg:flex-wrap lg:items-center lg:justify-between">
        {listed.length > 0 && <Summary open={open} />}
        <div className="flex min-w-0 flex-col items-start gap-2.5 md:flex-row md:items-center">{children}</div>
      </div>
      {open.length < total && (
        <p className="m-0 text-xs text-muted-foreground">Showing {open.length} of {total} open issues. This map is too large to list them all.</p>
      )}
    </>
  );
}

function NoIssues({ view: { fileCount, scannedAt }, action }: { readonly view: ArchitectureView; readonly action: ReactNode }) {
  return (
    <EmptyState
      icon="check" title="No open issues"
      description={`Relay checked ${fileCount} ${fileCount === 1 ? 'file' : 'files'}${scannedAt === null ? '' : ` ${ago(scannedAt)}`}.`}
      action={action}
    />
  );
}

interface IssuesTabProps {
  readonly projectId: string;
  readonly view: ArchitectureView;
  readonly busyAction: boolean;
  readonly onKeepAsIs: (finding: ArchitectureFinding) => void;
  /** The finding arrived at from the map: its row starts open. */
  readonly initialExpandedKey?: string | null;
}

export function IssuesTab({ projectId, view, busyAction, onKeepAsIs, initialExpandedKey = null }: IssuesTabProps) {
  const phone = useMediaQuery(BELOW_MD);
  const [area, setArea] = useState('all');
  const [category, setCategory] = useState('all');
  const [showKept, setShowKept] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(initialExpandedKey ? [initialExpandedKey] : []));
  const { activeArea, hasArea, counts, total, listed, kept } = byArea(view, area);
  const present = presentCategories(listed);
  const active = present.find((each) => each.value === category);
  const inCategory = (finding: ArchitectureFinding) => !active || active.kinds.includes(finding.kind);
  // Categories belong to a group, so a new group starts at its `All`.
  const chooseArea = (next: string) => {
    setArea(next);
    setCategory('all');
  };
  const toggle = (key: string) => setExpanded((was) => {
    const next = new Set(was);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  const rows = (findings: readonly ArchitectureFinding[], label: string) => (
    <FlatList aria-label={label} className="border-t border-hairline md:mx-0">
      {findings.map((finding) => (
        <FindingRow
          key={finding.key} projectId={projectId} finding={finding} commitSha={view.commitSha} phone={phone} busyAction={busyAction}
          expanded={expanded.has(finding.key)} onToggle={() => toggle(finding.key)} onKeepAsIs={onKeepAsIs}
        />
      ))}
    </FlatList>
  );
  const keptToggle = kept.length > 0 && (
    <Button size="sm" aria-pressed={showKept} onClick={() => setShowKept((was) => !was)}>{showKept ? 'Hide' : 'Show'} kept ({kept.length})</Button>
  );
  const keptShown = showKept ? kept.filter(inCategory) : [];
  return (
    <section aria-label="Issues" className="flex flex-col gap-3 tabular-nums">
      {listed.length + total === 0 ? (
        <NoIssues view={view} action={keptToggle || undefined} />
      ) : (
        <>
          <div className="-my-1.5 max-w-full self-start overflow-x-auto py-1.5">
            <SegmentedControl
              aria-label="Filter by group" size="sm" value={activeArea} onValueChange={chooseArea}
              items={AREAS.map((each) => ({ ...each, count: counts[each.value], disabled: !hasArea(each.value) }))}
            />
          </div>
          <Toolbar listed={listed} total={total}>
            {listed.length > 0 && <CategoryFilter present={present} total={total} value={active?.value ?? 'all'} phone={phone} onChange={setCategory} />}
            {keptToggle}
          </Toolbar>
          {listed.length > 0 && rows(listed.filter(inCategory), 'Open issues')}
        </>
      )}
      {keptShown.length > 0 && (
        <div className="mt-3 flex flex-col gap-1.5">
          <h3 className="m-0 text-[11px] font-semibold text-muted-foreground">Kept as-is <span className="font-normal">{keptShown.length}</span></h3>
          {rows(keptShown, 'Kept as-is')}
        </div>
      )}
    </section>
  );
}
