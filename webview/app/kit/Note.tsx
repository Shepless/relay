import type { ReactNode } from 'react';
import { Button } from './Button';

/** A sentence as written, with what is in `backticks` shown as code (a command, a file). */
export function coded(text: string): ReactNode {
  const parts = text.split(/`([^`]+)`/);
  return parts.length === 1 ? text : parts.map((part, index) => (index % 2 ? <code key={index} className="k-code">{part}</code> : part));
}

/**
 * A note from Relay in a conversation (the owner, 2026-11-29, docs/design/mockups/first-use-fixes.html, screen A1):
 * quiet, with Relay's accent down its left, a head that says who and when, what Relay says, and its buttons with
 * "Not now". Once it is at rest its buttons give way to one line: what the owner chose and what Relay did, or that
 * it is no longer needed. A note that only says what Relay did by itself (a release, say) asks nothing: it has no
 * buttons and no line.
 */
export function RelayNote({ when, text, state, chose, did, actions, onAct }: { /** When it was left, as the chat says a time. */ when: string; text: string; state: 'open' | 'done' | 'not_now' | 'gone'; /** The button the owner chose, by its words. */ chose?: string; /** What Relay did then, or how things stand now. */ did?: string; actions: { id: string; label: string }[]; /** A button was pressed: one of the note's own, or `not_now`. */ onAct?(action: string): void }) {
  return (
    <div className="k-note" role="note" aria-label="A note from Relay">
      <div className="k-note-head">
        <i aria-hidden="true" />
        <b>Relay</b>
        <span>{when}</span>
      </div>
      <p>{coded(text)}</p>
      {state === 'open' ? (
        <div className="k-note-do">
          {actions.map((action) => (
            <Button key={action.id} size="sm" onClick={() => onAct?.(action.id)}>
              {action.label}
            </Button>
          ))}
          <Button variant="quiet" size="sm" onClick={() => onAct?.('not_now')}>
            Not now
          </Button>
        </div>
      ) : state === 'done' && !chose ? null : (
        <div className={`k-ev ${state === 'done' ? 'k-ev-done' : 'k-ev-quiet'}`}>
          <i aria-hidden="true" />
          <span>
            {state === 'gone' ? (
              'No longer needed.'
            ) : (
              <>
                You chose <b>{state === 'done' ? chose : 'Not now'}</b>.
              </>
            )}
            {did && state !== 'not_now' ? <> {coded(did)}</> : null}
          </span>
        </div>
      )}
    </div>
  );
}
