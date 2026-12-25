// The bar under the Code header in Architecture mode: section tabs, map health and how the map was checked.
import { useState, type ReactNode } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover';
import { BELOW_MD, useMediaQuery } from '../../ui/use-media-query';
import { Button } from '../relay/Button';
import { Spinner } from '../relay/Icon';
import { MobileTabBar } from '../relay/Tabs';
import { Sheet } from '../relay/Templates';
import { ago } from '../work-index';
import { CheckingModel, ReviewedModel } from './MapStatus';
import { openAreaCounts, type ArchitectureView } from './tone';

/** Design issues leave Health % alone, so their open count stands beside it. */
function healthOf(view: ArchitectureView, phone: boolean): string {
  const { structure } = openAreaCounts(view);
  const health = `${view.healthPct}% healthy`;
  if (structure === 0) return health;
  const noun = phone ? '' : structure === 1 ? ' issue' : ' issues';
  return `${health} · ${structure} structure${noun}`;
}

/** How much of the source code AI reviews have opened; nothing for reviews from before this was recorded. */
function coverageOf({ review, fileCount, auditableFileCount }: ArchitectureView): { readonly mode: string; readonly files: string; readonly percent: number | null } | null {
  if (!review || review.filesRead === undefined) return null;
  const mode = review.depth === 'deep' ? 'Deep audit' : 'Fast';
  const total = auditableFileCount ?? fileCount;
  // The last review's own count can include tests it opened, so it is capped at the source total.
  if (review.filesAudited === undefined) return { mode, files: `${Math.min(review.filesRead, total)} of ${total}`, percent: null };
  // Rounded down, so 100% means every file.
  const percent = total === 0 ? 0 : Math.floor((review.filesAudited / total) * 100);
  return { mode, files: `${review.filesAudited} of ${total} (${percent}%)`, percent };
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

function AuditFacts({ view, scannedAt }: { readonly view: ArchitectureView; readonly scannedAt: number }) {
  const coverage = coverageOf(view);
  const { updated, toReview } = freshnessOf(view, scannedAt);
  return (
    <dl className="m-0 grid grid-cols-[112px_minmax(0,1fr)] gap-x-3 gap-y-2 text-[12.5px] leading-[18px] tabular-nums">
      {view.review?.model && <Fact term="AI model"><span className="flex min-w-0 items-center gap-1.5"><ReviewedModel stored={view.review.model} /></span></Fact>}
      {coverage && <Fact term="Mode">{coverage.mode}</Fact>}
      {coverage && (
        <Fact term="Source files read">
          {coverage.files}
          {coverage.percent !== null && <span aria-hidden className="mt-1.5 block h-1 overflow-hidden rounded-full bg-track"><i className="block h-full bg-muted-foreground" style={{ width: `${coverage.percent}%` }} /></span>}
        </Fact>
      )}
      <Fact term="Map updated">{updated}</Fact>
      {toReview && <Fact term="Changed since">{toReview}</Fact>}
    </dl>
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
  return (
    <div className="flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap">
      <Spinner size={14} className="shrink-0 text-primary" />
      <span className={named ? 'shrink-0 text-foreground' : 'truncate text-foreground'}>{checking.active && checking.depth === 'deep' ? 'Deep audit' : updating}</span>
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
