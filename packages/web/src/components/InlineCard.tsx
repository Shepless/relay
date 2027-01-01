import type { RenderedSurface } from '@relay-v3/contract';
import { OwnerSurface } from './relay/OwnerSurface';
import { describeSurface } from '../transport/error';
import { useState, type ReactNode } from 'react';
import { cn } from '../ui/cn';
import type { ChatCard, ModelRoute } from './chat-text';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { StatusDot, type StatusTone } from './relay/Status';

export type CardTone = 'warning' | 'destructive' | 'highlight' | 'info' | 'success' | 'secondary';

const STATUS_OF: Readonly<Record<CardTone, StatusTone | null>> = {
  warning: 'needs_user', destructive: 'failed', success: 'completed', info: 'retrying', highlight: null, secondary: null,
};

export function CardStatus({ tone, children }: { readonly tone: StatusTone; readonly children: ReactNode }) {
  return <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold"><StatusDot tone={tone} />{children}</span>;
}

export const cardHead = (tone: CardTone, label: string, aside?: ReactNode) => {
  const status = STATUS_OF[tone];
  return {
    tone,
    badge: (
      <>
        {status === null ? <span className="text-[13px] font-semibold">{label}</span> : <CardStatus tone={status}>{label}</CardStatus>}
        {aside !== undefined && <span className="caption ml-auto text-muted-foreground">{aside}</span>}
      </>
    ),
  };
};

interface InlineCardProps {
  readonly icon: ReactNode;
  readonly badge: ReactNode;
  readonly tone?: CardTone;
  readonly children: ReactNode;
  /** How the card ended (answered, released, moved, or offered earlier); a settled card keeps its frame and offers no actions. */
  readonly settled?: ReactNode;
}

export const chatSurface = 'min-w-0 rounded-xl border border-hairline bg-card tabular-nums';

interface StripProps {
  readonly label: string;
  readonly summary: string;
  readonly children: ReactNode;
  readonly success: boolean;
  /** Keeps failed cards expanded with destructive styling instead of hiding behind a muted clock icon. */
  readonly failed?: boolean;
}

export function InlineCard(props: InlineCardProps | StripProps) {
  if ('summary' in props) return <SettledStrip {...props} />;
  const { icon, badge, tone = 'secondary', children, settled } = props;
  return (
    <div data-slot="card" className="min-w-0 [overflow-wrap:anywhere]">
      <div className={cn(chatSurface, 'shrink-0 overflow-hidden')}>
        <div className="flex min-w-0 flex-col text-[13px]">
          <div
            data-slot="card-head"
            data-tone={tone}
            className={cn(
              'flex min-w-0 flex-wrap items-center gap-2 border-b border-edge px-3 py-2',
              tone === 'warning' && 'border-warning/25 bg-warning/10',
              tone === 'destructive' && 'border-destructive/25 bg-destructive/10',
            )}
          >
            <span className="caption shrink-0 text-muted-foreground [&>svg]:size-4">{icon}</span>
            {badge}
          </div>
          <div className="flex min-w-0 flex-col gap-2 px-3 py-2.5">
            {children}
            {settled !== undefined && (
              <div data-slot="settled" className="flex min-w-0 items-start gap-2 [&>span]:min-w-0 [&>svg]:mt-0.5 [&>svg]:shrink-0">
                {settled}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

const STRIP_STYLES = {
  failed: {
    card: 'border-destructive/35 text-foreground',
    summary: 'border-b border-destructive/25 bg-destructive/10 text-destructive',
    icon: 'shrink-0 text-destructive',
    label: 'text-destructive',
    text: 'min-w-0 break-words text-foreground',
    body: 'pt-2.5',
  },
  normal: {
    card: 'text-muted-foreground',
    summary: '',
    icon: undefined,
    label: 'text-foreground',
    text: 'truncate',
    body: '',
  },
} as const;

function SettledStrip({ label, summary, children, success, failed = false }: StripProps) {
  const [open, setOpen] = useState(failed);
  const [wasFailed, setWasFailed] = useState(failed);
  if (failed !== wasFailed) {
    setWasFailed(failed);
    if (failed) setOpen(true);
  }
  const style = failed ? STRIP_STYLES.failed : STRIP_STYLES.normal;
  const icon = success ? 'check' : failed ? 'octagon-x' : 'clock';
  return (
    <details
      data-slot="card"
      data-failed={failed ? 'true' : undefined}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className={cn(chatSurface, 'group text-[13px]', style.card)}
    >
      <summary className={cn('flex min-h-11 cursor-pointer list-none items-center gap-2 px-3 py-1.5 md:min-h-8', style.summary)}>
        <Icon name={icon} className={style.icon} />
        <strong className={cn('shrink-0 font-semibold', style.label)}>{label}</strong>
        <span className={style.text}>· {summary}</span>
        <Icon name="chevron-right" className="ml-auto shrink-0 group-open:rotate-90" />
      </summary>
      <div data-slot="settled" className={cn('px-3 pb-2.5 [overflow-wrap:anywhere]', style.body)}>{children}</div>
    </details>
  );
}

/** The buttons a card offers: side by side on a wide screen, stacked full-width below `md`. */
export function CardActions({ children }: { readonly children: ReactNode }) {
  return <div className="flex min-w-0 flex-wrap items-center gap-2 [&>button]:rounded-full [&>button]:max-w-full [&>button]:whitespace-normal max-md:flex-col max-md:items-stretch max-md:[&>button]:h-auto max-md:[&>button]:min-h-9 max-md:[&>button]:w-full max-md:[&>button]:py-2">{children}</div>;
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
  const [error, setError] = useState<RenderedSurface | null>(null);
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
        setError(describeSurface(failure));
      },
    );
  };
  return { pending, error, run };
}

export function CardError({ error }: { readonly error: RenderedSurface | null }) {
  return error && <OwnerSurface variant="inline" surface={error} />;
}

type Of<T extends ChatCard['type']> = Extract<ChatCard, { type: T }>;

const MARK_COLOUR = { '+': 'text-success', '-': 'text-destructive', '~': 'text-info' } as const;

export function ReplanCard({ card }: { readonly card: Of<'replan'> }) {
  return (
    <InlineCard icon={<Icon name="rotate-ccw" />} {...cardHead('secondary', 'Auto-replan')}>
      {card.summary !== '' && <p className="text-muted-foreground">{card.summary}</p>}
      {card.changes.length > 0 && (
        <ul className="flex flex-col divide-y divide-hairline">
          {card.changes.map((change) => (
            <li key={`${change.mark}${change.name}`} className="flex min-w-0 items-baseline gap-2 py-1.5">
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
  const moveOutcome = `You moved this chat from ${routeLabel(card.from)} to ${routeLabel(card.to)}.`;
  const settled = resolved ?? (live ? undefined : `${routeLabel(card.from)} hit its rate limit earlier in this chat.`);
  if (settled !== undefined) {
    const moved = resolved === moveOutcome;
    return (
      <InlineCard label={moved ? 'Chat moved' : 'Rate limit'} summary={routeLabel(moved ? card.to : card.from)} success={moved}>
        {settled}
      </InlineCard>
    );
  }
  const waitLabel = card.resetsAt === null ? 'Wait for the limit to reset' : `Wait until ${card.resetsAt}`;
  return (
    <InlineCard
      icon={<Icon name="clock" />}
      {...cardHead('destructive', 'Rate limit')}
    >
      <p>
        <span className="font-medium">{routeLabel(card.from)} hit its rate limit.</span>
        <span className="text-muted-foreground"> Your message has not been sent anywhere else: choose where it goes.</span>
      </p>
      <CardActions>
        <Button variant="primary" size="sm" icon="zap" disabled={action.pending} onClick={() => action.run(() => move(card.to), () => onResolved(moveOutcome))}>
          Move chat to {routeLabel(card.to)}
        </Button>
        <Button size="sm" icon="clock" disabled={action.pending} onClick={() => onResolved(`You chose to wait for ${routeLabel(card.from)}'s limit to reset.`)}>
          {waitLabel}
        </Button>
      </CardActions>
      <p className="caption text-muted-foreground">Moving rebuilds the prompt cache on the new model; the thread comes with it.</p>
      <CardError error={action.error} />
    </InlineCard>
  );
}
