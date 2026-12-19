import type { ReactNode } from 'react';
import { segmentSize } from '../../ui/segmented';
import { Tabs as UiTabs, TabsList, TabsTrigger } from '../../ui/tabs';

interface TabItem {
  readonly value: string;
  readonly label: ReactNode;
  readonly count?: ReactNode;
}

interface TabsProps {
  /** Up to five tabs; a row too narrow for them scrolls sideways rather than wrapping or clipping. */
  readonly items: readonly TabItem[];
  /** The one source of truth: the tab shown is always this, so a change the server refuses never leaves a stale one lit. */
  readonly value: string;
  readonly onValueChange?: (value: string) => void;
  /** Compact header, full-width slim drawer, the touch bar sized to its content (page headers), or the touch bar at full width (sheets). */
  readonly variant?: 'bar' | 'row' | 'touch' | 'sheet';
}

const variants = {
  bar: segmentSize('sm'),
  row: segmentSize('slim', true),
  touch: segmentSize('touch'),
  sheet: segmentSize('touch', true),
};

/** Moves between sibling sections of one screen. On Radix Tabs: arrow keys move, Home and End jump. */
export function Tabs({ items, value, onValueChange, variant = 'bar' }: TabsProps) {
  return (
    <UiTabs value={value} onValueChange={onValueChange}>
      <TabsList className={variants[variant].track}>
        {items.map((item) => (
          <TabsTrigger key={item.value} value={item.value} className={variants[variant].item}>
            {item.label}
            {item.count != null ? <span className="text-xs tabular-nums text-muted-foreground">{item.count}</span> : null}
          </TabsTrigger>
        ))}
      </TabsList>
    </UiTabs>
  );
}
