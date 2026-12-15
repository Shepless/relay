import { useEffect, useState } from 'react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible';
import type { ModelSwitchItem } from './chat-exchanges';
import { compactTokens } from './format-tokens';
import { Button } from './relay/Button';
import { BrandIcon } from './relay/BrandIcon';
import { brandOfProvider } from './relay/brands';
import { Icon } from './relay/Icon';

const REASONS: Readonly<Record<ModelSwitchItem['reason'], string>> = { rate_limit: 'rate limit', you_chose: 'you chose', compacted: 'compacted' };

/** What happened, in words: still handing context over, or done (a compaction says so rather than naming the model again). */
function statusOf(item: ModelSwitchItem): string {
  if (item.status === 'pending') return 'Context handoff pending';
  return item.reason === 'compacted' ? 'Compacted' : `Switched to ${item.toModel ?? item.toRunner}`;
}

/** A runner's brand mark and the model beside it. */
function Route({ runner, model }: { readonly runner: string; readonly model: string }) {
  const brand = brandOfProvider(runner);
  return (
    <span data-provider={brand} className="inline-flex min-w-0 items-center gap-1 font-medium">
      <BrandIcon name={brand} size={14} />
      <span className="truncate">{model}</span>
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

/** The summary text: inline when the row carried it whole, else read once from the blob on first open (retry after a failure). */
type Summary = { readonly state: 'loading' } | { readonly state: 'failed' } | { readonly state: 'ready'; readonly text: string };

function CarriedOver({ item, handoff, loadItemBlob }: { readonly item: ModelSwitchItem; readonly handoff: Handoff; readonly loadItemBlob: (itemId: number) => Promise<string> }) {
  const [summary, setSummary] = useState<Summary>(handoff.handoffBlobHash === undefined ? { state: 'ready', text: handoff.carriedSummary ?? '' } : { state: 'loading' });
  const [copied, setCopied] = useState(false);
  const full = summary.state === 'ready' ? summary.text : (handoff.carriedSummary ?? '');
  // This card mounts only while open, so the one read starts on first open; a retry re-enters `loading` by hand.
  useEffect(() => {
    if (summary.state !== 'loading') return;
    let current = true;
    loadItemBlob(item.id).then(
      (text) => current && setSummary({ state: 'ready', text }),
      () => current && setSummary({ state: 'failed' }),
    );
    return () => void (current = false);
  }, [summary.state, item.id, loadItemBlob]);
  const load = () => setSummary({ state: 'loading' });
  const copy = () => {
    navigator.clipboard.writeText(full).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };
  return (
    <section data-handoff-carried className="flex min-w-0 flex-col gap-1.5">
      <h4 className="small font-medium text-foreground">Carried over{handoff.carriedTokens !== null && <span className="caption font-normal text-muted-foreground"> · {compactTokens(handoff.carriedTokens)} tokens</span>}</h4>
      {full !== '' && <p className="small break-words whitespace-pre-wrap text-foreground">{full}</p>}
      {summary.state === 'loading' && <p role="status" className="caption text-muted-foreground">Loading the full summary</p>}
      {summary.state === 'failed' && (
        <p role="alert" className="caption flex flex-wrap items-center gap-2 text-destructive">
          The full summary could not be loaded.
          <Button size="sm" variant="ghost" onClick={load}>Retry</Button>
        </p>
      )}
      {handoff.attachedDocs.length > 0 && (
        <ul data-handoff-docs className="caption flex flex-wrap gap-1 text-muted-foreground">
          {handoff.attachedDocs.map((doc) => (
            <li key={doc} className="max-w-full truncate rounded-sm border px-1.5">{doc}</li>
          ))}
        </ul>
      )}
      {full !== '' && (
        <Button size="sm" variant="ghost" className="self-start" onClick={copy}>
          {copied ? 'Copied' : 'Copy summary'}
        </Button>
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
export function ModelSwitchDivider({ item, loadItemBlob }: { readonly item: ModelSwitchItem; readonly loadItemBlob: (itemId: number) => Promise<string> }) {
  const status = statusOf(item);
  const handoff = item.status === 'switched' ? item.handoff : undefined;
  const route = (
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
      {status !== 'Compacted' && <span>· {REASONS[item.reason]}</span>}
      {handoff !== undefined && <Icon name="chevron-down" size={14} />}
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
    <Collapsible data-model-switch={item.status} className="caption py-1 text-muted-foreground">
      <div className="flex items-center gap-3">
        {rule}
        <CollapsibleTrigger aria-label={`Handoff details: ${STRATEGIES[handoff.strategy]}`} className={`${LABEL} rounded-sm hover:text-foreground`}>
          {route}
        </CollapsibleTrigger>
        {rule}
      </div>
      <CollapsibleContent className="mt-2 flex flex-col gap-3 rounded-md border bg-card p-3 text-left">
        <p className="small text-muted-foreground">{STRATEGIES[handoff.strategy]}</p>
        <CarriedOver item={item} handoff={handoff} loadItemBlob={loadItemBlob} />
        <LeftBehind handoff={handoff} />
      </CollapsibleContent>
    </Collapsible>
  );
}
