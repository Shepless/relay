import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Button } from './Button';

/**
 * Relay's own dialogs, for the app (docs/plans/relay-app.md, A.5): to agree to one thing, to type a line, to pick
 * one of a list, and a short notice that goes by itself. One look: a card over a dimmed window, its question on
 * top, its buttons at the bottom right with the main one last. Escape always cancels.
 */
const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function Dialog({ title, children, actions, onCancel, wide }: { title: string; children?: ReactNode; actions?: ReactNode; onCancel(): void; wide?: boolean }) {
  const card = useRef<HTMLDivElement>(null);
  const cancel = useRef(onCancel);
  cancel.current = onCancel;
  // The first field, or else the main button, has the focus (Cancel, when the main button throws something away); Escape cancels from anywhere, Tab traps focus inside
  useEffect(() => {
    const first = card.current?.querySelector<HTMLElement>('input, [data-focus], .k-btn-primary');
    first?.focus();
  }, []);
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancel.current();
        return;
      }
      if (event.key === 'Tab' && card.current) {
        const items = Array.from(card.current.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.offsetParent !== null || el === document.activeElement);
        if (!items.length) {
          event.preventDefault();
          return;
        }
        const first = items[0];
        const last = items[items.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (!active || !card.current.contains(active)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        } else if (event.shiftKey && active === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && active === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  return (
    <div className="k-dialog-back" onMouseDown={(event) => (event.target === event.currentTarget ? onCancel() : undefined)}>
      <div ref={card} className={`k-dialog${wide ? ' k-dialog-wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <h2 className="k-dialog-title">{title}</h2>
        {children}
        {actions ? <div className="k-dialog-actions">{actions}</div> : null}
      </div>
    </div>
  );
}

/** Agree to one thing. Its button says what happens ("Delete", "Allow"): red when it throws something away. */
export function ConfirmDialog({ message, detail, action, danger, wide, children, onAnswer }: { message: string; detail?: string; action: string; danger?: boolean; /** Wider, for a choice inside it. */ wide?: boolean; /** One more thing to answer in the same dialog (a choice), under its text: never a second dialog. */ children?: ReactNode; onAnswer(yes: boolean): void }) {
  return (
    <Dialog
      title={message}
      wide={wide}
      onCancel={() => onAnswer(false)}
      actions={
        <>
          <Button data-focus={danger ? '' : undefined} onClick={() => onAnswer(false)}>
            Cancel
          </Button>
          <Button variant={danger ? 'danger' : 'primary'} onClick={() => onAnswer(true)}>
            {action}
          </Button>
        </>
      }
    >
      {detail ? <p className="k-dialog-text">{detail}</p> : null}
      {children}
    </Dialog>
  );
}

/** Type one line. Enter gives it; an empty line can't be given. */
export function AskDialog({ title, prompt, placeHolder, value, onAnswer }: { title: string; prompt: string; placeHolder?: string; value?: string; onAnswer(text: string | null): void }) {
  const [text, setText] = useState(value ?? '');
  const give = () => (text.trim() ? onAnswer(text.trim()) : undefined);
  return (
    <Dialog
      title={title}
      onCancel={() => onAnswer(null)}
      actions={
        <>
          <Button onClick={() => onAnswer(null)}>Cancel</Button>
          <Button variant="primary" disabled={!text.trim()} onClick={give}>
            OK
          </Button>
        </>
      }
    >
      {prompt ? <p className="k-dialog-text">{prompt}</p> : null}
      <input
        className="k-input"
        type="text"
        value={text}
        placeholder={placeHolder}
        aria-label={title}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => (event.key === 'Enter' ? (event.preventDefault(), give()) : undefined)}
      />
    </Dialog>
  );
}

/** Pick one of a list: typing narrows it, the arrows move, Enter picks. The answer is the item's place in the full list. */
export function PickDialog({ title, placeHolder, items, onAnswer }: { title: string; placeHolder?: string; items: { label: string; description?: string; detail?: string }[]; onAnswer(index: number | null): void }) {
  const [filter, setFilter] = useState('');
  const [at, setAt] = useState(0);
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = items.map((item, index) => ({ item, index })).filter(({ item }) => words.every((word) => `${item.label} ${item.description ?? ''} ${item.detail ?? ''}`.toLowerCase().includes(word)));
  const current = Math.min(at, Math.max(shown.length - 1, 0));
  const keys = (event: KeyboardEvent) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setAt(Math.max(0, Math.min(shown.length - 1, current + (event.key === 'ArrowDown' ? 1 : -1))));
    } else if (event.key === 'Enter' && shown[current]) {
      event.preventDefault();
      onAnswer(shown[current].index);
    }
  };
  return (
    <Dialog title={title} onCancel={() => onAnswer(null)} wide>
      <input
        className="k-input"
        type="text"
        value={filter}
        placeholder={placeHolder ?? 'Type to narrow the list'}
        aria-label={title}
        onChange={(event) => (setFilter(event.target.value), setAt(0))}
        onKeyDown={keys}
      />
      <div className="k-dialog-list" role="listbox" aria-label={title}>
        {shown.length ? (
          shown.map(({ item, index }, place) => (
            <button type="button" key={index} role="option" aria-selected={place === current} className={`k-dialog-item${place === current ? ' k-dialog-item-current' : ''}`} onMouseEnter={() => setAt(place)} onClick={() => onAnswer(index)}>
              <span className="k-dialog-item-top">
                <span className="k-dialog-item-label">{item.label}</span>
                {item.description ? <span className="k-dialog-item-desc">{item.description}</span> : null}
              </span>
              {item.detail ? <span className="k-dialog-item-detail">{item.detail}</span> : null}
            </button>
          ))
        ) : (
          <p className="k-dialog-text">Nothing matches.</p>
        )}
      </div>
    </Dialog>
  );
}

/** Short notices, at the bottom right; each goes after a few seconds, or when clicked. */
export function Notices({ notices, onGone }: { notices: { id: number; message: string }[]; onGone(id: number): void }) {
  return (
    <div className="k-notices" role="status" aria-live="polite">
      {notices.map((notice) => (
        <Notice key={notice.id} message={notice.message} onGone={() => onGone(notice.id)} />
      ))}
    </div>
  );
}

/** How long a notice stays. */
export const NOTICE_MS = 6000;

function Notice({ message, onGone }: { message: string; onGone(): void }) {
  const gone = useRef(onGone);
  gone.current = onGone;
  useEffect(() => {
    const timer = setTimeout(() => gone.current(), NOTICE_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <button type="button" className="k-notice" title="Close" onClick={onGone}>
      {message}
    </button>
  );
}
