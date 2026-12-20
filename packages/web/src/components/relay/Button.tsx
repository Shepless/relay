import type { ComponentProps, ReactNode } from 'react';
import { Button as UiButton } from '../../ui/button';
import { cn } from '../../ui/cn';
import { Kbd } from './Badge';
import { Icon, Spinner, type IconName } from './Icon';

interface ButtonProps extends ComponentProps<'button'> {
  /** primary: the one main action in a region. danger: outline with red text; solid red only inside a confirm dialog. */
  readonly variant?: 'primary' | 'outline' | 'toolbar' | 'ghost' | 'danger';
  /** sm 28 (toolbars), md 32 (default); on touch screens 32 and 36 with a 44x44 tap area. */
  readonly size?: 'sm' | 'md';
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
  return (
    <UiButton type={type} variant={variant} size={size} className={cn('tabular-nums', block && 'flex w-full flex-1', className)} disabled={disabled || loading} aria-busy={loading || undefined} {...rest}>
      {loading ? <Spinner size={14} /> : icon ? <Icon name={icon} size={14} /> : null}
      {children}
      {iconRight ? <Icon name={iconRight} size={14} /> : null}
      {shortcut && <Kbd>{shortcut}</Kbd>}
    </UiButton>
  );
}

interface IconButtonProps extends Omit<ButtonProps, 'icon' | 'iconRight' | 'children' | 'block' | 'loading' | 'shortcut'> {
  readonly icon: IconName;
  /** Required: names the action for assistive tech, e.g. "Slice actions". */
  readonly label: string;
  /** When non-empty (and not disabled), renders an external link opening in a new tab. */
  readonly href?: string | undefined;
}

/** A button that shows only an icon, or an external icon link when `href` is non-empty. */
export function IconButton({ icon, label, href, variant = 'ghost', size = 'md', type = 'button', disabled, className, ...rest }: IconButtonProps) {
  if (href && !disabled) {
    return (
      <UiButton asChild variant={variant} size={`icon-${size}`} className={className}>
        <a href={href} target="_blank" rel="noreferrer" aria-label={label} title={label}>
          <Icon name={icon} size={16} />
        </a>
      </UiButton>
    );
  }
  return (
    <UiButton type={type} variant={variant} size={`icon-${size}`} aria-label={label} title={label} disabled={disabled} className={className} {...rest}>
      <Icon name={icon} size={16} />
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
