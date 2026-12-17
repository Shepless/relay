import type { ReactNode } from 'react';
import { cn } from '../../ui/cn';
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
  /** md 32 (default), sm 28 (inside a Toolbar), slim 28 with a 24px pill, touch 44 and full width. */
  readonly size?: 'slim' | 'sm' | 'md' | 'touch';
  readonly block?: boolean;
  readonly 'aria-label'?: string;
}

const GROUP = {
  slim: 'h-7 items-center border-0 p-[2px] inset-ring inset-ring-edge pointer-coarse:h-11 pointer-coarse:min-h-11 pointer-coarse:py-0',
  sm: 'h-7', md: 'h-8', touch: 'flex h-11 w-full',
} as const;
const ITEM = { slim: 'h-6 text-xs pointer-coarse:h-11', sm: 'text-xs', md: 'text-[13px]', touch: 'flex-1 text-sm' } as const;

/** Switches between a few views of the same content. On Radix ToggleGroup, so arrow keys move between segments. */
export function SegmentedControl({ items, value, onValueChange, size = 'md', block, 'aria-label': ariaLabel }: SegmentedControlProps) {
  return (
    // Radix reports '' when the lit segment is pressed again; one segment is always chosen, so that is not a change
    <ToggleGroup type="single" value={value} aria-label={ariaLabel} onValueChange={(next) => next !== '' && onValueChange?.(next)} className={cn(GROUP[size], block && 'flex w-full')}>
      {items.map((item) => (
        <ToggleGroupItem key={item.value} value={item.value} disabled={item.disabled} className={cn(ITEM[size], block && 'flex-1')}>
          {item.label}
          {item.count != null ? <span className="text-xs tabular-nums text-muted-foreground">{item.count}</span> : null}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}
