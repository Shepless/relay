import { OwnerSurface } from '../components/relay/OwnerSurface';
import type { RenderedSurface, AuditConcern, AuditHead, AuditIssueDetail } from '@relay-v3/contract';
import { useCallback, useMemo, useState } from 'react';
import { AuditInspector, type AuditRef, type AuditView, type IssueStatus } from '../components/architecture/AuditInspector';
import { AuditSummary } from '../components/architecture/AuditSummary';
import { ConcernStrip } from '../components/architecture/ConcernStrip';
import { MapViewport } from '../components/architecture/MapViewport';
import { type OpenFile } from '../components/architecture/PathLink';
import { useAuditHead, useAuditIssue, useAuditItem, useAuditList, type AuditSource } from '../components/architecture/use-audit';
import { SourceWorkspace } from '../components/code/SourceWorkspace';
import { enqueueLeadDraftHandoff } from '../components/lead-draft-handoff';
import { enqueueOwnerDraft } from '../components/owner-draft-handoff';
import { Button, IconButton } from '../components/relay/Button';
import { Skeleton } from '../components/relay/Extras';
import { EmptyState } from '../components/relay/Panel';
import { SegmentedControl } from '../components/relay/SegmentedControl';
import { PageHeader } from '../components/relay/Shell';
import { CanvasPage, Page } from '../components/relay/Templates';
import { navigate, projectHref, useLocation } from '../layouts/nav';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';

const TITLE = 'Code';
const MODES = [
  { value: 'source', label: 'Files' },
  { value: 'architecture', label: 'Architecture' },
] as const;

type Metric = keyof AuditHead['counts'];
type Updates = Readonly<Record<string, string | null>>;

/** The URL parameter that names each kind of selection. Only one is set at a time. */
const REF_PARAMS = { module: 'part', edge: 'edge', concern: 'concern' } as const;
const UNSELECTED = { part: null, edge: null, concern: null, issue: null, show: null } satisfies Updates;
const VIEWS: Readonly<Record<Metric, AuditView | null>> = { issues: null, boundaryBreaks: 'breaks', uncoveredFolders: 'uncovered' };

const oneOf = <T extends string>(value: string | null, allowed: readonly T[]): T | null => allowed.find((each) => each === value) ?? null;

/** What the address says is open: Back, reload and a shared link all return to it. */
function placeOf(params: URLSearchParams) {
  const type = (['module', 'edge', 'concern'] as const).find((each) => params.get(REF_PARAMS[each]));
  const about: AuditRef | null = type ? { type, id: params.get(REF_PARAMS[type])! } : null;
  return {
    about,
    issueId: params.get('issue'),
    scopeId: params.get('scope'),
    focusId: params.get('focus'),
    view: oneOf<AuditView>(params.get('show'), ['breaks', 'uncovered', 'in', 'out']),
    status: oneOf<IssueStatus>(params.get('status'), ['open', 'ignored', 'resolved']) ?? 'open',
  };
}
type Place = ReturnType<typeof placeOf>;

function modeOf(asked: string | null, { about, issueId }: Place): 'source' | 'architecture' {
  return asked === 'architecture' || (asked !== 'source' && (about ?? issueId)) ? 'architecture' : 'source';
}

function metricOf({ about, issueId, view, status }: Place): Metric | null {
  if (view === 'breaks') return 'boundaryBreaks';
  if (view === 'uncovered') return 'uncoveredFolders';
  return about || issueId || status !== 'open' ? null : 'issues';
}

function draftIssueFix(issue: AuditIssueDetail): string {
  const location = issue.where.items[0];
  const where = location ? ` (${location.path}:${location.startLine})` : '';
  return [
    `Fix the System Architecture issue "${issue.title}"${where}.`,
    `Kind: ${issue.kind}.`,
    `Problem: ${issue.problem}`,
    `Suggested fix: ${issue.howToFix}`,
    `Verify: ${issue.verify}`,
  ].join('\n');
}

/** Code (`#/p/<id>/architecture`): source file browser and System Architecture map with Shared Concerns and verified issues. */
export function Architecture({ projectId }: { readonly projectId: string }) {
  return <ProjectArchitecture key={projectId} projectId={projectId} />;
}

function ProjectArchitecture({ projectId }: { readonly projectId: string }) {
  const phone = useMediaQuery(BELOW_MD);
  const { params } = useLocation();
  const place = placeOf(params);
  const mode = modeOf(params.get('mode'), place);

  // The selection stays in the address while a file is open, so Architecture returns to the same issue.
  const setParams = useCallback((updates: Updates) => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries({ mode: 'architecture', file: null, line: null, ...updates })) {
      if (value === null) next.delete(key);
      else next.set(key, value);
    }
    navigate(projectHref(projectId, 'architecture', Object.fromEntries(next.entries())));
  }, [params, projectId]);

  const modes = (
    <SegmentedControl
      aria-label="Code view"
      size={phone ? 'touch' : 'sm'}
      items={MODES}
      value={mode}
      onValueChange={(next) => setParams({ mode: next })}
    />
  );

  if (mode === 'source') {
    const file = params.get('file');
    const line = params.get('line') ?? '';
    return <SourceWorkspace projectId={projectId} {...(file ? { path: file } : {})} {...(/^\d+$/.test(line) ? { line: Number(line) } : {})} title={TITLE} tabs={modes} />;
  }
  const manageModules = () => navigate(projectHref(projectId, 'settings', { tab: 'standards' }));
  return (
    <>
      <PageHeader
        title={TITLE}
        tabs={modes}
        actions={phone
          ? <IconButton icon="settings" label="Manage modules" size="sm" onClick={manageModules} />
          : <Button size="sm" variant="ghost" icon="settings" onClick={manageModules}>Manage modules</Button>}
      />
      <Audit projectId={projectId} place={place} setParams={setParams} />
    </>
  );
}

function Audit({ projectId, place, setParams }: { readonly projectId: string; readonly place: Place; readonly setParams: (updates: Updates) => void }) {
  const audit = useAuditHead(projectId, true);
  const [noticeDismissed, setNoticeDismissed] = useState(false);
  if (!audit.head || !audit.source) return <Opening projectId={projectId} error={audit.error} retry={() => void audit.refresh()} />;
  const head = noticeDismissed ? { ...audit.head, upgradeNotice: null } : audit.head;
  return (
    <CanvasPage>
      <AuditSummary
        projectId={projectId}
        head={head}
        selected={metricOf(place)}
        onSelect={(metric) => setParams({ ...UNSELECTED, status: null, show: VIEWS[metric] })}
        onWrite={(action) => void audit.write(action)}
        onDismiss={() => setNoticeDismissed(true)}
        pending={audit.pending}
      />
      {audit.error && <OwnerSurface variant="banner" surface={audit.error} {...audit.source.recovery} projectId={projectId} onRetry={audit.refresh} />}
      {head.enabled && head.mapRunId
        ? <AuditMap source={audit.source} head={head} pending={audit.pending} onWrite={(action) => void audit.write(action)} place={place} setParams={setParams} />
        : <NoMap enabled={head.enabled} />}
    </CanvasPage>
  );
}

function Opening({ projectId, error, retry }: { readonly projectId: string; readonly error: RenderedSurface | null; readonly retry: () => void }) {
  return (
    <Page>
      {error === null ? (
        <div aria-busy="true" className="flex flex-col gap-4 p-4">
          <span role="status" className="sr-only">Loading system architecture…</span>
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-72 w-full" />
        </div>
      ) : (
        <OwnerSurface surface={error} projectId={projectId} onRetry={retry} />
      )}
    </Page>
  );
}

function NoMap({ enabled }: { readonly enabled: boolean }) {
  return (
    <div className="p-4">
      <EmptyState
        icon="network"
        title={enabled ? 'No map saved yet' : 'System Architecture is turned off'}
        description={enabled
          ? 'Run a check to build the layered System Map, find shared concerns, and verify issues.'
          : 'Turn on System Architecture to map your project layers, shared concerns, and boundary breaks.'}
      />
    </div>
  );
}

interface MapProps {
  readonly source: AuditSource;
  readonly head: AuditHead;
  readonly pending: boolean;
  readonly onWrite: Parameters<typeof AuditInspector>[0]['onWrite'];
  readonly place: Place;
  readonly setParams: (updates: Updates) => void;
}

/** The concern the address names: from the strip when it is listed there, else read by itself. */
function useSelectedConcern(source: AuditSource, about: AuditRef | null, listed: readonly AuditConcern[]): AuditConcern | null {
  const id = about?.type === 'concern' ? about.id : null;
  const known = listed.find((concern) => concern.id === id) ?? null;
  const read = useAuditItem<'entity'>(source, id !== null && !known ? { op: 'entity', snapshot: source.snapshot, ref: { type: 'concern', id } } : null);
  return known ?? (read.data?.ref.type === 'concern' ? read.data.value as AuditConcern : null);
}

function AuditMap({ source, head, pending, onWrite, place, setParams }: MapProps) {
  const { projectId, snapshot } = source;
  const { about, issueId, scopeId, focusId, view, status } = place;
  const drawing = `${snapshot}:${scopeId}:${focusId}`;
  const [page, setPage] = useState<{ readonly of: string; readonly cursor: string } | null>(null);
  const cursor = page?.of === drawing ? page.cursor : null;
  const map = useAuditItem<'map'>(source, { op: 'map', snapshot, scopeId, focusId, limit: 50, ...(cursor !== null && { cursor }) });
  const concerns = useAuditList<'concerns'>(source, { op: 'concerns' });
  const concern = useSelectedConcern(source, about, concerns.items);
  const issue = useAuditIssue(source, issueId);
  const names = useMemo(() => new Map(map.data?.nodes.map((node) => [node.id, node.label])), [map.data]);
  const touched = useMemo(() => new Set(issue.data ? [...issue.data.moduleIds.items, ...issue.data.edgeIds.items, ...issue.data.concernIds.items] : []), [issue.data]);

  const select = (ref: AuditRef | null, updates: Updates = {}) => setParams({ ...UNSELECTED, ...(ref && { [REF_PARAMS[ref.type]]: ref.id }), ...updates });
  const openScope = (id: string | null) => select(null, { scope: id, focus: null });
  const openFile: OpenFile = (path, line) => setParams({ mode: 'source', file: path, line: line === undefined ? null : String(line) });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Concerns source={source} list={concerns} selected={concern} onSelect={(id) => select(id === null ? null : { type: 'concern', id })} />
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {scopeId && <ScopeBar source={source} scopeId={scopeId} onScope={openScope} />}
          {map.data ? (
            <MapViewport
              layout={map.data}
              onNext={(next) => setPage({ of: drawing, cursor: next })}
              {...(cursor !== null && { onFirst: () => setPage(null) })}
              selectedId={about?.id ?? null}
              highlightedIds={touched}
              concern={concern}
              onSelect={select}
              onFocus={(id) => (id ? select({ type: 'module', id }, { focus: id }) : setParams({ focus: null }))}
              onPort={({ atId, direction }) => select({ type: 'module', id: atId }, { show: direction })}
            />
          ) : <MapPending source={source} error={map.error} retry={map.retry} onReset={() => setParams({ scope: null, focus: null })} />}
        </div>
        <aside aria-label="Details" className="min-w-0 border-t border-hairline bg-card lg:w-96 lg:shrink-0 lg:overflow-y-auto lg:border-t-0 lg:border-l">
          <AuditInspector
            source={source}
            head={head}
            about={about}
            view={view}
            status={status}
            scopeId={scopeId}
            names={names}
            issue={issueId ? issue : null}
            pending={pending}
            onSelect={select}
            onScope={openScope}
            onStatus={(next) => setParams({ status: next === 'open' ? null : next })}
            onOpenIssue={(id) => setParams({ issue: id })}
            onClear={() => select(null)}
            onOpenFile={openFile}
            onAskLead={(found) => enqueueLeadDraftHandoff(projectId, draftIssueFix(found))}
            onProtect={(found) => found.proposal && enqueueOwnerDraft(projectId, found.id, found.proposal)}
            onWrite={onWrite}
          />
        </aside>
      </div>
    </div>
  );
}

function Concerns({ source, list, selected, onSelect }: {
  readonly source: AuditSource;
  readonly list: ReturnType<typeof useAuditList<'concerns'>>;
  readonly selected: AuditConcern | null;
  readonly onSelect: (id: string | null) => void;
}) {
  return (
    <>
      <ConcernStrip concerns={list.items} selectedId={selected?.id ?? null} onSelect={(next) => onSelect(next?.id ?? null)} {...(list.more ? { onMore: list.more } : {})} />
      {list.error && <OwnerSurface variant="inline" surface={list.error} projectId={source.projectId} {...source.recovery} onRetry={list.retry} />}
    </>
  );
}

function MapPending({ source, error, retry, onReset }: { readonly source: AuditSource; readonly error: RenderedSurface | null; readonly retry: () => void; readonly onReset: () => void }) {
  if (error === null) return <div aria-busy="true" className="p-4"><span role="status" className="sr-only">Loading map…</span><Skeleton className="h-72 w-full" /></div>;
  return <div className="flex flex-wrap items-center gap-2 p-4 text-sm"><OwnerSurface variant="inline" surface={error} projectId={source.projectId} {...source.recovery} onRetry={retry} /><Button onClick={onReset}>Show the whole map</Button></div>;
}

/** Where the owner is when the map shows the inside of one module. */
function ScopeBar({ source, scopeId, onScope }: { readonly source: AuditSource; readonly scopeId: string; readonly onScope: (id: string | null) => void }) {
  const { data } = useAuditItem<'entity'>(source, { op: 'entity', snapshot: source.snapshot, ref: { type: 'module', id: scopeId } });
  const parentId = data?.ref.type === 'module' && 'parentId' in data.value ? data.value.parentId : null;
  return (
    <nav aria-label="Map level" className="flex flex-wrap items-center gap-2 px-4 py-1 text-sm">
      <Button size="sm" variant="ghost" onClick={() => onScope(null)}>All modules</Button>
      {parentId && <Button size="sm" variant="ghost" onClick={() => onScope(parentId)}>Up one level</Button>}
      <span className="wrap-anywhere">Inside {data?.value.label ?? '…'}</span>
    </nav>
  );
}
