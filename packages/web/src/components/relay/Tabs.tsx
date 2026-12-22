import { useState, type ReactNode } from 'react';
import { cn } from '../../ui/cn';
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
  /** Compact header, full-width slim drawer, or the full-width touch bar (phone sub-headers). */
  readonly variant?: 'bar' | 'row' | 'touch';
}

const variants = {
  bar: segmentSize('sm'),
  row: segmentSize('slim', true),
  touch: segmentSize('touch', true),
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

/** The row a phone screen's tabs sit in, under its `PageHeader`. */
export function MobileTabBar({ children }: { readonly children: ReactNode }) {
  return <div data-slot="mobile-tab-bar" className="shrink-0 border-b border-hairline bg-background px-4 py-2.5">{children}</div>;
}

type TabDir = 'right' | 'left' | undefined;

interface TabViewportState {
  readonly value: string;
  readonly index: number;
  readonly dir: TabDir;
}

function directionBetween(prevIndex: number, nextIndex: number): TabDir {
  if (prevIndex === -1 || nextIndex === -1 || nextIndex === prevIndex) return undefined;
  return nextIndex > prevIndex ? 'right' : 'left';
}

interface TabViewportProps {
  readonly order: readonly string[];
  readonly value: string;
  readonly className?: string;
  readonly children: ReactNode;
}

/** Animates tab content directionally whenever `value` moves forward or backward in `order`. */
export function TabViewport({ order, value, className, children }: TabViewportProps) {
  const index = order.indexOf(value);
  const [state, setState] = useState<TabViewportState>({ value, index, dir: undefined });
  let dir = state.dir;
  if (state.value !== value) {
    dir = directionBetween(state.index, index);
    setState({ value, index, dir });
  }
  return (
    <div key={value} data-slot="tab-viewport" data-dir={dir} className={cn(dir && 'motion-tab', className)}>
      {children}
    </div>
  );
}
