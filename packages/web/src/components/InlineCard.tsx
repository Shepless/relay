import { useState, type ReactNode } from 'react';
import { cn } from '../ui/cn';
import type { ChatCard, ModelRoute } from './chat-text';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { Panel } from './relay/Panel';
import { StatusBadge, type StatusTone } from './relay/Status';

/**
 * The one semantic colour map every inline card uses for its badge and icon: `warning` asks the owner, `destructive` is
 * a rate limit, a failed release or a held slice, `highlight` is on offer (a release, a slice), `info` is for their
 * information, `success` went through, and `secondary` is history (past or settled).
 */
const CARD_TONE = {
  warning: 'text-warning',
  destructive: 'text-destructive',
  highlight: 'text-primary',
  info: 'text-info',
  success: 'text-success',
  secondary: 'text-muted-foreground',
} as const;

export type CardTone = keyof typeof CARD_TONE;

/** The status tone a card tone's badge wears; highlight and secondary are facts, not states, so they take a plain Badge. */
const STATUS_OF: Readonly<Record<CardTone, StatusTone | null>> = {
  warning: 'needs_user', destructive: 'failed', success: 'completed', info: 'retrying', highlight: null, secondary: null,
};

/** The Panel border a card tone asks for: amber while it waits on the owner, red when it broke. */
const PANEL_TONE = { warning: 'attention', destructive: 'failed' } as const;

/** A card's head in its tone: the badge and the icon colour always agree. `aside` sits quietly at the far end. */
export const cardHead = (tone: CardTone, label: string, aside?: ReactNode) => {
  const status = STATUS_OF[tone];
  return {
    tone,
    badge: (
      <>
        {status === null ? <Badge variant={tone === 'secondary' ? 'outline' : 'neutral'} className={tone === 'highlight' ? 'text-primary' : undefined}>{label}</Badge> : <StatusBadge tone={status} icon={false}>{label}</StatusBadge>}
        {aside !== undefined && <span className="caption ml-auto text-muted-foreground">{aside}</span>}
      </>
    ),
  };
};

interface InlineCardProps {
  readonly icon: ReactNode;
  readonly badge: ReactNode;
  /** Colours the icon from the card colour map and frames the card amber (`warning`) or red (`destructive`); give it with its badge through `cardHead`. */
  readonly tone?: CardTone;
  readonly children: ReactNode;
  /** How the card ended (answered, released, moved, or offered earlier); a settled card keeps its frame and offers no actions. */
  readonly settled?: ReactNode;
}

/** The frame every inline card shares, for life: an icon and a badge on top, its body below, and its outcome once settled. */
export function InlineCard({ icon, badge, tone = 'secondary', children, settled }: InlineCardProps) {
  const frame = tone === 'warning' || tone === 'destructive' ? PANEL_TONE[tone] : 'default';
  return (
    <div data-slot="card" className="min-w-0">
      <Panel tone={settled === undefined ? frame : 'default'}>
        <div data-slot="card-head" className={cn('flex min-h-11 min-w-0 items-center gap-2 px-4 py-2 text-sm [&>svg]:size-4 [&>svg]:shrink-0', CARD_TONE[tone])}>
          {icon}
          {badge}
        </div>
        <div className="flex min-w-0 flex-col gap-3 px-4 py-3">{children}</div>
        {settled !== undefined && (
          <div data-slot="settled" className="flex min-w-0 items-start gap-2 px-4 py-3 text-sm break-words [&>span]:min-w-0 [&>svg]:mt-0.5 [&>svg]:shrink-0">
            {settled}
          </div>
        )}
      </Panel>
    </div>
  );
}

/** The buttons a card offers: side by side on a wide screen, stacked full-width 44px below `md`. */
export function CardActions({ children }: { readonly children: ReactNode }) {
  return <div className="flex min-w-0 flex-wrap items-center gap-2 max-md:flex-col max-md:items-stretch max-md:[&>button]:h-11 max-md:[&>button]:w-full">{children}</div>;
}

/** A settled outcome told quietly: a card offered earlier, or a choice that needs no success mark. */
export const pastOutcome = (text: string): ReactNode => (
  <>
    <Icon name="clock" size={16} className="text-muted-foreground" />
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
    <p role="alert" className="caption text-destructive">
      {error}
    </p>
  );
}

type Of<T extends ChatCard['type']> = Extract<ChatCard, { type: T }>;

const MARK_COLOUR = { '+': 'text-success', '-': 'text-destructive', '~': 'text-info' } as const;

export function ReplanCard({ card }: { readonly card: Of<'replan'> }) {
  return (
    <InlineCard icon={<Icon name="refresh-cw" />} {...cardHead('info', 'Auto-replan')}>
      {card.summary !== '' && <p className="text-sm">{card.summary}</p>}
      {card.changes.length > 0 && (
        <ul className="flex flex-col divide-y rounded-md border text-sm">
          {card.changes.map((change) => (
            <li key={`${change.mark}${change.name}`} className="flex min-w-0 items-baseline gap-3 px-3 py-2">
              <span className={cn('code w-3 shrink-0', MARK_COLOUR[change.mark])}>{change.mark === '-' ? '−' : change.mark}</span>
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

const routeLabel = (route: ModelRoute): string => `${route.runner} · ${route.model}`;

/** A rate limit: the chat moves to another model only on the owner's click, never by itself. */
export function HandoffCard({ card, live, resolved, onResolved, move }: ResolvableProps<'handoff'> & { readonly move: (route: ModelRoute) => Promise<unknown> }) {
  const action = useCardAction();
  const settled = resolved ?? (live ? undefined : `${routeLabel(card.from)} hit its rate limit earlier in this chat.`);
  const waitLabel = card.resetsAt === null ? 'Wait for the limit to reset' : `Wait until ${card.resetsAt}`;
  return (
    <InlineCard
      icon={<Icon name="clock" />}
      {...cardHead(settled === undefined ? 'destructive' : 'secondary', 'Rate limit')}
      settled={settled === undefined ? undefined : pastOutcome(settled)}
    >
      <p className="text-sm">
        <span className="font-medium">{routeLabel(card.from)} hit its rate limit.</span>
        {settled === undefined && <span className="text-muted-foreground"> Your message has not been sent anywhere else: choose where it goes.</span>}
      </p>
      {settled === undefined && (
        <>
          <CardActions>
            <Button variant="primary" size="sm" icon="zap" disabled={action.pending} onClick={() => action.run(() => move(card.to), () => onResolved(`You moved this chat from ${routeLabel(card.from)} to ${routeLabel(card.to)}.`))}>
              Move chat to {routeLabel(card.to)}
            </Button>
            <Button size="sm" icon="clock" disabled={action.pending} onClick={() => onResolved(`You chose to wait for ${routeLabel(card.from)}'s limit to reset.`)}>
              {waitLabel}
            </Button>
          </CardActions>
          <p className="caption text-muted-foreground">Moving rebuilds the prompt cache on the new model; the thread comes with it.</p>
        </>
      )}
      <CardError error={action.error} />
    </InlineCard>
  );
}
