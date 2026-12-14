/**
 * The theme on `<html>`: a dark surface tint (`data-tint`) read by tokens.css. The last choice is kept in local
 * storage; index.html's head copies a known tint onto `<html>` before the first paint, this module validates it before
 * the first render (a retired tint such as `midnight` becomes the default), and the server's saved settings are the
 * authority once they arrive.
 */

export const TINTS = ['original', 'graphite', 'carbon'] as const;

export type Tint = (typeof TINTS)[number];

export interface Theme {
  readonly tint: Tint;
}

const DEFAULT_THEME: Theme = { tint: 'original' };
/** Also read by the inline script in index.html's head. */
const STORAGE_KEY = 'relay.theme';

type KeyValueStore = Pick<Storage, 'getItem' | 'setItem'>;

export const isTint = (value: unknown): value is Tint => TINTS.some((tint) => tint === value);

/** Sets the tint on the root element; tokens.css does the rest. */
export function applyTheme(root: HTMLElement, theme: Theme): void {
  root.dataset['tint'] = theme.tint;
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
  return { tint: isTint(saved.tint) ? saved.tint : DEFAULT_THEME.tint };
}

/** Remembers the theme on this device; storage that is full or blocked only costs the next load its head start. */
export function keepTheme(storage: KeyValueStore, theme: Theme): void {
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(theme));
  } catch (error) {
    console.warn('relay: could not keep the theme on this device', error);
  }
}
