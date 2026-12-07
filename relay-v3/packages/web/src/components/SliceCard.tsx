import type { SliceId } from '@relay-v3/contract';
import { SquareKanban } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useSlideOver } from '../layouts/slide-over';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import type { ChatCard } from './chat-text';
import { InlineCard } from './InlineCard';

type SliceCardData = Extract<ChatCard, { type: 'slice' }>;

interface SliceCardProps {
  readonly card: SliceCardData;
  /** Reads the slice's plan when the owner opens it, not before. */
  readonly loadPlan: (sliceId: SliceId) => Promise<string>;
}

/** A compact slice card in the feed; Open shows its plan in the one contextual slide-over. */
export function SliceCard({ card, loadPlan }: SliceCardProps) {
  const slideOver = useSlideOver();
  const open = () => slideOver.open({ title: card.title, description: card.sliceId, body: <SlicePlan sliceId={card.sliceId} loadPlan={loadPlan} /> });
  return (
    <InlineCard icon={<SquareKanban />} badge={<Badge variant="info">Slice</Badge>}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <span className="font-mono text-xs text-muted-foreground">{card.sliceId}</span>
          <span className="font-semibold break-words">{card.title}</span>
          {card.summary !== '' && <span className="text-sm text-muted-foreground">{card.summary}</span>}
        </div>
        <Button variant="outline" size="sm" onClick={open}>
          Open slice
        </Button>
      </div>
    </InlineCard>
  );
}

type PlanState = { readonly status: 'loading' } | { readonly status: 'ready'; readonly plan: string } | { readonly status: 'error'; readonly message: string };

function SlicePlan({ sliceId, loadPlan }: { readonly sliceId: SliceId; readonly loadPlan: (sliceId: SliceId) => Promise<string> }) {
  const [state, setState] = useState<PlanState>({ status: 'loading' });
  useEffect(() => {
    let current = true;
    loadPlan(sliceId).then(
      (plan) => current && setState({ status: 'ready', plan }),
      (error: unknown) => current && setState({ status: 'error', message: error instanceof Error ? error.message : String(error) }),
    );
    return () => {
      current = false;
    };
  }, [sliceId, loadPlan]);
  if (state.status === 'loading') return <p className="text-sm text-muted-foreground">Loading the plan…</p>;
  if (state.status === 'error') return <p className="text-sm text-destructive">{state.message}</p>;
  return <div className="text-sm leading-relaxed break-words whitespace-pre-wrap">{state.plan}</div>;
}
