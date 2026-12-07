import { ArrowLeftRight } from 'lucide-react';
import type { ModelSwitchItem } from './chat-exchanges';
import { ProviderName } from './ProviderLogo';

const REASONS: Readonly<Record<ModelSwitchItem['reason'], string>> = { rate_limit: 'rate limit', you_chose: 'you chose', compacted: 'compacted' };

/** What happened, in words: still handing context over, or done (a compaction says so rather than naming the model again). */
function statusOf(item: ModelSwitchItem): string {
  if (item.status === 'pending') return 'Context handoff pending';
  return item.reason === 'compacted' ? 'Compacted' : `Switched to ${item.toModel ?? item.toRunner}`;
}

/**
 * The chat moved to another AI tool or model, or was compacted, in place in the timeline: a centred line between two
 * hairlines, old provider and model `→` new, each in its brand colour, then what happened and why. It wraps at
 * 390 px rather than scrolling sideways.
 */
export function ModelSwitchDivider({ item }: { readonly item: ModelSwitchItem }) {
  const status = statusOf(item);
  return (
    <div data-model-switch={item.status} className="flex items-center gap-3 py-1 text-xs text-muted-foreground">
      <span className="h-px min-w-4 flex-1 bg-border" />
      <div className="flex max-w-[85%] min-w-0 flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 text-center">
        <ArrowLeftRight aria-hidden="true" className="size-3.5 shrink-0" />
        {item.fromRunner !== null && (
          <>
            <ProviderName provider={item.fromRunner}>{item.fromModel ?? item.fromRunner}</ProviderName>
            <span aria-hidden="true">→</span>
          </>
        )}
        <ProviderName provider={item.toRunner}>{item.toModel ?? item.toRunner}</ProviderName>
        <span>· {status}</span>
        {status !== 'Compacted' && <span>· {REASONS[item.reason]}</span>}
      </div>
      <span className="h-px min-w-4 flex-1 bg-border" />
    </div>
  );
}
