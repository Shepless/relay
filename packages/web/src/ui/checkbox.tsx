import * as CheckboxPrimitive from '@radix-ui/react-checkbox';
import { CheckIcon } from 'lucide-react';
import type { ComponentProps } from 'react';
import { cn } from './cn';

type CheckboxProps = Omit<ComponentProps<typeof CheckboxPrimitive.Root>, 'checked' | 'defaultChecked' | 'onCheckedChange'> & {
  readonly checked?: boolean;
  /** Always a plain boolean: nothing here is indeterminate. */
  readonly onCheckedChange?: (checked: boolean) => void;
};

/** shadcn/ui's Checkbox on Radix: Space toggles it and its label names it. Ticked, it fills with the theme highlight (`primary`). */
export function Checkbox({ className, onCheckedChange, ...props }: CheckboxProps) {
  return (
    <CheckboxPrimitive.Root
      data-slot="checkbox"
      onCheckedChange={(state) => onCheckedChange?.(state === true)}
      className={cn(
        'peer touch-target cursor-pointer grid size-4 shrink-0 place-items-center rounded-[4px] border border-glass-edge bg-edge transition-colors enabled:data-[state=unchecked]:hover:bg-glass-edge outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:text-primary-foreground',
        className,
      )}
      {...props}
    >
      <CheckboxPrimitive.Indicator data-slot="checkbox-indicator" className="grid place-items-center">
        <CheckIcon className="size-3.5" strokeWidth={2.5} aria-hidden />
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  );
}
