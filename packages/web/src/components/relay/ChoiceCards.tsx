import type { ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { Icon, type IconName } from './Icon';

interface ChoiceCard<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly description?: string;
  readonly icon?: IconName;
  readonly badge?: ReactNode;
  readonly disabled?: boolean;
  /** Guidance shown at full opacity under a dimmed, disabled card, so why it is unavailable stays readable. */
  readonly hint?: ReactNode;
}

interface ChoiceCardsProps<T extends string> {
  readonly label: string;
  readonly value: T;
  readonly options: readonly ChoiceCard<T>[];
  readonly onChoose: (value: T) => void;
  readonly disabled?: boolean;
  /** `stack` (default) lists described cards; `grid` lays them two across; `compact` is a row of icon + label tiles. */
  readonly layout?: 'stack' | 'grid' | 'compact';
}

const LAYOUT = {
  stack: 'flex flex-col',
  grid: 'grid gap-2 md:grid-cols-2',
  compact: 'grid grid-cols-2 gap-2 md:grid-cols-4',
} as const;

/** Radio cards: each option keeps its description visible and wraps, so nothing clips on a phone. */
export function ChoiceCards<T extends string>({ label, value, options, onChoose, disabled = false, layout = 'stack' }: ChoiceCardsProps<T>) {
  return (
    <div role="radiogroup" aria-label={label} className={cn('min-w-0 gap-2 px-4 py-3', LAYOUT[layout])}>
      {options.map((option) => {
        const on = option.value === value;
        return (
          <div key={option.value} className={cn('flex min-w-0 flex-col rounded-lg border', on ? 'border-primary bg-primary/10' : 'border-border')}>
            <button
              type="button"
              role="radio"
              aria-checked={on}
              disabled={disabled || option.disabled === true}
              onClick={() => !on && onChoose(option.value)}
              className="flex min-w-0 items-start gap-3 p-3 text-left focus-visible:outline-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-60"
            >
              {layout === 'compact' ? null : (
                <span aria-hidden className={cn('mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border', on ? 'border-primary' : 'border-input')}>
                  {on ? <span className="size-2 rounded-full bg-primary" /> : null}
                </span>
              )}
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className={cn('flex min-w-0 flex-wrap items-center gap-2', layout === 'compact' ? 'small' : 'label')}>
                  {option.icon === undefined ? null : <Icon name={option.icon} className="shrink-0 text-muted-foreground" />}
                  {option.label}{option.badge}
                </span>
                {option.description === undefined ? null : <span className="small break-words text-muted-foreground">{option.description}</span>}
              </span>
            </button>
            {option.hint === undefined ? null : (
              <p className="small mx-3 mb-3 flex items-start gap-2 rounded-md border border-warning/30 bg-warning/10 px-2.5 py-2">
                <Icon name="triangle-alert" className="mt-0.5 shrink-0 text-warning" />
                <span className="min-w-0 break-words">{option.hint}</span>
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}
