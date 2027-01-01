import type { ComponentProps, ReactNode } from 'react';
import { Checkbox as UiCheckbox } from '../../ui/checkbox';
import { cn } from '../../ui/cn';
import { Input as UiInput } from '../../ui/input';
import { Select as UiSelect, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../ui/select';
import { Switch as UiSwitch } from '../../ui/switch';
import { Textarea as UiTextarea } from '../../ui/textarea';
import { Icon, type IconName } from './Icon';

/** `ui/input.tsx` is 16 px text below `md` (iOS Safari zooms the page on a smaller focused field) and draws 36 px on touch with its own 44 px reach. */
const FIELD_SIZE = { sm: 'h-7', md: 'h-[34px]' } as const;

const TOOLBAR = 'rounded-full border-raised-edge bg-edge enabled:hover:not-focus-visible:border-raised-edge enabled:hover:bg-glass-edge aria-expanded:bg-glass-edge pointer-coarse:text-[16px]!';
const FILTER_FIELD = 'border-0 focus-visible:ring-ring pointer-coarse:text-[16px]!';
/** The ghost select is drawn 36px on touch; `touch-target` gives it the 44x44 reach. */
const GHOST_TOUCH = 'touch-target pointer-coarse:data-[size=default]:h-9 pointer-coarse:data-[size=sm]:h-9';
/** No edge, fill or ring of its own: the field sits inside a surface (a composer bar) that already draws them. Touch keeps the 44px reach. */
const GHOST_FIELD = 'border-0 bg-transparent px-1 focus-visible:ring-0 pointer-coarse:inset-ring-0 pointer-coarse:focus-visible:inset-ring-0';

interface InputProps extends Omit<ComponentProps<'input'>, 'size'> {
  readonly icon?: IconName;
  /** Red outline. Pair with Field's validation text. */
  readonly invalid?: boolean;
  /** md 32, sm 28 (Toolbar); both are 36 on touch. */
  readonly size?: 'sm' | 'md';
  readonly variant?: 'default' | 'toolbar' | 'quiet' | 'ghost';
  /** Monospace: commands, branch names, roles. */
  readonly code?: boolean;
  /** Right-align numbers. */
  readonly align?: 'left' | 'right';
}

/** A single-line text field on `ui/input`, with an optional leading icon. */
export function Input({ icon, invalid, size = 'md', variant, code, align, className, ...rest }: InputProps) {
  const field = (
    <UiInput
      aria-invalid={invalid || undefined}
      className={cn(
        FIELD_SIZE[size],
        variant === 'toolbar' && TOOLBAR,
        variant === 'quiet' && [FILTER_FIELD, 'bg-secondary aria-invalid:border'],
        variant === 'ghost' && GHOST_FIELD,
        code && 'font-mono',
        align === 'right' && 'text-right tabular-nums',
        icon && 'pl-8',
        !icon && className,
      )}
      {...rest}
    />
  );
  if (!icon) return field;
  return (
    <span className={cn('relative flex min-w-0', className)}>
      <Icon name={icon} size={14} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground" />
      {field}
    </span>
  );
}

interface SelectOption {
  readonly value: string;
  readonly label: ReactNode;
}

interface SelectProps {
  /** The selected option's value. Without `options`, this is shown as the only choice. */
  readonly value: ReactNode;
  readonly onValueChange?: (value: string) => void;
  readonly options?: readonly SelectOption[];
  readonly size?: 'sm' | 'md';
  readonly variant?: 'default' | 'toolbar' | 'ghost';
  /** Visible prefix and default accessible name for ghost filters. */
  readonly label?: string;
  readonly disabled?: boolean;
  readonly className?: string;
  readonly 'aria-label'?: string;
}

/** The value of Select's one choice when it has no `options`. */
const ONLY = '__only';

/** `ui/select.tsx` sets its height by `data-size`, so the trigger's size goes through that attribute, not a plain `h-*`. */
const TRIGGER = { sm: { size: 'sm', className: '' }, md: { size: 'default', className: 'data-[size=default]:h-[34px]' } } as const;

/** Choose one of many. On Radix Select: type-ahead, arrow keys, Esc. */
export function Select({ value, onValueChange, options, size = 'md', variant, label, disabled, className, 'aria-label': ariaLabel }: SelectProps) {
  const prefix = variant === 'ghost' ? label : undefined;
  const shown = options ?? [{ value: ONLY, label: value }];
  return (
    <UiSelect value={options ? String(value) : ONLY} onValueChange={onValueChange} disabled={disabled}>
      <SelectTrigger
        size={TRIGGER[size].size}
        aria-label={ariaLabel ?? prefix}
        className={cn(
          'min-w-0',
          TRIGGER[size].className,
          variant === 'toolbar' && TOOLBAR,
          variant === 'ghost' && [FILTER_FIELD, GHOST_TOUCH, 'gap-1.5 bg-transparent px-2 enabled:hover:bg-secondary focus:bg-secondary aria-expanded:bg-secondary *:data-[slot=select-value]:font-medium'],
          // Radix copies the selected label into the trigger, including its menu text size.
          (variant === 'toolbar' || variant === 'ghost') && 'pointer-coarse:[&_[data-slot=select-value]_span]:[font-size:inherit]',
          className,
        )}
      >
        {prefix && <span aria-hidden="true" className="text-muted-foreground">{prefix}</span>}
        <SelectValue />
      </SelectTrigger>
      <SelectContent position="popper" align="start">
        {shown.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </UiSelect>
  );
}

interface TextareaProps extends ComponentProps<'textarea'> {
  /** Monospace, for instructions and rules files. */
  readonly code?: boolean;
  readonly invalid?: boolean;
}

export function Textarea({ code, invalid, className, ...rest }: TextareaProps) {
  return <UiTextarea aria-invalid={invalid || undefined} className={cn(code && 'font-mono', className)} {...rest} />;
}

interface SwitchProps {
  readonly checked: boolean;
  readonly onCheckedChange?: (checked: boolean) => void;
  readonly disabled?: boolean;
  /** 1.25 times larger, for touch rows. */
  readonly touch?: boolean;
  readonly 'aria-label': string;
}

/** Turns a setting on or off at once. On Radix Switch; what it shows is always `checked`. */
export function Switch({ checked, onCheckedChange, disabled, touch, 'aria-label': ariaLabel }: SwitchProps) {
  // a switch inside a clickable row must not also activate the row
  return <UiSwitch checked={checked} disabled={disabled} aria-label={ariaLabel} onClick={(event) => event.stopPropagation()} onCheckedChange={onCheckedChange} className={cn(touch && 'mx-1 scale-125')} />;
}

interface CheckboxProps {
  readonly checked: boolean;
  readonly onCheckedChange?: (checked: boolean) => void;
  /** Visible label; the whole line is the click target. */
  readonly children?: ReactNode;
  readonly disabled?: boolean;
}

/** Selects an option that applies on submit. On Radix Checkbox; what it shows is always `checked`. */
export function Checkbox({ checked, onCheckedChange, children, disabled }: CheckboxProps) {
  return (
    <label className={cn('touch-target inline-flex min-h-8 cursor-pointer items-center gap-2 text-[13px] leading-[18px] wrap-anywhere pointer-coarse:min-h-9', disabled && 'cursor-not-allowed opacity-50')}>
      <UiCheckbox className="disabled:opacity-100" checked={checked} disabled={disabled} onCheckedChange={(next) => onCheckedChange?.(next)} />
      {children}
    </label>
  );
}

interface FieldProps {
  readonly label: string;
  /** Helper line under the control. */
  readonly hint?: string;
  /** What is wrong with the typed value, in red in place of the hint. A failed call goes to `OwnerSurface` instead. */
  readonly validation?: string;
  readonly children: ReactNode;
}

export function Field({ label, hint, validation, children }: FieldProps) {
  const note = validation ?? hint;
  return (
    <label className="flex min-w-0 flex-col gap-1.5">
      <span className="small font-medium text-muted-foreground">{label}</span>
      {children}
      {note ? <span className={cn('small', validation ? 'text-destructive' : 'text-muted-foreground')}>{note}</span> : null}
    </label>
  );
}

interface ProgressProps {
  /** 0 to 100. */
  readonly value: number;
  /** quiet: 4px accent bar for progress. meter: 6px bar using primary, warning at warnAt, and destructive at critAt. */
  readonly variant?: 'quiet' | 'meter';
  readonly warnAt?: number;
  readonly critAt?: number;
  /** Override the fill when the bar's state determines its colour independently of the percentage. */
  readonly tone?: keyof typeof TONE_FILL | undefined;
  readonly 'aria-label'?: string;
  readonly className?: string;
}

const TONE_FILL = { neutral: 'bg-muted-foreground', warning: 'bg-warning', destructive: 'bg-destructive' } as const;
const METER_FILL = { primary: 'bg-primary', ...TONE_FILL } as const;

export function Progress({ value, variant = 'quiet', warnAt = 80, critAt, tone, 'aria-label': ariaLabel, className }: ProgressProps) {
  const percent = Math.max(0, Math.min(100, value));
  const meterTone = critAt !== undefined && percent >= critAt ? 'destructive' : percent >= warnAt ? 'warning' : 'primary';
  const fill = tone !== undefined ? TONE_FILL[tone] : variant === 'quiet' ? 'bg-primary' : METER_FILL[meterTone];
  return (
    <div
      role="progressbar"
      aria-label={ariaLabel}
      aria-valuenow={percent}
      aria-valuemin={0}
      aria-valuemax={100}
      data-tone={variant === 'meter' ? (tone ?? meterTone) : tone}
      className={cn('overflow-hidden rounded-full', variant === 'meter' ? 'h-1.5 bg-track' : 'h-1 bg-secondary', className)}
    >
      <div className={cn('h-full rounded-full', fill)} style={{ width: `${percent}%` }} />
    </div>
  );
}
