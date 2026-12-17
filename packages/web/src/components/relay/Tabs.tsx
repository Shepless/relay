import type { ReactNode } from 'react';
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
  /** bar: stretches to the 52px top bar. row: a 44px row with a bottom border. equal: mobile, tabs share the width. */
  readonly variant?: 'bar' | 'row' | 'equal';
}

const LIST = {
  bar: 'h-full gap-4 self-stretch',
  row: 'h-11 shrink-0 gap-4 overflow-x-auto border-b border-hairline px-4',
  equal: 'h-11 shrink-0 overflow-x-auto border-b border-hairline px-4',
} as const;

/** Moves between sibling sections of one screen. On Radix Tabs: arrow keys move, Home and End jump. */
export function Tabs({ items, value, onValueChange, variant = 'bar' }: TabsProps) {
  return (
    <UiTabs value={value} onValueChange={onValueChange}>
      <TabsList className={LIST[variant]}>
        {items.map((item) => (
          <TabsTrigger key={item.value} value={item.value} className={variant === 'equal' ? 'flex-1 px-2 text-sm' : 'text-[13px]'}>
            {item.label}
            {item.count != null ? <span className="text-xs tabular-nums text-muted-foreground">{item.count}</span> : null}
          </TabsTrigger>
        ))}
      </TabsList>
    </UiTabs>
  );
}
