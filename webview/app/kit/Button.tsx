import type { ButtonHTMLAttributes, ReactNode } from 'react';

/**
 * The one button, with one shape: the height of a tab or a field.
 * - primary: the one main thing to do here (filled, Relay's indigo). One a page.
 * - secondary: any other action (outlined). What a button is unless it says otherwise.
 * - danger: deletes, stops or throws something away (red).
 * - quiet: what is minor, or sits in a row or a toolbar (no border until hovered).
 * A button that goes somewhere (`to`) is quiet with an arrow after it. There is no link that looks like text:
 * 'link', 'soft' and 'ghost' are older names that now mean quiet.
 */
export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'quiet' | 'soft' | 'ghost' | 'link';
/** Small inside a row; large for an answer to a question. Left out, it is the usual size. */
export type ButtonSize = 'sm' | 'lg';

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type'> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** A codicon name, drawn before the label. */
  icon?: string;
  /** It opens something else: quiet, with an arrow after its words. */
  to?: boolean;
  /** Only for a form's submit button; every other button is type="button". */
  type?: 'button' | 'submit';
  children?: ReactNode;
}

const KIND: Record<ButtonVariant, string> = { primary: ' k-btn-primary', secondary: '', danger: ' k-btn-danger', quiet: ' k-btn-quiet', soft: ' k-btn-quiet', ghost: ' k-btn-quiet', link: ' k-btn-quiet' };

/** The class a button of this kind has: for the few places that draw a button-looking element that is not a <button>. */
export function buttonClass(variant: ButtonVariant = 'secondary', size?: ButtonSize, extra?: string): string {
  return `k-btn${KIND[variant]}${size ? ` k-btn-${size}` : ''}${extra ? ` ${extra}` : ''}`;
}

export function Button({ variant = 'secondary', size, icon, to, type = 'button', className, children, ...rest }: ButtonProps) {
  return (
    <button type={type} className={buttonClass(to ? 'quiet' : variant, size, className)} {...rest}>
      {icon ? <span className={`codicon codicon-${icon}`} aria-hidden="true" /> : null}
      {children}
      {to ? <span className="codicon codicon-arrow-right" aria-hidden="true" /> : null}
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

/** A button that is only a sign (Back, More, Close): quiet and square. It always says what it does to a screen reader and on hover. */
export function IconButton({ icon, label, tone = 'plain', size, className, title, ...rest }: IconButtonProps) {
  return (
    <button type="button" className={`k-btn k-btn-quiet k-btn-icon${tone === 'plain' ? '' : ` k-btn-icon-${tone}`}${size ? ` k-btn-${size}` : ''}${className ? ` ${className}` : ''}`} aria-label={label} title={title ?? label} {...rest}>
      <span className={`codicon codicon-${icon}`} aria-hidden="true" />
    </button>
  );
}
