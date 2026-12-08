import { useVirtualizer } from '@tanstack/react-virtual';
import { useImperativeHandle, useLayoutEffect, useRef, type ReactNode, type Ref } from 'react';
import { cn } from './cn';

/** What a following list lets its owner do: return to the last row and follow the end again, or show one row and stay there. */
export interface VirtualListHandle {
  readonly scrollToEnd: () => void;
  /** Brings row `index` into view, aligned as asked, and stops following the end so the list stays on it. */
  readonly scrollToIndex: (index: number, align: 'start' | 'center' | 'end') => void;
}

interface VirtualListProps<T> {
  readonly items: readonly T[];
  /** A row's height before it is measured, in pixels. */
  readonly estimateSize: number;
  readonly getKey: (item: T) => string | number;
  readonly renderItem: (item: T) => ReactNode;
  readonly className?: string;
  readonly label: string;
  /** Opens at the last row and keeps it in view as rows are added, while the reader is at the end (a chat feed); scrolling up stops it. */
  readonly followEnd?: boolean;
  /** Told only when the reader leaves the end or returns to it, never on each scroll. */
  readonly onAtEndChange?: (atEnd: boolean) => void;
  /** Told only when the reader reaches the very top or leaves it: where rows still to load would show. */
  readonly onAtStartChange?: (atStart: boolean) => void;
  /** Called whenever the reader is within two viewports of the first row, on each scroll and after rows change: time to load older rows. */
  readonly onNearStart?: (() => void) | undefined;
  /** Called whenever the reader is within two viewports of the last row: time to load newer rows. */
  readonly onNearEnd?: (() => void) | undefined;
  readonly ref?: Ref<VirtualListHandle>;
}

/** How near the bottom, in pixels, still counts as reading the end (and near the top, the start). */
const AT_END = 48;
/** How many viewports from the first or last row count as near it, so the next rows load before the reader gets there. */
const AHEAD = 2;

/**
 * A scrolling list that renders only the rows in view (plus a few either side) and measures each as it is drawn:
 * 10,000 chat turns, diff lines or log lines cost what one screenful does.
 */
export function VirtualList<T>(props: VirtualListProps<T>) {
  const { items, estimateSize, getKey, renderItem, className, label, followEnd = false, onAtEndChange, onAtStartChange, onNearStart, onNearEnd, ref } = props;
  const scroller = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const atStart = useRef(false);
  const lastTop = useRef(0);
  /** A smooth scroll to the end is under way: the end is followed by gliding on, never by a snap that would cut it short. */
  const gliding = useRef(false);
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => estimateSize,
    getItemKey: (index) => getKey(items[index] as T),
    overscan: 8,
    // a following list's first draw is already its last rows, so it never shows the top and walks down
    initialOffset: followEnd ? () => items.length * estimateSize : 0,
    // Rows added or dropped above the one in view (older rows read in, far ones let go) would move it: the virtualizer
    // keeps that row where it is, moving its own offset as it renders and the scroll before the browser paints, so the
    // reader sees no jump and the rows in view are drawn from the first frame.
    anchorTo: 'end',
  });
  const setAtEnd = (next: boolean) => {
    if (atEnd.current === next) return;
    atEnd.current = next;
    onAtEndChange?.(next);
  };
  /** Tells the owner which edges the reader is near, as the list now stands. */
  const settle = (element: HTMLDivElement) => {
    const top = element.scrollTop;
    const ahead = element.clientHeight * AHEAD;
    if (top <= ahead) onNearStart?.();
    if (element.scrollHeight - top - element.clientHeight <= ahead) onNearEnd?.();
    const reached = top <= AT_END;
    if (reached !== atStart.current) {
      atStart.current = reached;
      onAtStartChange?.(reached);
    }
  };
  // Rows are measured after they are drawn (a streaming turn keeps growing), so the end is followed again whenever the
  // total height changes, not only when rows are added. The scroll is set before the browser paints, so it never shows.
  const totalSize = virtualizer.getTotalSize();
  // Following switched back on (the owner returned to the newest rows) opens at the end at once, as a first draw does.
  useLayoutEffect(() => {
    if (!followEnd) return;
    gliding.current = false;
    setAtEnd(true);
    // only the switch matters; `setAtEnd` is read as this render has it
  }, [followEnd]);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!followEnd || !atEnd.current || element === null || items.length === 0) return;
    if (gliding.current) {
      virtualizer.scrollToIndex(items.length - 1, { align: 'end', behavior: 'smooth' });
      return;
    }
    element.scrollTop = element.scrollHeight;
    lastTop.current = element.scrollTop;
  }, [followEnd, items, totalSize, virtualizer]);
  // After the rows change and the list is where it will be painted (kept on its row, or at the end), the edges are told.
  useLayoutEffect(() => {
    if (scroller.current !== null) settle(scroller.current);
    // rows changing is what moves the edges; `settle` is read as this render has it
  }, [items, virtualizer]);
  useImperativeHandle(ref, () => ({
    scrollToEnd: () => {
      const element = scroller.current;
      if (items.length === 0 || element === null) return;
      gliding.current = element.scrollHeight - element.scrollTop - element.clientHeight > AT_END;
      setAtEnd(true);
      virtualizer.scrollToIndex(items.length - 1, { align: 'end', behavior: 'smooth' });
    },
    scrollToIndex: (index, align) => {
      const element = scroller.current;
      if (index < 0 || index >= items.length || element === null) return;
      gliding.current = false;
      setAtEnd(false);
      virtualizer.scrollToIndex(index, { align });
      // the edges are told where the list now is, so the rows either side of it are read at once
      settle(element);
    },
  }));
  // Only the reader scrolling up stops the following: a programmatic scroll that lands short of a row still being
  // measured moves down, and must not count as leaving the end.
  const onScroll = () => {
    const element = scroller.current;
    if (element === null) return;
    const top = element.scrollTop;
    if (followEnd && element.scrollHeight - top - element.clientHeight <= AT_END) {
      gliding.current = false;
      setAtEnd(true);
    } else if (followEnd && top < lastTop.current) {
      gliding.current = false;
      setAtEnd(false);
    }
    lastTop.current = top;
    settle(element);
  };
  return (
    <div ref={scroller} role="list" aria-label={label} onScroll={onScroll} className={cn('relative overflow-x-hidden overflow-y-auto contain-strict', className)}>
      <div className="relative w-full min-w-0" style={{ height: totalSize }}>
        {virtualizer.getVirtualItems().map((row) => (
          <div
            key={row.key}
            role="listitem"
            data-index={row.index}
            ref={virtualizer.measureElement}
            className="absolute top-0 left-0 w-full min-w-0"
            style={{ transform: `translateY(${row.start}px)` }}
          >
            {renderItem(items[row.index] as T)}
          </div>
        ))}
      </div>
    </div>
  );
}
