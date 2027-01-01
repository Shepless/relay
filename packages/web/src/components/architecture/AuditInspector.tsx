import { OwnerSurface } from '../relay/OwnerSurface';
// Beside the map: what the owner selected, the evidence behind it, and the issues that touch it.
import type { RenderedSurface, ArchitectureAuditWriteInput, AuditConcern, AuditEdge, AuditFact, AuditHead, AuditIssueDetail, AuditIssueRow, AuditModule } from '@relay-v3/contract';
import type { ReactNode } from 'react';
import { Button } from '../relay/Button';
import { SegmentedControl } from '../relay/SegmentedControl';
import { FindingDetail } from './FindingDetail';
import { PathLink, type OpenFile } from './PathLink';
import { useAuditIssue, useAuditItem, useAuditList, type AuditSource, type Item, type ListOp } from './use-audit';

export type AuditRef = { readonly type: 'module' | 'edge' | 'concern'; readonly id: string };
export type IssueStatus = AuditIssueRow['status'];
/** Every breach or uncovered area in the project, or one side of a module's connections. */
export type AuditView = 'breaks' | 'uncovered' | 'in' | 'out';

interface Shared {
  readonly source: AuditSource;
  readonly onSelect: (ref: AuditRef) => void;
  readonly onOpenFile: OpenFile;
}

const plural = (count: number, one: string) => `${count.toLocaleString()} ${count === 1 ? one : `${one}s`}`;

function Failed({ error, retry, source }: { readonly source: AuditSource; readonly error: RenderedSurface; readonly retry: () => void }) {
  return <OwnerSurface variant="inline" surface={error} projectId={source.projectId} {...source.recovery} onRetry={retry} />;
}

function AuditList<O extends ListOp>({ title, source, read, empty, children }: {
  readonly title: string;
  readonly source: AuditSource;
  readonly read: Parameters<typeof useAuditList<O>>[1];
  readonly empty: string;
  readonly children: (item: Item<O>) => ReactNode;
}) {
  const { items, total, error, busy, more, retry } = useAuditList<O>(source, read);
  return <section aria-label={title} aria-busy={busy} className="space-y-2">
    <h3 className="font-semibold tabular-nums">{title}{total !== null && ` (${total.toLocaleString()})`}</h3>
    {total === 0 && <p className="text-xs text-muted-foreground">{empty}</p>}
    <ul className="space-y-2">{items.map((item) => <li key={item.id}>{children(item)}</li>)}</ul>
    {error && <Failed source={source} error={error} retry={retry} />}
    {more && total !== null && <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums text-muted-foreground">
      Showing {items.length.toLocaleString()} of {total.toLocaleString()}
      <Button size="sm" loading={busy} onClick={more}>Show more</Button>
    </div>}
  </section>;
}

function Row({ title, note, onClick }: { readonly title: ReactNode; readonly note: ReactNode; readonly onClick: () => void }) {
  return <button type="button" onClick={onClick}
    className="min-h-11 w-full rounded-md border border-edge bg-background px-3 py-2 text-left wrap-anywhere hover:bg-secondary focus-visible:-outline-offset-2">
    <span className="block font-medium">{title}</span>
    <span className="block text-xs text-muted-foreground">{note}</span>
  </button>;
}

const FACT_TITLES = { bypass: 'Boundary breaks', pure: 'Wrong layer', reference: 'References', uncovered: 'Uncovered folders' } as const;

function Facts({ group, about, source, onSelect, onOpenFile }: Shared & { readonly group: keyof typeof FACT_TITLES; readonly about?: AuditRef }) {
  return <AuditList<'facts'> title={FACT_TITLES[group]} source={source} read={{ op: 'facts', group, ...(about && { ref: about }) }}
    empty="Nothing found in checked code.">
    {(fact) => <Fact fact={fact} onSelect={onSelect} onOpenFile={onOpenFile} linked={about?.type !== 'module'} />}
  </AuditList>;
}

function Fact({ fact, linked, onSelect, onOpenFile }: Omit<Shared, 'source'> & { readonly fact: AuditFact; readonly linked: boolean }) {
  const { fromId, label, reason, where } = fact;
  return <div className="space-y-1 rounded-md border border-edge bg-background px-3 py-2 wrap-anywhere">
    <p className="font-medium">{label}</p>
    {reason && <p className="text-xs text-muted-foreground">{reason}</p>}
    {where.items.map((place) => <PathLink key={place.id} path={place.path} line={place.startLine} onOpen={(path) => onOpenFile(path)} />)}
    {where.total > where.items.length && <p className="text-xs tabular-nums text-muted-foreground">{plural(where.total - where.items.length, 'more place')}</p>}
    {linked && fromId && <Button size="sm" variant="ghost" onClick={() => onSelect({ type: 'module', id: fromId })}>Show module and its issues</Button>}
  </div>;
}

/** A module's name: from the map on screen, else read, since a connection can lead to another page of the map. */
function ModuleName({ id, names, source }: { readonly id: string; readonly names: ReadonlyMap<string, string>; readonly source: AuditSource }) {
  const known = names.get(id);
  const { data, error } = useAuditItem<'entity'>(source, known === undefined ? { op: 'entity', snapshot: source.snapshot, ref: { type: 'module', id } } : null);
  return known ?? data?.value.label ?? (error ? 'Unknown module' : '…');
}

function Connections({ title, names, read, ...shared }: Shared & {
  readonly title: string; readonly names: ReadonlyMap<string, string>; readonly read: Parameters<typeof useAuditList<'edges'>>[1];
}) {
  const { source, onSelect } = shared;
  return <AuditList<'edges'> title={title} source={source} read={read} empty="No connections found.">
    {(edge) => <Row onClick={() => onSelect({ type: 'edge', id: edge.id })} note={edgeNote(edge)}
      title={<><ModuleName id={edge.fromId} names={names} source={source} /> → <ModuleName id={edge.toId} names={names} source={source} /></>} />}
  </AuditList>;
}

const edgeNote = ({ label, siteCount, overlay }: AuditEdge) => [
  label, plural(siteCount, 'reference'),
  overlay.boundaryBreakCount ? plural(overlay.boundaryBreakCount, 'boundary break') : '',
  overlay.pureViolationCount ? `Wrong layer ${overlay.pureViolationCount}` : '',
].filter(Boolean).join(' · ');

function ModulePart({ module, onScope, ...shared }: Shared & { readonly module: AuditModule; readonly onScope: (id: string | null) => void }) {
  const { overlay, paths, childCount } = module;
  const about = { type: 'module', id: module.id } as const;
  return <>
    <section className="space-y-1">
      <h3 className="font-semibold">{module.label}</h3>
      <p className="text-xs text-muted-foreground">{module.role} · {plural(module.fileCount, 'file')}</p>
      {paths.items.map((path) => <div key={path}><PathLink path={path} onOpen={shared.onOpenFile} /></div>)}
      {paths.total > paths.items.length && <p className="text-xs tabular-nums text-muted-foreground">{plural(paths.total - paths.items.length, 'more path')}</p>}
      {childCount > 0 && <Button size="sm" onClick={() => onScope(module.id)}>Open {plural(childCount, 'module')} inside</Button>}
    </section>
    {!!overlay.boundaryBreakCount && <Facts {...shared} group="bypass" about={about} />}
    {!!overlay.pureViolationCount && <Facts {...shared} group="pure" about={about} />}
    {module.uncovered && <Facts {...shared} group="uncovered" about={about} />}
  </>;
}

function EdgePart({ edge, names, ...shared }: Shared & { readonly edge: AuditEdge; readonly names: ReadonlyMap<string, string> }) {
  const { kind } = edge;
  return <>
    <section className="space-y-1">
      <h3 className="font-semibold"><ModuleName id={edge.fromId} names={names} source={shared.source} /> → <ModuleName id={edge.toId} names={names} source={shared.source} /></h3>
      <p className="text-xs text-muted-foreground">{edgeNote(edge)}</p>
    </section>
    {kind === 'bundle'
      ? <Connections {...shared} title="Connections in this arrow" names={names} read={{ op: 'edges', bundleId: edge.id, projection: 'direct' }} />
      : <Facts {...shared} group={kind === 'bypass' || kind === 'pure' ? kind : 'reference'} about={{ type: 'edge', id: edge.id }} />}
  </>;
}

function ConcernPart({ concern }: { readonly concern: AuditConcern }) {
  return <section className="space-y-1">
    <h3 className="font-semibold">{concern.label}</h3>
    <p className="text-xs text-muted-foreground">{concern.explanation}</p>
  </section>;
}

function Selection({ about, ...shared }: Shared & { readonly about: AuditRef; readonly names: ReadonlyMap<string, string>; readonly onScope: (id: string | null) => void }) {
  const { data, error, retry } = useAuditItem<'entity'>(shared.source, { op: 'entity', snapshot: shared.source.snapshot, ref: about });
  if (error) return <Failed source={shared.source} error={error} retry={retry} />;
  if (!data) return <p role="status" className="text-xs text-muted-foreground">Loading…</p>;
  switch (data.ref.type) {
    case 'module': return <ModulePart {...shared} module={data.value as AuditModule} />;
    case 'edge': return <EdgePart {...shared} edge={data.value as AuditEdge} />;
    case 'concern': return <ConcernPart concern={data.value as AuditConcern} />;
  }
}

const STATUSES = [{ value: 'open', label: 'Open' }, { value: 'ignored', label: 'Ignored' }, { value: 'resolved', label: 'Fixed' }] as const;
const ISSUE_TITLES = { open: 'Open issues', ignored: 'Ignored issues', resolved: 'Fixed issues' } as const;
const NO_ISSUES = { open: 'No open issues found in checked code.', ignored: 'No ignored issues.', resolved: 'No issues marked as fixed.' } as const;

function Issues({ about, status, source, onStatus, onOpenIssue }: Pick<InspectorProps, 'about' | 'status' | 'source' | 'onStatus' | 'onOpenIssue'>) {
  return <div className="space-y-3">
    <SegmentedControl aria-label="Issue status" size="sm" items={STATUSES} value={status} onValueChange={(next) => onStatus(next as IssueStatus)} />
    <AuditList<'issues'> title={ISSUE_TITLES[status]} source={source} read={{ op: 'issues', status, ...(about && { ref: about }) }} empty={NO_ISSUES[status]}>
      {(issue) => <Row title={issue.title} note={`${issue.kind}${issue.needsRecheck ? ' · Needs recheck' : ''}`} onClick={() => onOpenIssue(issue.id)} />}
    </AuditList>
  </div>;
}

function ViewList({ view, about, scopeId, names, ...shared }: Shared & Pick<InspectorProps, 'about' | 'scopeId' | 'names'> & { readonly view: AuditView }) {
  switch (view) {
    case 'breaks': return <Facts {...shared} group="bypass" />;
    case 'uncovered': return <AuditList<'modules'> title={FACT_TITLES.uncovered} source={shared.source} read={{ op: 'modules', uncovered: true }}
      empty="Every checked folder belongs to a module.">
      {(module) => <Row title={module.label} note={`${module.paths.items[0] ?? module.role} · ${plural(module.fileCount, 'file')}`}
        onClick={() => shared.onSelect({ type: 'module', id: module.id })} />}
    </AuditList>;
    default: return about?.type === 'module' ? <Connections {...shared} names={names} title={view === 'in' ? 'Incoming connections' : 'Outgoing connections'}
      read={{ op: 'edges', moduleId: about.id, direction: view, scopeId }} /> : null;
  }
}

interface InspectorProps extends Shared {
  readonly head: AuditHead;
  readonly about: AuditRef | null;
  readonly view: AuditView | null;
  readonly status: IssueStatus;
  readonly scopeId: string | null;
  readonly names: ReadonlyMap<string, string>;
  /** The open issue, read by the screen because the map highlights what it touches. */
  readonly issue: ReturnType<typeof useAuditIssue> | null;
  readonly pending: boolean;
  readonly onScope: (id: string | null) => void;
  readonly onStatus: (status: IssueStatus) => void;
  readonly onOpenIssue: (id: string | null) => void;
  readonly onClear: () => void;
  readonly onAskLead: (issue: AuditIssueDetail) => void;
  readonly onProtect: (issue: AuditIssueDetail) => void;
  readonly onWrite: (action: ArchitectureAuditWriteInput) => void;
}

function OpenIssue({ issue, head, onOpenIssue, ...actions }: InspectorProps & { readonly issue: NonNullable<InspectorProps['issue']> }) {
  return <>
    <div className="border-b border-hairline px-4 py-2">
      <Button size="sm" variant="ghost" icon="arrow-left" onClick={() => onOpenIssue(null)}>Back to issues</Button>
    </div>
    {issue.error && <div className="p-4 text-sm"><Failed source={actions.source} error={issue.error} retry={issue.retry} /></div>}
    {!issue.data && !issue.error && <p role="status" className="p-4 text-sm text-muted-foreground">Loading issue…</p>}
    {issue.data && <FindingDetail issue={issue.data} head={head} pending={actions.pending} onOpenFile={actions.onOpenFile}
      onEvidence={(cursor) => void issue.moreEvidence(cursor)} onAskLead={actions.onAskLead} onProtect={actions.onProtect} onWrite={actions.onWrite} />}
  </>;
}

export function AuditInspector(props: InspectorProps) {
  const { about, view, source, issue, onSelect, onOpenFile, names, scopeId, onScope, onClear } = props;
  if (issue) return <OpenIssue {...props} issue={issue} />;
  const shared = { source, onSelect, onOpenFile, names };
  // Each question gets its own lists, so one selection never shows another's rows while it loads.
  return <div key={`${about?.id}:${view}`} className="space-y-4 p-4 text-sm">
    {(about || view) && <Button size="sm" variant="ghost" icon="arrow-left" onClick={onClear}>All issues</Button>}
    {about && <Selection {...shared} about={about} onScope={onScope} />}
    {view && <ViewList {...shared} view={view} about={about} scopeId={scopeId} />}
    {(about || !view) && <Issues {...props} />}
  </div>;
}
