import { useEffect, useRef, type ReactNode } from 'react';
import { SlideOver } from './SlideOver';

export interface ListDetailProps {
  /** Names the list for assistive tech: "Milestones". */
  label: string;
  /** Above the rows, scrolling with them: filter chips. */
  listHead?: ReactNode;
  /** The rows: ListDetailRow elements and any headings between them. */
  list: ReactNode;
  /** The content for the chosen row, or for the page's default row when none is chosen. */
  children: ReactNode;
  /** True when the address names a row. False: a wide screen still shows `children`; a narrow one shows the list alone. */
  chosen: boolean;
  /** Narrow screens only: "‹ All milestones". The page clears its choice from the address. */
  backLabel: string;
  onBack(): void;
  /** Detail in the existing slide drawer; null or absent: none. `children` has SlideOver's own signature. */
  drawer?: { key: string; label: string; onClose(): void; children: Parameters<typeof SlideOver>[0]['children'] } | null;
}

/**
 * A scrolling list on the left, content on the right and the slide drawer for detail. The layout is CSS only
 * (listDetail.css): two panes from 900px wide, one column under it, the list or the content by `chosen`.
 */
export function ListDetail({ label, listHead, list, children, chosen, backLabel, onBack, drawer }: ListDetailProps) {
  return (
    <div className="k-ld" data-chosen={chosen ? 'true' : 'false'}>
      <nav className="k-ld-list" aria-label={label}>
        {listHead}
        {list}
      </nav>
      <div className="k-ld-main">
        <button type="button" className="k-ld-back" onClick={onBack}>
          {`‹ ${backLabel}`}
        </button>
        {children}
      </div>
      {drawer ? (
        <SlideOver key={drawer.key} label={drawer.label} onClose={drawer.onClose}>
          {drawer.children}
        </SlideOver>
      ) : null}
    </div>
  );
}

/** One row of the list: a button, marked and kept in view while it is the chosen one. */
export function ListDetailRow({ current, label, onPick, children }: { current?: boolean; label: string; onPick(): void; children: ReactNode }) {
  const box = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (current) {
      box.current?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [current]);
  return (
    <button ref={box} type="button" className="k-ld-row" aria-label={label} aria-current={current ? 'true' : undefined} onClick={onPick}>
      {children}
    </button>
  );
}
