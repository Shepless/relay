import { useRef, useState, type ReactNode } from 'react';
import { HIGHLIGHTS, TINTS, type Theme } from '../styles/theme';
import { useStore } from '../transport/store';
import { ButtonGroup } from '../ui/button-group';
import type { ThemePreference } from './theme-preference';

export const TINT_LABELS: Record<Theme['tint'], string> = { original: 'Original', graphite: 'Graphite', midnight: 'Midnight', carbon: 'Carbon' };
/** `tint` (the tint's own highlight) is still a stored value a theme may carry, but no longer offered: no option shows as chosen for it. */
const HIGHLIGHT_LABELS: Record<Exclude<Theme['highlight'], 'tint'>, string> = { indigo: 'Indigo', teal: 'Teal', amber: 'Amber', emerald: 'Emerald', rose: 'Rose' };

const TINT_OPTIONS = TINTS.map((value) => ({ value, label: TINT_LABELS[value] }));
const HIGHLIGHT_OPTIONS = HIGHLIGHTS.flatMap((value) => (value === 'tint' ? [] : [{ value, label: HIGHLIGHT_LABELS[value] }]));

const whole = (theme: Theme): Theme => theme;

/**
 * One settings row: its label (and a hint only where the label alone is ambiguous) on the left, its control on the
 * right, wrapping under the label on a phone; a failure to save shows under it.
 */
export function SettingRow({ label, hint, error, children }: { readonly label: string; readonly hint?: string; readonly error?: string | null; readonly children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t px-3.5 py-3 sm:px-5">
      <div className="min-w-[200px] flex-1">
        <div className="text-sm font-medium">{label}</div>
        {hint !== undefined && <p className="text-xs text-muted-foreground">{hint}</p>}
      </div>
      {children}
      {error != null && (
        <p role="alert" className="basis-full text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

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
    <>
      <SettingRow label="Surface tint">
        <ButtonGroup label="Surface tint" options={TINT_OPTIONS} value={theme.tint} onChange={(tint) => choose({ ...theme, tint })} />
      </SettingRow>
      <SettingRow label="Highlight colour" error={error}>
        <ButtonGroup label="Highlight colour" options={HIGHLIGHT_OPTIONS} value={theme.highlight} onChange={(highlight) => choose({ ...theme, highlight })} />
      </SettingRow>
    </>
  );
}
