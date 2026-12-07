import type { MilestoneId } from '@relay-v3/contract';
import { GitMerge, Loader2, RefreshCw, Rocket, Timer, Zap } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { cn } from '../ui/cn';
import type { ChatCard, ModelRoute } from './chat-text';

/** The frame every inline card shares: an icon and a badge on top, its body below. */
export function InlineCard({ icon, badge, children, className }: { readonly icon: ReactNode; readonly badge: ReactNode; readonly children: ReactNode; readonly className?: string }) {
  return (
    <Card className={cn('gap-3 py-4', className)}>
      <div className="flex items-center gap-2 px-4 text-muted-foreground [&>svg]:size-4">
        {icon}
        {badge}
      </div>
      <div className="flex min-w-0 flex-col gap-3 px-4">{children}</div>
    </Card>
  );
}

/** One card action at a time: while it runs the card shows it, and if it fails the card says why. */
export function useCardAction() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (action: () => Promise<unknown>, then?: () => void) => {
    setPending(true);
    setError(null);
    action().then(
      () => {
        setPending(false);
        then?.();
      },
      (failure: unknown) => {
        setPending(false);
        setError(failure instanceof Error ? failure.message : String(failure));
      },
    );
  };
  return { pending, error, run };
}

export function CardError({ error }: { readonly error: string | null }) {
  return error === null ? null : (
    <p role="alert" className="text-xs text-destructive">
      {error}
    </p>
  );
}

type Of<T extends ChatCard['type']> = Extract<ChatCard, { type: T }>;

const MARK_COLOUR = { '+': 'text-success', '-': 'text-destructive', '~': 'text-info' } as const;

export function ReplanCard({ card }: { readonly card: Of<'replan'> }) {
  return (
    <InlineCard icon={<RefreshCw />} badge={<Badge variant="info">Auto-replan</Badge>}>
      {card.summary !== '' && <p className="text-sm">{card.summary}</p>}
      {card.changes.length > 0 && (
        <ul className="flex flex-col divide-y rounded-md border text-sm">
          {card.changes.map((change) => (
            <li key={`${change.mark}${change.name}`} className="flex min-w-0 items-baseline gap-3 px-3 py-2">
              <span className={cn('w-3 shrink-0 font-mono', MARK_COLOUR[change.mark])}>{change.mark === '-' ? '−' : change.mark}</span>
              <span className="min-w-0 font-medium break-words">{change.name}</span>
              <span className="min-w-0 flex-1 truncate text-muted-foreground">{change.note}</span>
            </li>
          ))}
        </ul>
      )}
    </InlineCard>
  );
}

interface ResolvableProps<T extends ChatCard['type']> {
  readonly card: Of<T>;
  /** In Lead's newest turn, so still on offer; an older one is history and has no buttons. */
  readonly live: boolean;
  /** What the owner just chose on this card, kept by the feed so a row scrolled away and back still shows it. */
  readonly resolved: string | undefined;
  readonly onResolved: (choice: string) => void;
}

export function ReleaseCard({ card, live, resolved, onResolved, release }: ResolvableProps<'release'> & { readonly release: (milestoneId: MilestoneId) => Promise<unknown> }) {
  const action = useCardAction();
  const released = resolved === 'released';
  const offered = live && !released;
  return (
    <InlineCard
      className={cn(offered && 'border-primary/40')}
      icon={<Rocket className={offered ? 'text-primary' : undefined} />}
      badge={released ? <Badge variant="success">Released</Badge> : <Badge variant={offered ? 'default' : 'secondary'}>Release ready</Badge>}
    >
      <span className="font-semibold">{card.title}</span>
      <ReleaseStats stats={card.stats} />
      {released && (
        <span className="flex items-center gap-2 text-sm">
          <GitMerge className="size-4 text-success" /> Release started for {card.milestoneId}
        </span>
      )}
      {offered && (
        <div>
          <Button size="sm" disabled={action.pending} onClick={() => action.run(() => release(card.milestoneId), () => onResolved('released'))}>
            {action.pending ? <Loader2 className="animate-spin" /> : <Rocket />}
            {action.pending ? 'Releasing…' : `Release ${card.milestoneId}`}
          </Button>
        </div>
      )}
      {!live && !released && <p className="text-xs text-muted-foreground">Offered earlier in this chat.</p>}
      <CardError error={action.error} />
    </InlineCard>
  );
}

function ReleaseStats({ stats }: { readonly stats: Of<'release'>['stats'] }) {
  if (stats.length === 0) return null;
  return (
    <dl className="grid grid-cols-3 gap-px overflow-hidden rounded-md border bg-border text-sm">
      {stats.map((stat) => (
        <div key={stat.label} className="flex min-w-0 flex-col gap-0.5 bg-card px-3 py-2">
          <dt className="truncate text-xs text-muted-foreground">{stat.label}</dt>
          <dd className="truncate font-medium">{stat.value}</dd>
        </div>
      ))}
    </dl>
  );
}

const routeLabel = (route: ModelRoute): string => `${route.runner} · ${route.model}`;

/** A rate limit: the chat moves to another model only on the owner's click, never by itself. */
export function HandoffCard({ card, live, resolved, onResolved, move }: ResolvableProps<'handoff'> & { readonly move: (route: ModelRoute) => Promise<unknown> }) {
  const action = useCardAction();
  const settled = resolved ?? (live ? undefined : `${routeLabel(card.from)} hit its rate limit earlier in this chat.`);
  if (settled !== undefined) {
    return (
      <div className="flex items-center gap-3 text-xs text-muted-foreground">
        <span className="h-px flex-1 bg-border" />
        <span className="max-w-[80%] text-center">{settled}</span>
        <span className="h-px flex-1 bg-border" />
      </div>
    );
  }
  const waitLabel = card.resetsAt === null ? 'Wait for the limit to reset' : `Wait until ${card.resetsAt}`;
  return (
    <InlineCard className="border-destructive/40" icon={<Timer className="text-destructive" />} badge={<Badge variant="destructive">Rate limit</Badge>}>
      <p className="text-sm">
        <span className="font-medium">{routeLabel(card.from)} hit its rate limit.</span>{' '}
        <span className="text-muted-foreground">Your message has not been sent anywhere else: choose where it goes.</span>
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={action.pending} onClick={() => action.run(() => move(card.to), () => onResolved(`You moved this chat from ${routeLabel(card.from)} to ${routeLabel(card.to)}.`))}>
          <Zap /> Move chat to {routeLabel(card.to)}
        </Button>
        <Button size="sm" variant="outline" disabled={action.pending} onClick={() => onResolved(`You chose to wait for ${routeLabel(card.from)}'s limit to reset.`)}>
          <Timer /> {waitLabel}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">Moving rebuilds the prompt cache on the new model; the thread comes with it.</p>
      <CardError error={action.error} />
    </InlineCard>
  );
}
