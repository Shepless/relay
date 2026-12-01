import { createContext, useContext, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/**
 * Set around a screen that is shown inside Relay's own window (an agent's editor, a knowledge topic's)
 * and not in a tab of its own: where its buttons go (the row at the top of the middle pane, beside Back),
 * and how it opens another thing in place.
 */
export const InsideRelay = createContext<{ actions: HTMLElement | null; /** Where a page's name goes: the bar at the top of the middle pane. */ title?: HTMLElement | null; openAgent?(name?: string): void; /** Opens a file in the middle pane, with Back to where it was opened from. */ openFile?(path: string, from?: { cwd?: string; line?: number; sessionId?: string }): void; /** Opens another chat inside Relay instead of a separate tab. */ openChat?(sessionId: string): void } | undefined>(undefined);

/**
 * The name of what is open. Inside Relay it is in the bar at the top of the middle pane, which stays put while the
 * page scrolls, on one line; in a tab of its own, or with no bar, it is the page's own heading.
 */
export function PageTitle({ children, after }: { children: string; /** What stands beside the name in the bar: how it stands, in a word (a chat's). */ after?: ReactNode }) {
  const inside = useContext(InsideRelay);
  if (!inside || inside.title === undefined) {
    return (
      <>
        <h1 className="k-page-title">{children}</h1>
        {after}
      </>
    );
  }
  return inside.title
    ? createPortal(
        <>
          <h1 title={children}>{children}</h1>
          {after}
        </>,
        inside.title,
      )
    : null;
}

/** A screen's own buttons (Save, Delete…): at its foot in a tab of its own; inside Relay, in the row at the top of the middle pane. */
export function ActionBar({ children }: { children: ReactNode }) {
  const inside = useContext(InsideRelay);
  if (!inside) {
    return <footer className="editor-actions">{children}</footer>;
  }
  return inside.actions ? createPortal(<div className="editor-actions editor-actions-top">{children}</div>, inside.actions) : null;
}
