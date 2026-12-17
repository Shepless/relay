import type { ComponentProps, ReactNode } from 'react';
import { Button as UiButton } from '../../ui/button';
import { cn } from '../../ui/cn';
import { Kbd } from './Badge';
import { Icon, type IconName } from './Icon';

interface ButtonProps extends ComponentProps<'button'> {
  /** primary: the one main action in a region. danger: outline with red text; solid red only inside a confirm dialog. */
  readonly variant?: 'primary' | 'outline' | 'toolbar' | 'ghost' | 'danger';
  /** sm 28 (toolbars), md 32 (default), touch 44 (mobile). */
  readonly size?: 'sm' | 'md' | 'touch';
  readonly icon?: IconName;
  readonly shortcut?: string;
  readonly iconRight?: IconName;
  /** Keeps width and label; a spinner replaces the leading icon. */
  readonly loading?: boolean;
  /** Fills the available width. */
  readonly block?: boolean;
}

/** The text button, on `ui/button`. It never submits an enclosing form unless it says `type="submit"`. */
export function Button({ variant = 'outline', size = 'md', type = 'button', icon, iconRight, shortcut, loading, block, className, children, disabled, ...rest }: ButtonProps) {
  const iconSize = size === 'touch' ? 18 : 14;
  return (
    <UiButton type={type} variant={variant} size={size} className={cn('tabular-nums', block && 'flex w-full flex-1', className)} disabled={disabled || loading} aria-busy={loading || undefined} {...rest}>
      {loading ? <Icon name="loader-circle" size={iconSize} className="motion-safe:animate-spin" /> : icon ? <Icon name={icon} size={iconSize} /> : null}
      {children}
      {iconRight ? <Icon name={iconRight} size={iconSize} /> : null}
      {shortcut && <Kbd>{shortcut}</Kbd>}
    </UiButton>
  );
}

interface IconButtonProps extends Omit<ButtonProps, 'icon' | 'iconRight' | 'children' | 'block' | 'loading' | 'shortcut'> {
  readonly icon: IconName;
  /** Required: names the action for assistive tech, e.g. "Slice actions". */
  readonly label: string;
}

/** A button that shows only an icon. */
export function IconButton({ icon, label, variant = 'ghost', size = 'md', type = 'button', ...rest }: IconButtonProps) {
  return (
    <UiButton type={type} variant={variant} size={`icon-${size}`} aria-label={label} title={label} {...rest}>
      <Icon name={icon} size={size === 'touch' ? 18 : 16} />
    </UiButton>
  );
}

interface ButtonGroupProps {
  /** Buttons in order: one primary first, up to two outline or ghost, then an ActionMenu or IconButton last. */
  readonly children: ReactNode;
  /** stretch: buttons share the width (mobile sticky footers). */
  readonly stretch?: boolean;
  readonly className?: string;
}

export function ButtonGroup({ children, stretch, className }: ButtonGroupProps) {
  return <div className={cn('flex flex-wrap items-center gap-2', stretch && '[&>button]:flex-1', className)}>{children}</div>;
}
