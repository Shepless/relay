import type { MilestoneId } from '@relay-v3/contract';
import { History, Loader2, RefreshCw, Rocket, Timer, Zap } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Badge, type BadgeVariant } from '../ui/badge';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { cn } from '../ui/cn';
import type { ChatCard, ModelRoute } from './chat-text';

/**
 * The one semantic colour map every inline card uses for its badge and icon (frames stay neutral): `warning` asks the
 * owner, `destructive` is a rate limit, a failed release or a held slice, `highlight` is on offer (a release, a slice),
 * `info` is for their information, `success` went through, and `secondary` is history (past or settled).
 */
const CARD_TONE = {
  warning: 'text-warning',
  destructive: 'text-destructive',
  highlight: 'text-primary',
  info: 'text-info',
  success: 'text-success',
  secondary: 'text-muted-foreground',
} as const satisfies Partial<Record<BadgeVariant, string>>;

export type CardTone = keyof typeof CARD_TONE;

/** A card's head in its tone: the badge and the icon colour always agree. `aside` sits quietly at the far end. */
export const cardHead = (tone: CardTone, label: string, aside?: ReactNode) => ({
  tone,
  badge: (
    <>
      <Badge variant={tone}>{label}</Badge>
      {aside !== undefined && <span className="ml-auto text-xs text-muted-foreground tabular-nums">{aside}</span>}
    </>
  ),
});

interface InlineCardProps {
  readonly icon: ReactNode;
  readonly badge: ReactNode;
  /** Colours the icon from the card colour map; give it with its badge through `cardHead`. */
  readonly tone?: CardTone;
  readonly children: ReactNode;
  /** How the card ended (answered, released, moved, or offered earlier); a settled card keeps its frame and offers no actions. */
  readonly settled?: ReactNode;
}

/** The frame every inline card shares, for life: an icon and a badge on top, its body below, and its outcome once settled. */
export function InlineCard({ icon, badge, tone = 'secondary', children, settled }: InlineCardProps) {
  return (
    <Card className="gap-3 py-4">
      <div className={cn('flex items-center gap-2 px-4 [&>svg]:size-4', CARD_TONE[tone])}>
        {icon}
        {badge}
      </div>
      <div className="flex min-w-0 flex-col gap-3 px-4">
        {children}
        {settled !== undefined && (
          <div data-slot="settled" className="flex min-w-0 items-start gap-2 border-t pt-3 text-sm break-words [&>span]:min-w-0 [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0">
            {settled}
          </div>
        )}
      </div>
    </Card>
  );
}

/** A settled outcome told quietly: a card offered earlier, or a choice that needs no success mark. */
const pastOutcome = (text: string): ReactNode => (
  <>
    <History className="text-muted-foreground" />
    <span className="text-muted-foreground">{text}</span>
  </>
);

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
    <InlineCard icon={<RefreshCw />} {...cardHead('info', 'Auto-replan')}>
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
  const tone: CardTone = released ? 'success' : action.error !== null ? 'destructive' : offered ? 'highlight' : 'secondary';
  const settled = released ? (
    <>
      <Rocket className="text-success" />
      <span>Release started for {card.title}</span>
    </>
  ) : offered ? undefined : (
    pastOutcome('Offered earlier in this chat.')
  );
  return (
    <InlineCard
      icon={<Rocket />}
      {...cardHead(tone, released ? 'Released' : 'Release ready')}
      settled={settled}
    >
      <span className="font-semibold">{card.title}</span>
      <ReleaseStats stats={card.stats} />
      {offered && (
        <div>
          <Button size="sm" disabled={action.pending} onClick={() => action.run(() => release(card.milestoneId), () => onResolved('released'))}>
            {action.pending ? <Loader2 className="animate-spin" /> : <Rocket />}
            {action.pending ? 'Releasing…' : 'Release'}
          </Button>
        </div>
      )}
      <CardError error={action.error} />
    </InlineCard>
  );
}

function ReleaseStats({ stats }: { readonly stats: Of<'release'>['stats'] }) {
  if (stats.length === 0) return null;
  return (
    <dl className="flex flex-wrap gap-px overflow-hidden rounded-md border bg-border text-sm">
      {stats.map((stat) => (
        <div key={stat.label} className="flex min-w-0 grow basis-[6.5rem] flex-col gap-0.5 bg-card px-3 py-2">
          <dt className="text-xs break-words text-muted-foreground">{stat.label}</dt>
          <dd className="font-medium break-words">{stat.value}</dd>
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
  const waitLabel = card.resetsAt === null ? 'Wait for the limit to reset' : `Wait until ${card.resetsAt}`;
  return (
    <InlineCard
      icon={<Timer />}
      {...cardHead(settled === undefined ? 'destructive' : 'secondary', 'Rate limit')}
      settled={settled === undefined ? undefined : pastOutcome(settled)}
    >
      <p className="text-sm">
        <span className="font-medium">{routeLabel(card.from)} hit its rate limit.</span>
        {settled === undefined && <span className="text-muted-foreground"> Your message has not been sent anywhere else: choose where it goes.</span>}
      </p>
      {settled === undefined && (
        <>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={action.pending} onClick={() => action.run(() => move(card.to), () => onResolved(`You moved this chat from ${routeLabel(card.from)} to ${routeLabel(card.to)}.`))}>
              <Zap /> Move chat to {routeLabel(card.to)}
            </Button>
            <Button size="sm" variant="outline" disabled={action.pending} onClick={() => onResolved(`You chose to wait for ${routeLabel(card.from)}'s limit to reset.`)}>
              <Timer /> {waitLabel}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">Moving rebuilds the prompt cache on the new model; the thread comes with it.</p>
        </>
      )}
      <CardError error={action.error} />
    </InlineCard>
  );
}
