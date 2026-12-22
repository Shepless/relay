import { recordKindOf } from '@relay-v3/contract';
import { useRef, useState } from 'react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible';
import type { ModelSwitchItem } from './chat-exchanges';
import { AttachmentLine } from './RecordAttachments';
import { CopyButton } from './CodeBlock';
import { compactTokens } from './format-tokens';
import { Button } from './relay/Button';
import { BrandIcon } from './relay/BrandIcon';
import { brandOfProvider } from './relay/brands';
import { Icon, Spinner } from './relay/Icon';
import { formatModelName } from './relay/StepRunner';

/** The live pill of a compaction under way, on the hairline. */
const PILL = 'inline-flex items-center gap-1.5 rounded-full border border-primary/25 bg-primary/5 px-3 py-1 text-foreground motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 motion-safe:duration-150';

function SwitchLabel({ item }: { readonly item: ModelSwitchItem }) {
  if (item.reason === 'compacted') {
    return item.status === 'pending'
      ? <span className={PILL}><Spinner size={14} />Compacting conversation…</span>
      : <>Compacted</>;
  }
  const status = item.status === 'pending' ? 'Context handoff pending' : `Switched to ${formatModelName(item.toModel ?? item.toRunner)}`;
  return (
    <>
      <Icon name="arrow-right-left" size={14} />
      {item.fromRunner !== null && (
        <>
          <Route runner={item.fromRunner} model={item.fromModel ?? item.fromRunner} />
          <span aria-hidden="true">→</span>
        </>
      )}
      <Route runner={item.toRunner} model={item.toModel ?? item.toRunner} />
      <span>· {status}</span>
      <span>· {item.reason === 'rate_limit' ? 'rate limit' : 'you chose'}</span>
    </>
  );
}

/** A runner's brand mark and the model beside it. */
function Route({ runner, model }: { readonly runner: string; readonly model: string }) {
  const brand = brandOfProvider(runner);
  return (
    <span data-provider={brand} className="inline-flex min-w-0 items-center gap-1 font-medium">
      <BrandIcon name={brand} size={14} />
      <span className="truncate" title={model}>{formatModelName(model)}</span>
    </span>
  );
}

type Handoff = NonNullable<ModelSwitchItem['handoff']>;

const STRATEGIES: Readonly<Record<Handoff['strategy'], string>> = {
  fresh_handoff: 'Fresh session with a handoff summary',
  native_compact: 'Compacted by the model itself',
  same_provider_switch: 'Same provider, context kept',
};

const LABEL = 'flex max-w-[85%] min-w-0 flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 text-center';

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

/**
 * The summary text: inline when the row carried it whole (`ready` from the start), else read from the blob on first
 * open (`idle` until then) and kept here, above the folding panel, so a fold and unfold never reads it again.
 */
type Summary = { readonly state: 'idle' } | { readonly state: 'loading' } | { readonly state: 'failed' } | { readonly state: 'ready'; readonly text: string };

const initialSummary = (handoff: Handoff | undefined): Summary =>
  handoff?.handoffBlobHash === undefined ? { state: 'ready', text: handoff?.carriedSummary ?? '' } : { state: 'idle' };

/** The row's summary and a `read` that fetches its blob; keyed by the row and its blob, so a new handoff starts over. */
function useCarriedSummary(item: ModelSwitchItem, handoff: Handoff | undefined, loadItemBlob: (itemId: number) => Promise<string>) {
  const key = `${item.id}:${handoff?.handoffBlobHash ?? ''}`;
  const [kept, setKept] = useState<{ readonly key: string; readonly summary: Summary } | null>(null);
  const summary = kept !== null && kept.key === key ? kept.summary : initialSummary(handoff);
  // the key the row has now: a read that outlives its key must not settle into (or hold up) the next one
  const liveKey = useRef(key);
  liveKey.current = key;
  const settle = (readKey: string, next: Summary) => {
    if (liveKey.current === readKey) setKept({ key: readKey, summary: next });
  };
  const read = () => {
    const readKey = key;
    settle(readKey, { state: 'loading' });
    loadItemBlob(item.id).then(
      (text) => settle(readKey, { state: 'ready', text }),
      () => settle(readKey, { state: 'failed' }),
    );
  };
  return { summary, read };
}

type OpenRecord = ((path: string) => void) | null;

function CarriedDocs({ docs, openRecord }: { readonly docs: readonly string[]; readonly openRecord: OpenRecord }) {
  const records = docs.flatMap((path) => recordKindOf(path) === 'doc' ? [{ path, kind: 'doc' as const }] : []);
  const labels = docs.filter((doc) => recordKindOf(doc) !== 'doc');
  return (
    <div data-handoff-docs className="flex flex-col gap-1">
      {labels.length > 0 && <ul className="caption flex flex-wrap gap-1 text-muted-foreground">
        {labels.map((label) => <li key={label} className="max-w-full truncate rounded-sm border px-1.5">{label}</li>)}
      </ul>}
      <AttachmentLine variant="chat" attachments={records} onOpen={openRecord} />
    </div>
  );
}

function CarriedOver({ handoff, summary, onRetry, openRecord }: { readonly handoff: Handoff; readonly summary: Summary; readonly onRetry: () => void; readonly openRecord: OpenRecord }) {
  const full = summary.state === 'ready' ? summary.text : (handoff.carriedSummary ?? '');
  return (
    <section data-handoff-carried className="flex min-w-0 flex-col gap-1.5">
      <h4 className="small font-medium text-foreground">Carried over{handoff.carriedTokens !== null && <span className="caption font-normal text-muted-foreground"> · {compactTokens(handoff.carriedTokens)} tokens</span>}</h4>
      {full !== '' && <p className="small max-h-64 overflow-y-auto break-words whitespace-pre-wrap text-foreground">{full}</p>}
      {summary.state === 'loading' && <p role="status" className="caption text-muted-foreground">Loading the full summary</p>}
      {summary.state === 'failed' && (
        <p role="alert" className="caption flex flex-wrap items-center gap-2 text-destructive">
          The full summary could not be loaded.
          <Button size="sm" variant="ghost" onClick={onRetry}>Retry</Button>
        </p>
      )}
      {handoff.attachedDocs.length > 0 && <CarriedDocs docs={handoff.attachedDocs} openRecord={openRecord} />}
      {full !== '' && (
        <div className="self-start">
          <CopyButton text={full} label="Copy summary" />
        </div>
      )}
    </section>
  );
}

/** What the switch left behind, as counts: the old model's context, what was condensed away. */
function LeftBehind({ handoff }: { readonly handoff: Handoff }) {
  return (
    <section data-handoff-dropped className="flex min-w-0 flex-col gap-0.5">
      <h4 className="small font-medium text-foreground">Condensed · left behind</h4>
      <p className="caption text-muted-foreground">
        {plural(handoff.droppedTurns, 'turn')} and {plural(handoff.droppedToolCalls, 'tool call')}
        {handoff.beforeTokens !== null && ` · ${compactTokens(handoff.beforeTokens)} tokens before`}
      </p>
    </section>
  );
}

/**
 * The chat moved to another AI tool or model, or was compacted, in place in the timeline: a centred line between two
 * hairlines, old provider and model `→` new, each with its brand mark, then what happened and why. It wraps at
 * 390 px rather than scrolling sideways.
 */
export function ModelSwitchDivider({ item, loadItemBlob, openRecord = null }: { readonly item: ModelSwitchItem; readonly loadItemBlob: (itemId: number) => Promise<string>; readonly openRecord?: OpenRecord }) {
  const handoff = item.status === 'switched' ? item.handoff : undefined;
  const { summary, read } = useCarriedSummary(item, handoff, loadItemBlob);
  // A turn that ended without a handoff keeps its row for subscribers replaying a cached spinner.
  if (item.reason === 'compacted' && item.status === 'pending' && !item.streaming) return null;
  const route = (
    <>
      <SwitchLabel item={item} />
      {handoff !== undefined && <Icon name="chevron-down" size={14} className="transition-transform group-data-[state=open]/handoff:rotate-180" />}
    </>
  );
  const rule = <span className="h-px min-w-4 flex-1 bg-border" />;
  if (handoff === undefined) {
    return (
      <div data-model-switch={item.status} className="caption flex items-center gap-3 py-1 text-muted-foreground">
        {rule}
        <div className={LABEL}>{route}</div>
        {rule}
      </div>
    );
  }
  return (
    <Collapsible data-model-switch={item.status} className="caption py-1 text-muted-foreground" onOpenChange={(open) => open && summary.state === 'idle' && read()}>
      <div className="flex items-center gap-3">
        {rule}
        <CollapsibleTrigger aria-label={`Handoff details: ${STRATEGIES[handoff.strategy]}`} className={`${LABEL} group/handoff rounded-sm hover:text-foreground touch-target`}>
          {route}
        </CollapsibleTrigger>
        {rule}
      </div>
      <CollapsibleContent className="mt-2 flex flex-col gap-3 rounded-md border bg-card p-3 text-left">
        <p className="small text-muted-foreground">{STRATEGIES[handoff.strategy]}</p>
        <CarriedOver handoff={handoff} summary={summary} onRetry={read} openRecord={openRecord} />
        <LeftBehind handoff={handoff} />
      </CollapsibleContent>
    </Collapsible>
  );
}
