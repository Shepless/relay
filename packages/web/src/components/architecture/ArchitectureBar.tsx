// The bar under the Code header in Architecture mode: section tabs, map health and how the map was checked.
import { useState, type ReactNode } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover';
import { BELOW_MD, useMediaQuery } from '../../ui/use-media-query';
import { Button } from '../relay/Button';
import { Spinner } from '../relay/Icon';
import { ModelBadge } from '../relay/StepRunner';
import { MobileTabBar } from '../relay/Tabs';
import { Sheet } from '../relay/Templates';
import { ago } from '../work-index';
import { auditRoleOf, CheckingModel, ReviewedModel } from './MapStatus';
import { openAreaCounts, type ArchitectureView } from './tone';

/** Design issues leave Health % alone, so their open count stands beside it. */
function healthOf(view: ArchitectureView, phone: boolean): string {
  const { structure } = openAreaCounts(view);
  const health = `${view.healthPct}% healthy`;
  if (structure === 0) return health;
  const noun = phone ? '' : structure === 1 ? ' issue' : ' issues';
  return `${health} · ${structure} structure${noun}`;
}

type DeepAudit = NonNullable<NonNullable<ArchitectureView['review']>['deepAudit']>;
type Route = NonNullable<DeepAudit['architect']>;
type Coverage = { readonly files: string; readonly percent: number | null };

/** The saved record of the Deep audit this review is; a later Fast review only carries it along. */
const auditOf = ({ review }: ArchitectureView): DeepAudit | null => (review?.depth === 'deep' ? review.deepAudit ?? null : null);

// Rounded down, so 100% means every file.
function share(done: number, total: number): Coverage {
  const percent = total === 0 ? 0 : Math.floor((done / total) * 100);
  return { files: `${done} / ${total} (${percent}%)`, percent };
}

/** How much of the source code AI reviews still cover; nothing for reviews from before this was recorded. */
function coverageOf({ review, fileCount, auditableFileCount }: ArchitectureView): Coverage | null {
  if (!review || review.filesRead === undefined) return null;
  const total = auditableFileCount ?? fileCount;
  // The last review's own count can include tests it opened, so it is capped at the source total.
  if (review.filesAudited === undefined) return { files: `${Math.min(review.filesRead, total)} / ${total}`, percent: null };
  return share(review.filesAudited, total);
}

/** Why a Deep audit is not finished, from what it recorded; null once it is complete. */
function partialOf(audit: DeepAudit | null): string | null {
  if (audit?.state !== 'partial') return null;
  const missing = audit.files - audit.covered;
  if (missing <= 0) return 'All files read · final review pending';
  return `Partly finished · ${missing} ${missing === 1 ? 'file' : 'files'} not read`;
}

/** When the map was last refreshed. The count is of files the next review covers, not files changed: when the reviewed
 *  commit is gone, the engine lists every file. */
function freshnessOf(view: ArchitectureView, scannedAt: number): { readonly updated: string; readonly toReview: string | null } {
  const toReview = view.review ? view.changedFilesSinceReview : 0;
  return { updated: ago(scannedAt), toReview: toReview > 0 ? `${toReview} ${toReview === 1 ? 'file' : 'files'} to review` : null };
}

const Fact = ({ term, children }: { readonly term: string; readonly children: ReactNode }) => (
  <>
    <dt className="text-muted-foreground">{term}</dt>
    <dd className="m-0 min-w-0">{children}</dd>
  </>
);

const RouteFact = ({ term, route }: { readonly term: string; readonly route: Route }) => (
  <Fact term={term}><span className="flex min-w-0 items-center gap-1.5"><ModelBadge model={route.model} runner={route.runner} size={14} /></span></Fact>
);

/** The models a Deep audit ran on, one row when both sides are the same. */
function routesOf(audit: DeepAudit | null): readonly (readonly [string, Route])[] {
  const { architect = null, reader = null } = audit ?? {};
  if (architect && reader && architect.runner === reader.runner && architect.model === reader.model) return [['AI model', architect]];
  return ([['Architect', architect], ['Code readers', reader]] as const).flatMap(([term, route]) => (route ? [[term, route] as const] : []));
}

/** A review without a Deep audit's pair names its one model. */
function ModelFacts({ view }: { readonly view: ArchitectureView }) {
  const routes = routesOf(auditOf(view));
  if (routes.length > 0) return routes.map(([term, route]) => <RouteFact key={term} term={term} route={route} />);
  if (!view.review?.model) return null;
  return <Fact term="AI model"><span className="flex min-w-0 items-center gap-1.5"><ReviewedModel stored={view.review.model} /></span></Fact>;
}

const CoverageFact = ({ term, coverage }: { readonly term: string; readonly coverage: Coverage }) => (
  <Fact term={term}>
    {coverage.files}
    {coverage.percent !== null && <span aria-hidden className="mt-1.5 block h-1 overflow-hidden rounded-full bg-track"><i className="block h-full bg-muted-foreground" style={{ width: `${coverage.percent}%` }} /></span>}
  </Fact>
);

/** What this audit read at its own commit, apart from what earlier reviews still cover when the two differ. */
function CoverageFacts({ view }: { readonly view: ArchitectureView }) {
  const carried = coverageOf(view);
  const audit = auditOf(view);
  if (!audit) return carried && <CoverageFact term="Source files read" coverage={carried} />;
  const own = share(audit.covered, audit.files);
  if (!carried || carried.files === own.files) return <CoverageFact term="Source files read" coverage={own} />;
  return <><CoverageFact term="This audit" coverage={own} /><CoverageFact term="Still covered across reviews" coverage={carried} /></>;
}

function AuditFacts({ view, scannedAt }: { readonly view: ArchitectureView; readonly scannedAt: number }) {
  const depth = view.review?.filesRead === undefined ? null : view.review.depth === 'deep' ? 'Deep audit' : 'Fast';
  const audit = auditOf(view);
  const partial = partialOf(audit);
  const { updated, toReview } = freshnessOf(view, scannedAt);
  return (
    <>
      {view.systemSummary && <p className="m-0 mb-3 text-[12.5px] leading-[18px] text-muted-foreground wrap-anywhere">{view.systemSummary}</p>}
      <dl className="m-0 grid grid-cols-[112px_minmax(0,1fr)] gap-x-3 gap-y-2 text-[12.5px] leading-[18px] tabular-nums">
        {depth && <Fact term="Mode">{depth}</Fact>}
        <ModelFacts view={view} />
        <CoverageFacts view={view} />
        {partial && <Fact term="Status"><span className="text-warning">{partial}</span></Fact>}
        {audit && view.commitSha !== null && audit.commitSha !== view.commitSha && <Fact term="Audited">An earlier version of the code</Fact>}
        <Fact term="Map updated">{updated}</Fact>
        {toReview && <Fact term="Changed since">{toReview}</Fact>}
      </dl>
    </>
  );
}

const AUDIT_TITLE = 'How this map was checked';

/** `Updated Xm ago`, opening the audit facts: a popover on desktop, a bottom sheet on a phone. */
function AuditDetails({ view, scannedAt, phone }: { readonly view: ArchitectureView; readonly scannedAt: number; readonly phone: boolean }) {
  const [open, setOpen] = useState(false);
  const label = `Updated ${ago(scannedAt)}`;
  if (phone) {
    return (
      <>
        <Button variant="ghost" size="sm" iconRight="chevron-down" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>{label}</Button>
        <Sheet open={open} onOpenChange={setOpen} kind="picker" side="bottom" title={AUDIT_TITLE}>
          <div className="px-4 pt-2 pb-6"><AuditFacts view={view} scannedAt={scannedAt} /></div>
        </Sheet>
      </>
    );
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild><Button variant="ghost" size="sm" iconRight="chevron-down">{label}</Button></PopoverTrigger>
      <PopoverContent align="end" className="w-81 px-4 py-3.5">
        <h3 className="m-0 mb-2 text-[13px] font-semibold">{AUDIT_TITLE}</h3>
        <AuditFacts view={view} scannedAt={scannedAt} />
      </PopoverContent>
    </Popover>
  );
}

/** The running update: its mode, and the model once the engine reports which one the review is on. */
function Running({ checking, phone }: { readonly checking: ArchitectureView['checking']; readonly phone: boolean }) {
  const named = checking.active && Boolean(checking.model);
  const updating = named && phone ? 'Updating' : 'Updating map & patterns…';
  const role = named ? auditRoleOf(checking) : null;
  return (
    <div className="flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap">
      <Spinner size={14} className="shrink-0 text-primary" />
      <span className={named ? 'shrink-0 text-foreground' : 'truncate text-foreground'}>{role ?? (checking.active && checking.depth === 'deep' ? 'Deep audit' : updating)}</span>
      {named && <><span aria-hidden>·</span><CheckingModel checking={checking} compact={phone} /></>}
    </div>
  );
}

export function ArchitectureBar({ tabs, view, active }: { readonly tabs: ReactNode; readonly view: ArchitectureView; readonly active: boolean }) {
  const phone = useMediaQuery(BELOW_MD);
  const status = active ? <Running checking={view.checking} phone={phone} /> : (
    <>
      <span className="flex min-w-0 items-center gap-1.5">
        <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-success" />
        <span className="truncate tabular-nums">{healthOf(view, phone)}</span>
      </span>
      {view.scannedAt !== null && <AuditDetails view={view} scannedAt={view.scannedAt} phone={phone} />}
    </>
  );
  if (phone) {
    return (
      <MobileTabBar>
        {tabs}
        <div className="mt-1.5 -mb-1.5 flex min-h-11 items-center justify-between gap-2 text-[13px] text-muted-foreground">{status}</div>
      </MobileTabBar>
    );
  }
  return (
    <div data-slot="architecture-bar" className="flex h-11 shrink-0 items-center justify-between gap-4 border-b border-hairline pr-3 pl-5 text-[13px] whitespace-nowrap text-muted-foreground">
      {tabs}
      <div className="flex min-w-0 items-center justify-end gap-3">{status}</div>
    </div>
  );
}
