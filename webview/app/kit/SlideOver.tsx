import { useEffect, useRef, useState, type ReactNode } from 'react';
import { IconButton } from './Button';

/**
 * A page that slides over the right of what is under it (the owner, 2026-11-27): a slice or a milestone opened from
 * the Roadmap or the Board, which stay where they were behind it. Its bar holds the page's name and buttons, as the
 * middle pane's bar does (the page puts them there itself, through `slots`); ✕, Escape, or a click outside it closes
 * it (a drag on the canvas is not a click; a dialog or a menu over it is part of it).
 */
export function SlideOver({ label, onClose, foot, children }: { label: string; onClose(): void; /** Its foot, under what scrolls: a line on what its button does, then its buttons (removing a project). */ foot?: ReactNode; children(slots: { title: HTMLElement | null; actions: HTMLElement | null }): ReactNode }) {
  const [title, setTitle] = useState<HTMLElement | null>(null);
  const [actions, setActions] = useState<HTMLElement | null>(null);
  const [shown, setShown] = useState(false);
  const box = useRef<HTMLElement>(null);
  // (what closes it is read when it is needed: the listeners are put on once, not again each time the page under it draws)
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    let down: { x: number; y: number } | null = null;
    const outside = (target: EventTarget | null) => target instanceof Element && !box.current?.contains(target) && !target.closest('.k-dialog, .k-menu, .k-pswitch-menu, .rl-toast, .cmd-wrap, .cmd-palette, [role="dialog"], [role="menu"]');
    const press = (event: PointerEvent) => (down = outside(event.target) ? { x: event.clientX, y: event.clientY } : null);
    const lift = (event: PointerEvent) => {
      if (down && Math.hypot(event.clientX - down.x, event.clientY - down.y) < 5 && outside(event.target)) {
        close.current();
      }
      down = null;
    };
    window.addEventListener('pointerdown', press, true);
    window.addEventListener('pointerup', lift, true);
    return () => (window.removeEventListener('pointerdown', press, true), window.removeEventListener('pointerup', lift, true));
  }, []);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setShown(true));
    const escape = (event: KeyboardEvent) => {
      // (a dialog, command bar, file modal or lightbox over it takes Escape first)
      if (event.key === 'Escape' && !document.querySelector('.k-dialog, .cmd-wrap, .k-fmodal, .k-lightbox')) {
        close.current();
      }
    };
    window.addEventListener('keydown', escape);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', escape);
    };
  }, []);
  return (
    <aside ref={box} className={`k-slide${shown ? ' k-slide-open' : ''}`} aria-label={label}>
      <header className="k-pagebar k-slide-bar">
        <div className="k-pagebar-title" ref={setTitle} />
        <div className="k-pagebar-do" ref={setActions} />
        <IconButton icon="close" label="Close" onClick={onClose} />
      </header>
      <div className="k-slide-body">{children({ title, actions })}</div>
      {foot ? <footer className="k-slide-foot">{foot}</footer> : null}
    </aside>
  );
}
