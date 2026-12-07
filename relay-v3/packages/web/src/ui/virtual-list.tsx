import { useVirtualizer } from '@tanstack/react-virtual';
import { useRef, type ReactNode } from 'react';
import { cn } from './cn';

interface VirtualListProps<T> {
  readonly items: readonly T[];
  /** A row's height before it is measured, in pixels. */
  readonly estimateSize: number;
  readonly getKey: (item: T) => string | number;
  readonly renderItem: (item: T) => ReactNode;
  readonly className?: string;
  readonly label: string;
}

/**
 * A scrolling list that renders only the rows in view (plus a few either side) and measures each as it is drawn:
 * 10,000 chat turns, diff lines or log lines cost what one screenful does.
 */
export function VirtualList<T>({ items, estimateSize, getKey, renderItem, className, label }: VirtualListProps<T>) {
  const scroller = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => estimateSize,
    getItemKey: (index) => getKey(items[index] as T),
    overscan: 8,
  });
  return (
    <div ref={scroller} role="list" aria-label={label} className={cn('relative overflow-y-auto contain-strict', className)}>
      <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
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
