import type { ModelSwitchItem } from './chat-exchanges';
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

/**
 * The chat moved to another AI tool or model, or was compacted, in place in the timeline: a centred line between two
 * hairlines, old provider and model `→` new, each with its brand mark, then what happened and why. It wraps at
 * 390 px rather than scrolling sideways.
 */
export function ModelSwitchDivider({ item }: { readonly item: ModelSwitchItem }) {
  const status = statusOf(item);
  return (
    <div data-model-switch={item.status} className="caption flex items-center gap-3 py-1 text-muted-foreground">
      <span className="h-px min-w-4 flex-1 bg-border" />
      <div className="flex max-w-[85%] min-w-0 flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 text-center">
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
      </div>
      <span className="h-px min-w-4 flex-1 bg-border" />
    </div>
  );
}
