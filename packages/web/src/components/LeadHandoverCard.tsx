import type { SessionId } from '@relay-v3/contract';
import { useMemo, useState } from 'react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible';
import { parseHandoverBrief, type HandoverBrief, type HandoverItem, type RecollectionSection } from './chat-exchanges';
import { CopyButton } from './CodeBlock';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { Icon } from './relay/Icon';
import { OwnerSurface } from './relay/OwnerSurface';

/** A handover brief as a chat names it: where it came from, and how to read its carried text. */
export interface HandoverReference {
  readonly itemId: number;
  readonly from: SessionId;
  readonly capturedAt: number;
  readonly sourceMode: HandoverItem['sourceMode'];
  /** The carried text, when it is already here. */
  readonly text?: string | undefined;
  readonly load: () => Promise<string>;
}

const SOURCES: Readonly<Record<HandoverReference['sourceMode'], string>> = {
  fork: 'Live conversation copy',
  transcript: 'Saved chat history',
};

const when = (at: number): string => new Date(at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

type Carried = { readonly state: 'idle' | 'loading' } | { readonly state: 'failed'; readonly failure: unknown } | { readonly state: 'ready'; readonly text: string };

/** The carried text, taken from the item or read once: kept here, so it stays when the feed pages that item away. */
function useCarriedText({ text, load }: HandoverReference) {
  const [carried, keep] = useState<Carried>(text === undefined ? { state: 'idle' } : { state: 'ready', text });
  if (text !== undefined && carried.state !== 'ready') keep({ state: 'ready', text });
  const read = () => {
    keep({ state: 'loading' });
    load().then(
      (read) => keep({ state: 'ready', text: read }),
      // the item may have brought the text meanwhile
      (failure: unknown) => keep((now) => (now.state === 'ready' ? now : { state: 'failed', failure })),
    );
  };
  return { carried, read };
}

/**
 * The brief a fresh Lead chat was handed, collapsed until asked for. Every word of it is drawn as plain text: nothing in
 * it is Markdown, a link or a card.
 */
export function LeadHandoverCard({ handover, onOpenChat }: { readonly handover: HandoverReference; readonly onOpenChat?: ((sessionId: SessionId) => void) | undefined }) {
  const [open, setOpen] = useState(false);
  const { carried, read } = useCarriedText(handover);
  const text = carried.state === 'ready' ? carried.text : null;
  const brief = useMemo(() => (text === null ? null : parseHandoverBrief(text)), [text]);
  const focus = brief?.recollection[0]?.lines[0];
  const change = (next: boolean) => {
    setOpen(next);
    if (next && carried.state === 'idle') read();
  };
  return (
    <Collapsible open={open} onOpenChange={change} className="min-w-0 rounded-[14px] border border-border bg-card">
      <section aria-label="Handover brief">
        <div className="flex flex-col gap-2 px-3 py-2.5 md:pl-4">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <Icon name="scroll-text" className="text-muted-foreground" />
            <h2 className="small font-semibold text-foreground">Handed over from previous Lead chat</h2>
            <span className="caption tabular-nums text-muted-foreground">{when(handover.capturedAt)}</span>
            <Badge>{SOURCES[handover.sourceMode]}</Badge>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-1">
            {!open && focus !== undefined && <p className="small min-w-0 basis-full truncate text-muted-foreground md:flex-1 md:basis-0">Now: {focus}</p>}
            {onOpenChat !== undefined && (
              <Button variant="ghost" size="sm" className="touch-target" onClick={() => onOpenChat(handover.from)}>Open archived chat</Button>
            )}
            <CollapsibleTrigger className="small touch-target inline-flex h-8 items-center gap-1 rounded-md border border-border px-2.5 text-foreground hover:bg-secondary md:h-7">
              {open ? 'Hide handover' : 'View handover'}
              <Icon name="chevron-down" size={14} className={open ? 'rotate-180' : undefined} />
            </CollapsibleTrigger>
          </div>
        </div>
        <CollapsibleContent className="max-h-[55dvh] overflow-y-auto border-t border-border [overflow-wrap:anywhere]">
          <CardBody carried={carried} brief={brief} onRetry={read} />
        </CollapsibleContent>
      </section>
    </Collapsible>
  );
}

function CardBody({ carried, brief, onRetry }: { readonly carried: Carried; readonly brief: HandoverBrief | null; readonly onRetry: () => void }) {
  if (carried.state === 'ready') return <CarriedBrief text={carried.text} brief={brief} />;
  if (carried.state === 'failed') {
    return (
      <div className="p-3">
        <OwnerSurface variant="inline" prefix="The handover could not be loaded" failure={carried.failure} onRetry={onRetry} />
      </div>
    );
  }
  return (
    <div role="status" aria-label="Loading the handover" className="flex flex-col gap-2 p-4">
      <Skeleton className="h-3 w-1/3" />
      <Skeleton className="h-3 w-full" />
      <Skeleton className="h-3 w-2/3" />
    </div>
  );
}

const SECTION = 'flex flex-col gap-1.5 border-t border-border px-3 py-3 first:border-t-0 md:px-4';
const HEADING = 'small font-semibold text-foreground';

function CarriedBrief({ text, brief }: { readonly text: string; readonly brief: HandoverBrief | null }) {
  return (
    <>
      {brief === null ? (
        <p className="small px-4 pt-3 text-muted-foreground">This brief could not be split into sections. Its full text is below.</p>
      ) : (
        <>
          <div className={SECTION}>
            <h3 className="caption text-muted-foreground">Live facts, as of the handover</h3>
            {Object.entries(brief.facts).map(([key, value]) => <Fact key={key} name={key} value={value} />)}
          </div>
          <div className={SECTION}>
            <h3 className="caption text-muted-foreground">The previous Lead’s recollection</h3>
            {brief.recollection.map((section) => <Recollection key={section.key} section={section} />)}
          </div>
        </>
      )}
      <Collapsible defaultOpen={brief === null} className={SECTION}>
        <CollapsibleTrigger className="caption touch-target self-start rounded-sm text-muted-foreground hover:text-foreground">Exact carried text</CollapsibleTrigger>
        <CollapsibleContent className="flex flex-col items-start gap-1.5">
          <pre className="caption w-full whitespace-pre-wrap text-foreground">{text}</pre>
          <CopyButton text={text} label="Copy brief" />
        </CollapsibleContent>
      </Collapsible>
    </>
  );
}

function Recollection({ section: { key, title, lines } }: { readonly section: RecollectionSection }) {
  const counted = key !== 'focus' && !(lines.length === 1 && /^none known\.?$/i.test(lines[0] ?? ''));
  return (
    <section className="flex flex-col gap-1">
      <h4 className={HEADING}>
        {title}
        {counted && <span className="font-normal tabular-nums text-muted-foreground"> · {lines.length}</span>}
      </h4>
      <ul className="small flex flex-col gap-1 text-foreground">
        {lines.map((line, index) => <li key={index}>{line}</li>)}
      </ul>
    </section>
  );
}

/** `activeSlices` reads as "Active slices". */
const label = (name: string): string => {
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** A fact's value in one line: its fields named, a time (epoch milliseconds) as a date. */
function plain(value: unknown): string {
  if (value === null || value === '') return 'None';
  if (typeof value === 'number') return value > 1e12 ? when(value) : String(value);
  if (Array.isArray(value)) return value.length === 0 ? 'None' : value.map(plain).join('; ');
  if (typeof value !== 'object') return String(value);
  return Object.entries(value).map(([key, each]) => `${label(key)}: ${plain(each)}`).join(' · ');
}

/** One of the snapshot's facts: a list counted, an item to a line. */
function Fact({ name, value }: { readonly name: string; readonly value: unknown }) {
  const rows: readonly unknown[] = Array.isArray(value) ? value : [value];
  return (
    <section className="flex flex-col gap-1">
      <h4 className={HEADING}>
        {label(name)}
        {Array.isArray(value) && <span className="font-normal tabular-nums text-muted-foreground"> · {value.length}</span>}
      </h4>
      <ul className="small flex flex-col gap-1 tabular-nums text-foreground">
        {rows.map((row, index) => <li key={index}>{plain(row)}</li>)}
      </ul>
    </section>
  );
}

/** Stands where the composer would, under an archived chat. */
export function ArchivedChatBar({ onBack }: { readonly onBack: () => void }) {
  return (
    <div className="mx-auto flex w-full max-w-[41rem] flex-wrap items-center justify-between gap-2 px-[13px] py-3 md:px-6">
      <span className="small inline-flex items-center gap-2 text-muted-foreground">
        <Icon name="archive" />
        Archived chat
      </span>
      <Button className="touch-target" onClick={onBack}>Back to current chat</Button>
    </div>
  );
}
