import { useVirtualizer } from '@tanstack/react-virtual';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { cn } from './cn';

interface VirtualListProps<T> {
  readonly items: readonly T[];
  /** A row's height before it is measured, in pixels. */
  readonly estimateSize: number;
  readonly getKey: (item: T) => string | number;
  readonly renderItem: (item: T) => ReactNode;
  readonly className?: string;
  readonly label: string;
  /** Keeps the last row in view as rows are added, while the reader is at the end (a chat feed); scrolling up stops it. */
  readonly followEnd?: boolean;
}

/** How near the bottom, in pixels, still counts as reading the end. */
const AT_END = 48;

/**
 * A scrolling list that renders only the rows in view (plus a few either side) and measures each as it is drawn:
 * 10,000 chat turns, diff lines or log lines cost what one screenful does.
 */
export function VirtualList<T>({ items, estimateSize, getKey, renderItem, className, label, followEnd = false }: VirtualListProps<T>) {
  const scroller = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const lastTop = useRef(0);
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => estimateSize,
    getItemKey: (index) => getKey(items[index] as T),
    overscan: 8,
  });
  // Rows are measured after they are drawn (a streaming turn keeps growing), so the end is followed again whenever the
  // total height changes, not only when rows are added.
  const totalSize = virtualizer.getTotalSize();
  useLayoutEffect(() => {
    if (followEnd && atEnd.current && items.length > 0) virtualizer.scrollToIndex(items.length - 1, { align: 'end' });
  }, [followEnd, items, totalSize, virtualizer]);
  // Only the reader scrolling up stops the following: a programmatic scroll that lands short of a row still being
  // measured moves down, and must not count as leaving the end.
  const onScroll = () => {
    const element = scroller.current;
    if (element === null) return;
    const top = element.scrollTop;
    if (element.scrollHeight - top - element.clientHeight <= AT_END) atEnd.current = true;
    else if (top < lastTop.current) atEnd.current = false;
    lastTop.current = top;
  };
  return (
    <div ref={scroller} role="list" aria-label={label} onScroll={followEnd ? onScroll : undefined} className={cn('relative overflow-y-auto contain-strict', className)}>
      <div className="relative w-full" style={{ height: totalSize }}>
        {virtualizer.getVirtualItems().map((row) => (
          <div
            key={row.key}
            role="listitem"
            data-index={row.index}
            ref={virtualizer.measureElement}
            className="absolute top-0 left-0 w-full"
            style={{ transform: `translateY(${row.start}px)` }}
          >
            {renderItem(items[row.index] as T)}
          </div>
        ))}
      </div>
    </div>
  );
}
