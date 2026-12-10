import type { KeyboardEvent } from 'react';
import { Button } from './button';
import { cn } from './cn';

/** One choice in a `ButtonGroup`: the value it sets and what it reads. */
interface ButtonGroupOption<T extends string> {
  readonly value: T;
  readonly label: string;
  /** Shown but not choosable; the arrow keys step past it. */
  readonly disabled?: boolean;
}

interface ButtonGroupProps<T extends string> {
  /** What the group chooses (`Effort`, `Speed`, `Kind`): its accessible name. */
  readonly label: string;
  readonly options: readonly ButtonGroupOption<T>[];
  readonly value: T;
  readonly onChange: (value: T) => void;
  readonly size?: 'sm' | 'lg';
  /** Spans its container: options share the width and their labels wrap rather than overflow a narrow one. */
  readonly fill?: boolean;
  readonly className?: string;
}

const STEP: Readonly<Record<string, number>> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

/**
 * shadcn/ui's ButtonGroup as a single choice: joined kit `Button`s sharing their inner borders, only the outer ends
 * rounded. The chosen one is filled with the theme highlight (`primary`); the arrow keys move the choice, and only
 * the chosen one (the first, while none is) is in the tab order.
 */
export function ButtonGroup<T extends string>({ label, options, value, onChange, size = 'sm', fill = false, className }: ButtonGroupProps<T>) {
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = STEP[event.key];
    if (step === undefined || options.length === 0) return;
    event.preventDefault();
    const at = options.findIndex((option) => option.value === value);
    // from no choice, the arrows start at the end they point from
    const from = at === -1 ? (step > 0 ? -1 : options.length) : at;
    let next = from;
    let option: ButtonGroupOption<T> | undefined;
    for (let tried = 0; tried < options.length && (option === undefined || option.disabled === true); tried += 1) {
      next = (next + step + options.length) % options.length;
      option = options[next];
    }
    if (option === undefined || option.disabled === true) return;
    onChange(option.value);
    (event.currentTarget.children[next] as HTMLElement | undefined)?.focus();
  };
  // with no choice made, the first option keeps the group in the tab order
  const focusable = Math.max(0, options.findIndex((option) => option.value === value && option.disabled !== true));
  return (
    <div role="radiogroup" aria-label={label} data-slot="button-group" onKeyDown={move} className={cn('flex items-stretch', fill ? 'w-full min-w-0' : 'w-fit', className)}>
      {options.map((option, index) => {
        const chosen = option.value === value;
        return (
          <Button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={chosen}
            disabled={option.disabled}
            tabIndex={index === focusable ? 0 : -1}
            variant={chosen ? 'default' : 'outline'}
            size={size}
            onClick={() => onChange(option.value)}
            className={cn(
              'rounded-none border border-input font-medium shadow-none first:rounded-l-sm last:rounded-r-sm focus-visible:z-20 [&:not(:first-child)]:-ml-px',
              size === 'sm' ? 'h-[26px] px-2.5 text-xs' : 'h-8 px-3 text-xs',
              fill && 'h-auto min-h-[26px] min-w-0 flex-auto whitespace-normal px-1 py-0.5 leading-tight',
              chosen ? 'relative z-10 border-primary' : 'bg-background',
            )}
          >
            {option.label}
          </Button>
        );
      })}
    </div>
  );
}
