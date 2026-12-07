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
  readonly ref?: Ref<VirtualListHandle>;
}

/** How near the bottom, in pixels, still counts as reading the end. */
const AT_END = 48;

/**
 * A scrolling list that renders only the rows in view (plus a few either side) and measures each as it is drawn:
 * 10,000 chat turns, diff lines or log lines cost what one screenful does.
 */
export function VirtualList<T>({ items, estimateSize, getKey, renderItem, className, label, followEnd = false, onAtEndChange, ref }: VirtualListProps<T>) {
  const scroller = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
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
  });
  const setAtEnd = (next: boolean) => {
    if (atEnd.current === next) return;
    atEnd.current = next;
    onAtEndChange?.(next);
  };
  // Rows are measured after they are drawn (a streaming turn keeps growing), so the end is followed again whenever the
  // total height changes, not only when rows are added. The scroll is set before the browser paints, so it never shows.
  const totalSize = virtualizer.getTotalSize();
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
  useImperativeHandle(ref, () => ({
    scrollToEnd: () => {
      const element = scroller.current;
      if (items.length === 0 || element === null) return;
      gliding.current = element.scrollHeight - element.scrollTop - element.clientHeight > AT_END;
      setAtEnd(true);
      virtualizer.scrollToIndex(items.length - 1, { align: 'end', behavior: 'smooth' });
    },
    scrollToIndex: (index, align) => {
      if (index < 0 || index >= items.length) return;
      gliding.current = false;
      setAtEnd(false);
      virtualizer.scrollToIndex(index, { align });
    },
  }));
  // Only the reader scrolling up stops the following: a programmatic scroll that lands short of a row still being
  // measured moves down, and must not count as leaving the end.
  const onScroll = () => {
    const element = scroller.current;
    if (element === null) return;
    const top = element.scrollTop;
    if (element.scrollHeight - top - element.clientHeight <= AT_END) {
      gliding.current = false;
      setAtEnd(true);
    } else if (top < lastTop.current) {
      gliding.current = false;
      setAtEnd(false);
    }
    lastTop.current = top;
  };
  return (
    <div ref={scroller} role="list" aria-label={label} onScroll={followEnd ? onScroll : undefined} className={cn('relative overflow-x-hidden overflow-y-auto contain-strict', className)}>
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
