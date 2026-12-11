import { useRef, useState } from 'react';
import { TINTS, type Theme } from '../styles/theme';
import { useStore } from '../transport/store';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { SettingRow } from './relay/Panel';
import { SegmentedControl } from './relay/SegmentedControl';
import type { ThemePreference } from './theme-preference';

const TINT_LABELS: Record<Theme['tint'], string> = { original: 'Original', graphite: 'Graphite', carbon: 'Carbon' };
const TINT_ITEMS = TINTS.map((value) => ({ value, label: TINT_LABELS[value] }));

const whole = (theme: Theme): Theme => theme;

/** The surface tint picker: a choice shows at once, and a failed save puts the old one back and says so. */
export function ThemeControls({ preference }: { readonly preference: ThemePreference }) {
  const theme = useStore(preference.theme, whole);
  const phone = useMediaQuery(BELOW_MD);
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
  const pick = (value: string) => {
    const tint = TINTS.find((each) => each === value);
    if (tint !== undefined) choose({ tint });
  };
  return (
    <SettingRow
      label="Surface tint"
      description={error === null ? undefined : <span role="alert" className="text-destructive">{error}</span>}
      control={<SegmentedControl aria-label="Surface tint" items={TINT_ITEMS} value={theme.tint} onValueChange={pick} size={phone ? 'touch' : 'md'} />}
    />
  );
}
