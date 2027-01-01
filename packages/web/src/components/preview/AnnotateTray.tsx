import type { RenderedSurface } from '@relay-v3/contract';
import { OwnerSurface } from '../relay/OwnerSurface';
import type { KeyboardEvent } from 'react';
import { cn } from '../../ui/cn';
import { Kbd } from '../relay/Badge';
import { Button, IconButton } from '../relay/Button';
import { Input } from '../relay/Form';
import { StatusDot } from '../relay/Status';
import type { AnnotateSession, Sender } from './useAnnotation';

interface ChromeProps {
  readonly session: AnnotateSession;
  readonly sender: Sender;
}

function errorSummary(session: AnnotateSession): string {
  const total = session.consoleErrors.length + session.networkErrors.length;
  if (session.networkErrors.length === 0) return `${total} console ${total === 1 ? 'error' : 'errors'} attached`;
  return `${total} ${total === 1 ? 'error' : 'errors'} attached`;
}

/** Centered floating bottom action pill for desktop and collapsed mobile feedback mode. */
export function FeedbackPill({ session, sender }: ChromeProps) {
  const { annotation, phone, onExit } = session;
  const count = annotation.pins.length;
  const errors = session.consoleErrors.length + session.networkErrors.length;
  const pillClass = cn(
    'pointer-events-auto absolute left-1/2 z-20 flex max-w-[calc(100%-24px)] -translate-x-1/2 items-center gap-2.5 rounded-[12px] border border-raised-edge bg-composer/95 whitespace-nowrap shadow-glass backdrop-blur-md',
    phone ? 'bottom-3.5 h-12 pr-1.5 pl-3.5' : 'bottom-4 h-[42px] pr-1.5 pl-3.5',
  );
  if (count === 0) {
    return (
      <div role="toolbar" aria-label="Feedback" className={pillClass}>
        <span className="small truncate text-muted-foreground">
          {phone ? 'Tap an element or drag a box' : 'Click an element or drag a box'}
        </span>
        {phone ? null : <Kbd>Esc</Kbd>}
        <IconButton icon="x" label="Pause feedback" size="sm" onClick={onExit} />
      </div>
    );
  }
  const summary = errorSummary(session);
  return (
    <div role="toolbar" aria-label="Feedback" className={pillClass}>
      <span className="small tabular-nums">
        <strong className="font-semibold">{count}</strong> {count === 1 ? 'note' : 'notes'}
      </span>
      {errors > 0 ? (
        phone || session.sessionId ? (
          <span className="caption inline-flex items-center gap-1.5 text-muted-foreground" aria-label={summary} title={summary}>
            <StatusDot tone="failed" />
            {errors}
          </span>
        ) : (
          <>
            <span className="h-4 w-px bg-hairline" aria-hidden="true" />
            <span className="caption inline-flex items-center gap-1.5 text-muted-foreground" title={`${summary} with the route`}>
              <StatusDot tone="failed" />
              {summary}
            </span>
          </>
        )
      ) : null}
      <Button variant="primary" size="sm" icon="send" disabled={sender.sending} loading={sender.sending} onClick={sender.send}>
        {session.sessionId ? 'Send to prototype' : 'Send to Lead'}
      </Button>
      <Button variant="ghost" size="sm" disabled={sender.sending} onClick={annotation.reset}>Clear</Button>
      <IconButton icon="x" label="Pause feedback" size="sm" onClick={onExit} />
    </div>
  );
}

/** Slim `390px` mobile docked input bar keeping 80%+ of the previewed page visible. */
export function MobileFeedbackDock({ session }: { readonly session: AnnotateSession }) {
  const { annotation } = session;
  const pin = annotation.pins.find((each) => each.n === annotation.selected);
  if (pin === undefined) return null;
  const count = annotation.pins.length;
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      annotation.select(null);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      annotation.select(null);
    }
  };
  return (
    <div role="dialog" aria-modal="false" aria-label={`Feedback ${pin.n}`} className="pointer-events-auto absolute inset-x-0 bottom-0 z-20 flex flex-col gap-1 border-t border-hairline bg-composer px-2 pt-1.5 pb-2">
      {count >= 2 ? (
        <div role="group" aria-label="Pins" className="flex items-center gap-1.5 overflow-x-auto px-1 pt-0.5 scrollbar-none">
          {annotation.pins.map((each) => (
            <button
              key={each.n}
              type="button"
              aria-pressed={each.n === pin.n}
              onClick={() => annotation.select(each.n)}
              className={cn(
                'touch-target h-7 min-w-8 shrink-0 rounded-full px-2.5 text-xs font-semibold tabular-nums',
                each.n === pin.n ? 'bg-primary text-primary-foreground' : 'border border-raised-edge text-muted-foreground',
              )}
            >
              {each.n}
            </button>
          ))}
          <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">{count} notes</span>
        </div>
      ) : null}
      <div className="flex min-w-0 items-center gap-1">
        <span className="mx-1 grid size-5 shrink-0 place-items-center rounded-full bg-primary text-[11px] font-semibold text-primary-foreground tabular-nums">
          {pin.n}
        </span>
        <Input
          autoFocus
          variant="ghost"
          aria-label={`Feedback for pin ${pin.n}`}
          placeholder="Add feedback…"
          value={pin.note}
          onChange={(event) => annotation.update(pin.n, { note: event.target.value })}
          onKeyDown={onKeyDown}
          className="h-11 flex-1"
        />
        <IconButton icon="trash-2" label={`Remove pin ${pin.n}`} size="md" onClick={() => annotation.remove(pin.n)} />
        <IconButton icon="check" label="Done" size="md" className="text-primary" onClick={() => annotation.select(null)} />
      </div>
    </div>
  );
}

/** Displays why the last feedback send failed without obscuring the docked mobile input or floating pill. */
export function FeedbackError({ error, phone }: { readonly error: RenderedSurface | null; readonly phone: boolean }) {
  if (error === null) return null;
  return (
    <div className={cn('pointer-events-auto absolute z-20 rounded-md bg-card shadow-lg', phone ? 'inset-x-3 top-3' : 'bottom-16 left-1/2 w-[min(28rem,calc(100%-1.5rem))] -translate-x-1/2')}>
      <OwnerSurface variant="inline" prefix="Feedback not sent" surface={error} />
    </div>
  );
}
