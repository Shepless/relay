/**
 * The theme on `<html>`: a dark surface tint (`data-tint`) and a highlight (`data-accent`) read by tokens.css. The last
 * choice is kept in local storage; index.html's head copies known values onto `<html>` before the first paint, this
 * module validates them before the first render (an unknown one becomes the default), and the server's saved settings
 * are the authority once they arrive.
 */

export const TINTS = ['original', 'graphite', 'carbon', 'midnight', 'forest', 'espresso'] as const;
export const ACCENTS = ['violet', 'amber', 'sky', 'emerald', 'rose', 'silver'] as const;

export type Tint = (typeof TINTS)[number];

export type Accent = (typeof ACCENTS)[number];

export interface Theme {
  readonly tint: Tint;
  readonly accent: Accent;
}

const DEFAULT_THEME: Theme = { tint: 'original', accent: 'violet' };
/** Also read by the inline script in index.html's head. */
const STORAGE_KEY = 'relay.theme';

type KeyValueStore = Pick<Storage, 'getItem' | 'setItem'>;

export const isTint = (value: unknown): value is Tint => TINTS.some((tint) => tint === value);

export const isAccent = (value: unknown): value is Accent => ACCENTS.some((accent) => accent === value);

/** Sets the tint and accent on the root element; tokens.css does the rest. */
export function applyTheme(root: HTMLElement, theme: Theme): void {
  root.dataset['tint'] = theme.tint;
  root.dataset['accent'] = theme.accent;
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
    accent: isAccent(saved.accent) ? saved.accent : DEFAULT_THEME.accent,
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
