import { Check } from 'lucide-react';
import type { ComponentProps } from 'react';
import { cn } from './cn';

type CheckboxProps = Omit<ComponentProps<'button'>, 'onChange' | 'role' | 'type'> & {
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
};

/**
 * shadcn/ui's Checkbox without a new dependency: a `role="checkbox"` button, so Space toggles it and its label names
 * it. Ticked, it fills with the theme highlight (`primary`).
 */
export function Checkbox({ checked, onCheckedChange, onClick, className, ...props }: CheckboxProps) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      data-slot="checkbox"
      data-state={checked ? 'checked' : 'unchecked'}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) onCheckedChange(!checked);
      }}
      className={cn(
        'peer inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-input bg-input/30 shadow-xs transition-shadow outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:text-primary-foreground',
        className,
      )}
      {...props}
    >
      {checked && <Check className="size-3.5" aria-hidden />}
    </button>
  );
}
