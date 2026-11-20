import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { Icon } from './ui';

/**
 * Relay's buttons, one look everywhere:
 * - primary: the one main thing to do here (filled, Relay's indigo)
 * - secondary: any other action (outlined)
 * - danger: deletes, stops or throws something away (red)
 * - soft: opens something to look at, such as a preview (tinted)
 * - ghost: a quiet action in a toolbar or a row (no border until hovered)
 * - link: an action inside a sentence (text only)
 */
export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'soft' | 'ghost' | 'link';
export type ButtonSize = 'sm' | 'md';

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type'> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** A codicon name, drawn before the label. */
  icon?: string;
  /** Only for a form's submit button; every other button is type="button". */
  type?: 'button' | 'submit';
  children?: ReactNode;
}

/** The class a button of this kind has: for the few places that draw a button-looking element that is not a <button>. */
export function buttonClass(variant: ButtonVariant = 'secondary', size: ButtonSize = 'sm', extra?: string): string {
  return ['rb', `rb-${variant}`, variant === 'link' ? '' : `rb-${size}`, extra ?? ''].filter(Boolean).join(' ');
}

export function Button({ variant = 'secondary', size = 'sm', icon, type = 'button', className, children, ...rest }: ButtonProps) {
  return (
    <button type={type} className={buttonClass(variant, size, className)} {...rest}>
      {icon ? <Icon name={icon} /> : null}
      {children}
    </button>
  );
}

export type IconButtonTone = 'plain' | 'danger' | 'accent';

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type' | 'children'> {
  /** A codicon name. */
  icon: string;
  /** What it does, in words: read out, and shown on hover unless a title is given. */
  label: string;
  /** plain: a toolbar icon. danger: red, for closing a panel. accent: Relay's indigo. */
  tone?: IconButtonTone;
  size?: ButtonSize;
}

/** A button that is only an icon: always says what it does to a screen reader and on hover. */
export function IconButton({ icon, label, tone = 'plain', size = 'sm', className, title, ...rest }: IconButtonProps) {
  return (
    <button type="button" className={['rb-icon', `rb-icon-${tone}`, `rb-${size}`, className ?? ''].filter(Boolean).join(' ')} aria-label={label} title={title ?? label} {...rest}>
      <Icon name={icon} />
    </button>
  );
}
