import type { ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { segmentFits, segmentSize } from '../../ui/segmented';
import { ToggleGroup, ToggleGroupItem } from '../../ui/toggle-group';

interface SegmentedControlItem {
  readonly value: string;
  readonly label: ReactNode;
  readonly count?: number;
  readonly disabled?: boolean;
}

interface SegmentedControlProps {
  /** Two to five options. More than five becomes a Select. */
  readonly items: readonly SegmentedControlItem[];
  /** The one source of truth: the segment lit is always this. */
  readonly value: string;
  readonly onValueChange?: (value: string) => void;
  /** md 32 (default), sm 28 (inside a Toolbar), slim 28 with a 24px pill, touch 36 and full width. */
  readonly size?: 'slim' | 'sm' | 'md' | 'touch';
  readonly pressedButtons?: boolean;
  readonly block?: boolean;
  readonly 'aria-label'?: string;
}

/** Switches between a few views of the same content. On Radix ToggleGroup, so arrow keys move between segments. */
export function SegmentedControl({ items, value, onValueChange, size = 'md', block, pressedButtons, 'aria-label': ariaLabel }: SegmentedControlProps) {
  const classes = segmentSize(size, block);
  return (
    // Two to five options always fit, so the track never scrolls and each segment keeps its 44px touch reach.
    // Radix reports '' when the lit segment is pressed again; one segment is always chosen, so that is not a change
    <ToggleGroup type="single" {...(pressedButtons && { role: 'group' })} value={value} aria-label={ariaLabel} onValueChange={(next) => next !== '' && onValueChange?.(next)} className={cn(classes.track, segmentFits)}>
      {items.map((item) => (
        <ToggleGroupItem key={item.value} value={item.value} disabled={item.disabled} className={classes.item}
          {...(pressedButtons && { role: 'button', 'aria-checked': undefined, 'aria-pressed': item.value === value })}>
          {item.label}
          {item.count != null ? <span className="text-xs tabular-nums text-muted-foreground">{item.count}</span> : null}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}
