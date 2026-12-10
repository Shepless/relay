import type { KeyboardEvent } from 'react';
import { Button } from './button';
import { cn } from './cn';

/** One toggle in a `ToggleGroup`: the value it adds or removes and what it reads. */
interface ToggleGroupOption<T extends string> {
  readonly value: T;
  readonly label: string;
}

interface ToggleGroupProps<T extends string> {
  /** What the group chooses (`Days`): its accessible name. */
  readonly label: string;
  readonly options: readonly ToggleGroupOption<T>[];
  /** The pressed values, in any order. */
  readonly value: readonly T[];
  readonly onChange: (value: T[]) => void;
  readonly className?: string;
}

const STEP: Readonly<Record<string, number>> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

/**
 * shadcn/ui's ToggleGroup as a multiple choice: kit `Button` pills, each one pressed or not (`aria-pressed`) and
 * filled with the theme highlight (`primary`) while pressed. The arrow keys only move focus (Space or Enter toggles),
 * and only one pill (the first pressed, else the first) is in the tab order.
 */
export function ToggleGroup<T extends string>({ label, options, value, onChange, className }: ToggleGroupProps<T>) {
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = STEP[event.key];
    const buttons = Array.from(event.currentTarget.children) as HTMLElement[];
    const at = buttons.indexOf(document.activeElement as HTMLElement);
    if (step === undefined || at === -1) return;
    event.preventDefault();
    buttons[(at + step + buttons.length) % buttons.length]?.focus();
  };
  const focusable = Math.max(0, options.findIndex((option) => value.includes(option.value)));
  return (
    <div role="group" aria-label={label} data-slot="toggle-group" onKeyDown={move} className={cn('flex flex-wrap gap-1', className)}>
      {options.map((option, index) => {
        const pressed = value.includes(option.value);
        return (
          <Button
            key={option.value}
            type="button"
            aria-pressed={pressed}
            tabIndex={index === focusable ? 0 : -1}
            variant={pressed ? 'default' : 'outline'}
            size="sm"
            onClick={() => onChange(pressed ? value.filter((each) => each !== option.value) : [...value, option.value])}
            className="h-[26px] min-w-10 flex-1 px-2 text-xs font-medium shadow-none"
          >
            {option.label}
          </Button>
        );
      })}
    </div>
  );
}
