import { useEffect, useRef, useState, type ReactNode } from 'react';
import { IconButton } from './Button';

/**
 * A page that slides over the right of what is under it (the owner, 2026-11-27): a slice or a milestone opened from
 * the Roadmap or the Board, which stay where they were behind it. Its bar holds the page's name and buttons, as the
 * middle pane's bar does (the page puts them there itself, through `slots`); ✕, Escape, or a click outside it closes
 * it (a drag on the canvas is not a click; a dialog or a menu over it is part of it).
 */
export function SlideOver({ label, onClose, foot, auto, sheet, footActions, children }: { label: string; onClose(): void; /** Its foot, under what scrolls: a line on what its button does, then its buttons (removing a project). */ foot?: ReactNode; /** Sizes to content up to 86% height on mobile instead of fixed 92%. */ auto?: boolean; /** Renders as a bottom sheet layer above drawers (Esc closes sheet before file viewer and drawer). */ sheet?: boolean; /** Renders an empty footer slot for portaling mobile sheet actions into `.k-slide-foot`. */ footActions?: boolean; children(slots: { title: HTMLElement | null; actions: HTMLElement | null; foot: HTMLElement | null }): ReactNode }) {
  const [title, setTitle] = useState<HTMLElement | null>(null);
  const [actions, setActions] = useState<HTMLElement | null>(null);
  const [footSlot, setFootSlot] = useState<HTMLElement | null>(null);
  const [shown, setShown] = useState(false);
  const box = useRef<HTMLElement>(null);
  // (what closes it is read when it is needed: the listeners are put on once, not again each time the page under it draws)
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    let down: { x: number; y: number } | null = null;
    const outside = (target: EventTarget | null) =>
      target instanceof Element &&
      !box.current?.contains(target) &&
      !target.closest('.k-dialog, .k-menu, .k-pswitch-menu, .rl-toast, .cmd-wrap, .cmd-palette, .k-fmodal, .rl-addm-back, .k-lightbox, [role="menu"]') &&
      (sheet
        ? target.classList.contains('k-scrim-sheet') || !target.closest('[role="dialog"]')
        : !document.querySelector('.k-sheet, .k-scrim-sheet, .k-dialog, .cmd-wrap, .k-fmodal, .rl-addm-back, .k-lightbox') &&
          (target.classList.contains('k-scrim') || !target.closest('[role="dialog"]')));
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
      if (event.key !== 'Escape') {
        return;
      }
      // Layer order: ⌘K -> sheet -> file viewer / modal -> drawer
      if (document.querySelector('.k-dialog, .cmd-wrap, .k-select-list:not([hidden])')) {
        return;
      }
      if (sheet) {
        event.stopPropagation();
        close.current();
        return;
      }
      if (!document.querySelector('.k-sheet, .k-fmodal, .k-lightbox, .rl-addm-back, .k-mpop')) {
        close.current();
      }
    };
    window.addEventListener('keydown', escape, Boolean(sheet));
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', escape, Boolean(sheet));
    };
  }, [sheet]);
  return (
    <>
      <div className={`k-scrim${sheet ? ' k-scrim-sheet' : ''}`} aria-hidden="true" />
      <aside ref={box} className={`k-slide${shown ? ' k-slide-open' : ''}${auto ? ' k-slide-auto' : ''}${sheet ? ' k-sheet' : ''}`} role="dialog" aria-label={label}>
        <div className="k-slide-grab" aria-hidden="true" />
        <header className="k-pagebar k-slide-bar">
          <div className="k-pagebar-title" ref={setTitle} />
          <div className="k-pagebar-do" ref={setActions} />
          <IconButton icon="close" label="Close" onClick={onClose} />
        </header>
        <div className="k-slide-body">{children({ title, actions, foot: footSlot })}</div>
        {foot ? <footer className="k-slide-foot">{foot}</footer> : footActions ? <footer className="k-slide-foot" ref={setFootSlot} /> : null}
      </aside>
    </>
  );
}
