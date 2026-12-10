/**
 * The theme on `<html>`: a dark surface tint (`data-tint`) and a highlight preset (`data-highlight`), both read by
 * tokens.css. The last choice is kept in local storage; index.html's head copies it onto `<html>` before the first
 * paint (unknown values match no token rule and show the default), this module validates it before the first render,
 * and the server's saved settings are the authority once they arrive.
 */

export const TINTS = ['original', 'graphite', 'midnight', 'carbon'] as const;
export const HIGHLIGHTS = ['tint', 'indigo', 'teal', 'amber', 'emerald', 'rose'] as const;

export type Tint = (typeof TINTS)[number];
type Highlight = (typeof HIGHLIGHTS)[number];

export interface Theme {
  readonly tint: Tint;
  readonly highlight: Highlight;
}

const DEFAULT_THEME: Theme = { tint: 'original', highlight: 'tint' };
/** Also read by the inline script in index.html's head. */
const STORAGE_KEY = 'relay.theme';

type KeyValueStore = Pick<Storage, 'getItem' | 'setItem'>;

const isTint = (value: unknown): value is Tint => TINTS.some((tint) => tint === value);
const isHighlight = (value: unknown): value is Highlight => HIGHLIGHTS.some((highlight) => highlight === value);

/** Sets both attributes on the root element; tokens.css does the rest. */
export function applyTheme(root: HTMLElement, theme: Theme): void {
  root.dataset['tint'] = theme.tint;
  root.dataset['highlight'] = theme.highlight;
}

/** The last theme kept on this device; any part missing or unreadable falls back to the default. */
export function savedTheme(storage: KeyValueStore): Theme {
  let saved: Partial<Record<keyof Theme, unknown>> = {};
  try {
    const parsed: unknown = JSON.parse(storage.getItem(STORAGE_KEY) ?? '{}');
    if (typeof parsed === 'object' && parsed !== null) saved = parsed;
  } catch {
    // A value written by something else: the default stands in, and the next choice overwrites it.
  }
  return {
    tint: isTint(saved.tint) ? saved.tint : DEFAULT_THEME.tint,
    highlight: isHighlight(saved.highlight) ? saved.highlight : DEFAULT_THEME.highlight,
  };
}

/** Remembers the theme on this device; storage that is full or blocked only costs the next load its head start. */
export function keepTheme(storage: KeyValueStore, theme: Theme): void {
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(theme));
  } catch (error) {
    console.warn('relay: could not keep the theme on this device', error);
  }
}
