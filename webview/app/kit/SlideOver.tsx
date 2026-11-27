import { useEffect, useState, type ReactNode } from 'react';
import { IconButton } from './Button';

/**
 * A page that slides over the right of what is under it (the owner, 2026-11-27): a slice or a milestone opened from
 * the Roadmap or the Board, which stay where they were behind it. Its bar holds the page's name and buttons, as the
 * middle pane's bar does (the page puts them there itself, through `slots`); ✕ or Escape closes it.
 */
export function SlideOver({ label, onClose, children }: { label: string; onClose(): void; children(slots: { title: HTMLElement | null; actions: HTMLElement | null }): ReactNode }) {
  const [title, setTitle] = useState<HTMLElement | null>(null);
  const [actions, setActions] = useState<HTMLElement | null>(null);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setShown(true));
    const escape = (event: KeyboardEvent) => {
      // (a dialog over it takes Escape first)
      if (event.key === 'Escape' && !document.querySelector('.k-dialog')) {
        onClose();
      }
    };
    window.addEventListener('keydown', escape);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', escape);
    };
  }, [onClose]);
  return (
    <aside className={`k-slide${shown ? ' k-slide-open' : ''}`} aria-label={label}>
      <header className="k-pagebar k-slide-bar">
        <div className="k-pagebar-title" ref={setTitle} />
        <div className="k-pagebar-do" ref={setActions} />
        <IconButton icon="close" label="Close" onClick={onClose} />
      </header>
      <div className="k-slide-body">{children({ title, actions })}</div>
    </aside>
  );
}
