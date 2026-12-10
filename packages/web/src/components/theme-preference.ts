import { applyTheme, keepTheme, savedTheme, type Theme } from '../styles/theme';
import { optimistic } from '../transport/rpc';
import { Store } from '../transport/store';
import type { RelaySocket } from '../transport/ws';

/** Where a theme is shown and kept: the root element, this device's storage, and the server's settings. */
export interface ThemeTarget {
  readonly root: HTMLElement;
  readonly storage: Pick<Storage, 'getItem' | 'setItem'>;
  readonly rpc: Pick<RelaySocket, 'call'>;
}

/**
 * The one theme the page shows. `theme` is the only copy: the pickers read it, and every change goes through here,
 * which puts it on `<html>` and in this device's storage. Tint and highlight are saved together with
 * `global.settings.set`; a failed save puts back the theme the server last confirmed, unless a later choice replaced it.
 */
export class ThemePreference {
  readonly theme: Store<Theme>;
  /** The theme the server is known to hold: its answer to `get`, or the last save it confirmed. */
  private confirmed: Theme;
  private confirmedSeq = 0;
  private chosenSeq = 0;

  constructor(private readonly target: ThemeTarget) {
    const initial = savedTheme(target.storage);
    applyTheme(target.root, initial);
    this.theme = new Store(initial);
    this.confirmed = initial;
  }

  /** Shows `next` at once; the promise rejects (after any rollback) when it could not be saved. */
  async choose(next: Theme): Promise<void> {
    const current = this.theme.get();
    if (next.tint === current.tint && next.highlight === current.highlight) return;
    const seq = ++this.chosenSeq;
    await optimistic({
      apply: () => this.show(next),
      rollback: () => seq === this.chosenSeq && this.show(this.confirmed),
      commit: () => this.target.rpc.call('global.settings.set', { changes: { theme: next.tint, highlight: next.highlight } }),
    });
    if (seq > this.confirmedSeq) [this.confirmed, this.confirmedSeq] = [next, seq];
  }

  /**
   * Once on start: the server's saved theme replaces the one this device remembered. If a choice was made meanwhile
   * it stays on screen, but until a save is confirmed the server's answer is what a failed save rolls back to.
   */
  async loadFromServer(): Promise<void> {
    const { settings } = await this.target.rpc.call('global.settings.get', {});
    if (this.confirmedSeq > 0) return;
    const fallback = this.confirmed;
    this.confirmed = { tint: settings.theme ?? fallback.tint, highlight: settings.highlight ?? fallback.highlight };
    if (this.chosenSeq === 0) this.show(this.confirmed);
  }

  private show(theme: Theme): void {
    applyTheme(this.target.root, theme);
    keepTheme(this.target.storage, theme);
    this.theme.update(() => theme);
  }
}
