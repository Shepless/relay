import { useRef, useState } from 'react';
import { ACCENTS, TINTS, type Accent, type Theme, type Tint } from '../styles/theme';
import { useStore } from '../transport/store';
import { cn } from '../ui/cn';
import type { ThemePreference } from './theme-preference';

const TINT_META: Record<Tint, { readonly label: string; readonly hint: string }> = {
  original: { label: 'Original', hint: 'Neutral' },
  obsidian: { label: 'Obsidian', hint: 'Soft black' },
  zinc: { label: 'Zinc', hint: 'Cool gray' },
  slate: { label: 'Slate', hint: 'Deep navy' },
  pitch: { label: 'Pitch', hint: 'Near black' },
  ash: { label: 'Ash', hint: 'Warm gray' },
  pine: { label: 'Pine', hint: 'Deep green' },
};
const ACCENT_LABELS: Record<Accent, string> = { violet: 'Violet', amber: 'Amber', sky: 'Sky', emerald: 'Emerald', rose: 'Rose', silver: 'Silver' };

const whole = (theme: Theme): Theme => theme;

const RADIO = 'peer sr-only';

/** A mini app painted by the scoped `data-tint` tokens, so a card shows what the tint will look like. */
function TintCard({ tint, checked, onSelect }: { readonly tint: Tint; readonly checked: boolean; readonly onSelect: () => void }) {
  const { label, hint } = TINT_META[tint];
  return (
    <label className="relative block min-w-0 cursor-pointer">
      <input type="radio" name="surface-tint" value={tint} checked={checked} onChange={onSelect} className={RADIO} />
      <span className="flex flex-col overflow-hidden rounded-lg border border-border bg-background transition-colors hover:border-input peer-checked:border-primary peer-checked:ring-1 peer-checked:ring-primary peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-primary">
        <span data-tint={tint} aria-hidden="true" className="flex h-16 border-b border-border bg-background">
          <span className="flex w-[22%] flex-col gap-1 border-r border-border bg-sidebar px-1 py-2">
            <i className="block h-0.5 w-[70%] rounded-sm bg-primary" />
            <i className="block h-0.5 rounded-sm bg-muted-foreground opacity-55" />
            <i className="block h-0.5 rounded-sm bg-muted-foreground opacity-55" />
          </span>
          <span className="min-w-0 flex-1 p-2">
            <span className="flex h-full flex-col gap-1 rounded-md border border-border bg-card px-2 py-1.5">
              <span className="h-1 w-[62%] rounded-sm bg-foreground" />
              <span className="h-0.5 w-[84%] rounded-sm bg-muted-foreground" />
              <span className="mt-auto flex items-center gap-1">
                <span className="h-2 w-[26%] rounded-sm bg-secondary" />
                <span className="ml-auto h-2 w-[30%] rounded-full bg-primary" />
              </span>
            </span>
          </span>
        </span>
        <span className="flex min-w-0 items-center gap-2 bg-card px-2.5 py-2">
          <span className="flex min-w-0 flex-col">
            <b className="label">{label}</b>
            <span className="small truncate text-muted-foreground">{hint}</span>
          </span>
          <span className={cn('ml-auto grid size-4.5 shrink-0 place-items-center rounded-full border text-transparent', checked ? 'border-primary bg-primary text-background' : 'border-input')}>
            <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="size-3"><path d="M2.5 6.2l2.3 2.3 4.7-4.9" /></svg>
          </span>
        </span>
      </span>
    </label>
  );
}

/** A colour dot painted by the scoped `data-accent` token; the tick inside the dot is the shape cue for "selected". */
function AccentChip({ accent, checked, onSelect }: { readonly accent: Accent; readonly checked: boolean; readonly onSelect: () => void }) {
  return (
    <label className="relative block min-w-0 cursor-pointer">
      <input type="radio" name="highlight" value={accent} checked={checked} onChange={onSelect} className={RADIO} />
      <span
        data-accent={accent}
        className={cn('flex min-h-9 touch-target min-w-0 items-center gap-2 rounded-lg border bg-background px-2.5 text-sm font-medium transition-colors peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-primary', checked ? 'border-primary bg-secondary' : 'border-border hover:border-input')}
      >
        <span className={cn('grid size-4 shrink-0 place-items-center rounded-full bg-primary', checked && 'ring-2 ring-primary ring-offset-2 ring-offset-secondary')}>
          {checked ? <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="size-2.5 text-background"><path d="M2.5 6.2l2.3 2.3 4.7-4.9" /></svg> : null}
        </span>
        <span className="truncate">{ACCENT_LABELS[accent]}</span>
      </span>
    </label>
  );
}

/** The appearance pickers: a choice shows at once, and a failed save puts the old one back and says so. */
export function ThemeControls({ preference }: { readonly preference: ThemePreference }) {
  const theme = useStore(preference.theme, whole);
  const [error, setError] = useState<string | null>(null);
  // Only the latest choice on an axis may report its failure: an earlier one's late rejection would describe a value no
  // longer chosen. Each axis counts on its own, so a click on one never silences a failed save of the other.
  const latest = useRef<Record<keyof Theme, number>>({ tint: 0, accent: 0 });
  const choose = (axis: keyof Theme, next: Theme) => {
    const choice = ++latest.current[axis];
    setError(null);
    preference.choose(next).catch((failure: unknown) => {
      if (choice !== latest.current[axis]) return;
      setError(`The theme could not be saved: ${failure instanceof Error ? failure.message : String(failure)}`);
    });
  };
  const alert = error === null ? null : <span role="alert" className="text-destructive">{error}</span>;
  return (
    <div className="flex min-w-0 flex-col divide-y divide-hairline">
      <div className="flex min-w-0 flex-col gap-2.5 pt-2 pb-4">
        <div className="flex min-w-0 flex-col">
          <span className="label">Surface tint</span>
          <span className="small text-muted-foreground">The ground, panels and lines of every screen</span>
        </div>
        <fieldset aria-label="Surface tint" className="m-0 grid min-w-0 grid-cols-2 gap-2.5 border-0 p-0 md:grid-cols-3">
          {TINTS.map((tint) => (
            <TintCard key={tint} tint={tint} checked={theme.tint === tint} onSelect={() => choose('tint', { ...theme, tint })} />
          ))}
        </fieldset>
      </div>
      <div className="flex min-w-0 flex-col gap-2.5 pt-3.5 pb-2">
        <div className="flex min-w-0 flex-col">
          <span className="label">Highlight</span>
          <span className="small text-muted-foreground">{alert ?? 'Buttons, selection and focus'}</span>
        </div>
        <fieldset aria-label="Highlight" className="m-0 grid min-w-0 grid-cols-2 gap-1.5 border-0 p-0 md:grid-cols-3">
          {ACCENTS.map((accent) => (
            <AccentChip key={accent} accent={accent} checked={theme.accent === accent} onSelect={() => choose('accent', { ...theme, accent })} />
          ))}
        </fieldset>
      </div>
    </div>
  );
}
