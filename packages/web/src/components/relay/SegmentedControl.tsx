import type { ReactNode } from 'react';
import { segmentSize } from '../../ui/segmented';
import { ToggleGroup, ToggleGroupItem } from '../../ui/toggle-group';

interface SegmentedControlItem {
  readonly value: string;
  readonly label: ReactNode;
  readonly count?: number | string;
  readonly disabled?: boolean;
}

interface SegmentedControlProps {
  /** Two to five options. More than five becomes a Select. */
  readonly items: readonly SegmentedControlItem[];
  /** The one source of truth: the segment lit is always this. */
  readonly value: string;
  readonly onValueChange?: (value: string) => void;
  /** md 32 (default), sm 28 (inside a Toolbar), slim 28 with a 24px pill, touch a 32px bar of 28px items, sized to its content; `block` fills the width (sheets). */
  readonly size?: 'slim' | 'sm' | 'md' | 'touch';
  readonly pressedButtons?: boolean;
  readonly block?: boolean;
  /** `line` is the underline strip for a sub-view under a tab bar; it ignores `size` and `block`. */
  readonly variant?: 'pill' | 'line';
  readonly 'aria-label'?: string;
}

/** Switches between a few views of the same content. On Radix ToggleGroup, so arrow keys move between segments. */
export function SegmentedControl({ items, value, onValueChange, size = 'md', block, variant = 'pill', pressedButtons, 'aria-label': ariaLabel }: SegmentedControlProps) {
  const classes = variant === 'line' ? { track: undefined, item: undefined } : segmentSize(size, block);
  return (
    // Radix reports '' when the lit segment is pressed again; one segment is always chosen, so that is not a change
    <ToggleGroup type="single" variant={variant} {...(pressedButtons && { role: 'group' })} value={value} aria-label={ariaLabel} onValueChange={(next) => next !== '' && onValueChange?.(next)} className={classes.track}>
      {items.map((item) => (
        <ToggleGroupItem key={item.value} variant={variant} value={item.value} disabled={item.disabled} className={classes.item}
          {...(pressedButtons && { role: 'button', 'aria-checked': undefined, 'aria-pressed': item.value === value })}>
          {item.label}
          {item.count != null ? <span className="text-xs tabular-nums text-muted-foreground">{item.count}</span> : null}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}
