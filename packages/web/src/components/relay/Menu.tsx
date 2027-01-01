import type { ReactElement, ReactNode } from 'react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '../../ui/dropdown-menu';
import { IconButton } from './Button';
import { Kbd } from './Badge';
import { Icon, type IconName } from './Icon';

interface MenuItemDef {
  readonly id: string;
  readonly label: ReactNode;
  readonly icon?: IconName;
  readonly shortcut?: string;
  /** A node at the far right: a check for the current choice, a badge. */
  readonly trailing?: ReactNode;
  /** Listed last, under a separator, in red. Always opens a confirm dialog. */
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  readonly onSelect?: () => void;
}

interface MenuProps {
  /** The control that opens the menu. It must accept a ref and spread its props (Button, IconButton, ContextSwitcher). */
  readonly trigger: ReactElement;
  readonly items: readonly (MenuItemDef | 'separator' | { readonly heading: string })[];
  readonly align?: 'start' | 'end';
  readonly defaultOpen?: boolean | undefined;
}

function MenuEntry({ item }: { readonly item: MenuItemDef }) {
  return (
    <DropdownMenuItem disabled={item.disabled} variant={item.destructive ? 'destructive' : 'default'} onSelect={item.onSelect}>
      {item.icon ? <Icon name={item.icon} size={16} className={item.destructive ? undefined : 'text-muted-foreground'} /> : null}
      <span className="min-w-0 flex-1 wrap-anywhere">{item.label}</span>
      {item.trailing}
      {item.shortcut && <Kbd>{item.shortcut}</Kbd>}
    </DropdownMenuItem>
  );
}

/** A dropdown of actions or choices. On Radix DropdownMenu: arrow keys, type-ahead, Esc, focus returns to the trigger. */
export function Menu({ trigger, items, align = 'end', defaultOpen }: MenuProps) {
  return (
    <DropdownMenu defaultOpen={defaultOpen}>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="min-w-44">
        {items.map((item, index) => {
          if (item === 'separator') return <DropdownMenuSeparator key={`separator-${index}`} />;
          if ('heading' in item) return <DropdownMenuLabel key={`heading-${item.heading}`}>{item.heading}</DropdownMenuLabel>;
          return <MenuEntry key={item.id} item={item} />;
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

interface ActionMenuProps {
  /** Names the object for assistive tech: "Slice actions". */
  readonly label: string;
  readonly items: MenuProps['items'];
  /** ghost inside rows and cards; outline in a ButtonGroup; toolbar (round) in a toolbar. */
  readonly variant?: 'outline' | 'ghost' | 'toolbar';
  readonly size?: 'sm' | 'md';
  readonly defaultOpen?: boolean;
  readonly className?: string;
}

/** The ⋯ overflow: always the last control in a ButtonGroup. */
export function ActionMenu({ label, items, variant = 'outline', size = 'md', defaultOpen, className }: ActionMenuProps) {
  return <Menu items={items} defaultOpen={defaultOpen} trigger={<IconButton icon="ellipsis" label={label} variant={variant} size={size} className={className} />} />;
}
