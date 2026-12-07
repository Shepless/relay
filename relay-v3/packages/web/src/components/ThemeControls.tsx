import { useRef, useState } from 'react';
import { HIGHLIGHTS, TINTS, type Theme } from '../styles/theme';
import { useStore } from '../transport/store';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import type { ThemePreference } from './theme-preference';

const TINT_LABELS: Record<Theme['tint'], string> = { original: 'Original', graphite: 'Graphite', midnight: 'Midnight', carbon: 'Carbon' };
const HIGHLIGHT_LABELS: Record<Theme['highlight'], string> = {
  tint: 'Tint',
  indigo: 'Electric Indigo',
  teal: 'Cyan Teal',
  amber: 'Amber Gold',
  emerald: 'Emerald',
  rose: 'Rose',
};

const whole = (theme: Theme): Theme => theme;

/** The surface tint and highlight pickers: a choice shows at once, and a failed save puts the old one back and says so. */
export function ThemeControls({ preference }: { readonly preference: ThemePreference }) {
  const theme = useStore(preference.theme, whole);
  const [error, setError] = useState<string | null>(null);
  // Only the latest choice may report a failure: an earlier one's late rejection would describe a theme no longer chosen.
  const latest = useRef(0);
  const choose = (next: Theme) => {
    const choice = ++latest.current;
    setError(null);
    preference.choose(next).catch((failure: unknown) => {
      if (choice !== latest.current) return;
      setError(`The theme could not be saved: ${failure instanceof Error ? failure.message : String(failure)}`);
    });
  };
  return (
    <div className="flex flex-col gap-4">
      <Choices label="Surface tint" options={TINTS} labels={TINT_LABELS} value={theme.tint} onChoose={(tint) => choose({ ...theme, tint })} />
      <Choices label="Highlight" options={HIGHLIGHTS} labels={HIGHLIGHT_LABELS} value={theme.highlight} onChoose={(highlight) => choose({ ...theme, highlight })} />
      {error !== null && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

interface ChoicesProps<T extends string> {
  readonly label: string;
  readonly options: readonly T[];
  readonly labels: Record<T, string>;
  readonly value: T;
  readonly onChoose: (value: T) => void;
}

function Choices<T extends string>({ label, options, labels, value, onChoose }: ChoicesProps<T>) {
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-col gap-2">
      <span className="text-sm font-medium">{label}</span>
      <div className="flex flex-wrap gap-2">
        {options.map((option) => (
          <Button
            key={option}
            role="radio"
            aria-checked={option === value}
            size="sm"
            variant={option === value ? 'default' : 'outline'}
            className={cn(option === value && 'pointer-events-none')}
            onClick={() => onChoose(option)}
          >
            {labels[option]}
          </Button>
        ))}
      </div>
    </div>
  );
}
