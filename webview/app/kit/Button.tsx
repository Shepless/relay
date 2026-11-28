import { useEffect, useRef, useState, type ButtonHTMLAttributes, type MouseEvent, type ReactNode } from 'react';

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

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type' | 'onClick'> {
  /** What it does. When it gives back a promise, the button shows it is working, and can't be pressed again, until it settles. */
  onClick?(event: MouseEvent<HTMLButtonElement>): unknown;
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

/** A press whose effect takes longer than this to be drawn is told to `pressTiming` (docs/plans/relay-app.md, A.6). */
export const PRESS_MS = 100;
/** Where slow presses are told: set by the app's start (webview/app/index.tsx) to note them in Relay's Health. */
export const pressTiming: { report(ms: number): void } = { report: () => undefined };

/** Times a press to the first paint after it: past PRESS_MS, it is told. */
function timePress(pressedAt: number): void {
  requestAnimationFrame(() =>
    setTimeout(() => {
      const took = performance.now() - pressedAt;
      if (took > PRESS_MS) {
        pressTiming.report(took);
      }
    }, 0),
  );
}

/**
 * A press that answers at once (docs/plans/relay-app.md, A.6): when what a button does gives back a promise, the
 * button is marked as working (a spinner in place of its icon, and not pressable) until it settles.
 */
export function useWorking(onClick: ((event: MouseEvent<HTMLButtonElement>) => unknown) | undefined): { working: boolean; press(event: MouseEvent<HTMLButtonElement>): void } {
  const [working, setWorking] = useState(false);
  const alive = useRef(true);
  useEffect(() => () => void (alive.current = false), []);
  return {
    working,
    press(event) {
      timePress(event.timeStamp);
      const result = onClick?.(event);
      if (result && typeof (result as Promise<unknown>).then === 'function') {
        setWorking(true);
        void (result as Promise<unknown>).then(
          () => alive.current && setWorking(false),
          () => alive.current && setWorking(false),
        );
      }
    },
  };
}

export function Button({ variant = 'secondary', size, icon, to, type = 'button', className, children, onClick, disabled, ...rest }: ButtonProps) {
  const { working, press } = useWorking(onClick);
  return (
    <button type={type} className={buttonClass(to ? 'quiet' : variant, size, className)} disabled={disabled || working} aria-busy={working || undefined} onClick={press} {...rest}>
      {working ? <span className="k-spin" aria-hidden="true" /> : icon ? <span className={`codicon codicon-${icon}`} aria-hidden="true" /> : null}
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
