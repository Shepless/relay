import { applyTheme, isAccent, isTint, keepTheme, savedTheme, type Theme } from '../styles/theme';
import { optimistic } from '../transport/rpc';
import { Store } from '../transport/store';
import type { RelaySocket } from '../transport/ws';

/** Where a theme is shown and kept: the root element, this device's storage, and the server's settings. */
export interface ThemeTarget {
  readonly root: HTMLElement;
  readonly storage: Pick<Storage, 'getItem' | 'setItem'>;
  readonly rpc: Pick<RelaySocket, 'call'>;
}

/** Only the parts that differ travel, so saving a tint never rewrites a highlight another device just chose. */
const changesFor = (current: Theme, next: Theme) => ({
  ...(next.tint === current.tint ? {} : { theme: next.tint }),
  ...(next.accent === current.accent ? {} : { accent: next.accent }),
});

type Axis = keyof Theme;
const AXES: readonly Axis[] = ['tint', 'accent'];

/** `theme` with the given axes taken from `from`. */
const withAxes = (theme: Theme, axes: readonly Axis[], from: Theme): Theme => ({
  tint: axes.includes('tint') ? from.tint : theme.tint,
  accent: axes.includes('accent') ? from.accent : theme.accent,
});

/**
 * The one theme the page shows. `theme` is the only copy: the pickers read it, and every change goes through here,
 * which puts it on `<html>` and in this device's storage. The tint and accent are saved with `global.settings.set`.
 * Each axis is tracked on its own because each is saved on its own: a failed save puts back only the axes it changed,
 * to what the server last confirmed for them, unless a later choice replaced them.
 */
export class ThemePreference {
  readonly theme: Store<Theme>;
  /** Per axis, the value the server is known to hold: its answer to `get`, or the last save it confirmed. */
  private confirmed: Theme;
  private readonly confirmedSeq: Record<Axis, number> = { tint: 0, accent: 0 };
  private readonly chosenSeq: Record<Axis, number> = { tint: 0, accent: 0 };
  private seq = 0;

  constructor(private readonly target: ThemeTarget) {
    const initial = savedTheme(target.storage);
    applyTheme(target.root, initial);
    this.theme = new Store(initial);
    this.confirmed = initial;
  }

  /** Shows `next` at once; the promise rejects (after any rollback) when it could not be saved. */
  async choose(next: Theme): Promise<void> {
    const current = this.theme.get();
    const axes = AXES.filter((axis) => next[axis] !== current[axis]);
    if (axes.length === 0) return;
    const seq = ++this.seq;
    for (const axis of axes) this.chosenSeq[axis] = seq;
    await optimistic({
      apply: () => this.show(withAxes(this.theme.get(), axes, next)),
      rollback: () => {
        const stale = axes.filter((axis) => this.chosenSeq[axis] === seq);
        if (stale.length > 0) this.show(withAxes(this.theme.get(), stale, this.confirmed));
      },
      commit: () => this.target.rpc.call('global.settings.set', { changes: changesFor(current, next) }),
    });
    const newer = axes.filter((axis) => seq > this.confirmedSeq[axis]);
    this.confirmed = withAxes(this.confirmed, newer, next);
    for (const axis of newer) this.confirmedSeq[axis] = seq;
  }

  /**
   * Once on start: the server's saved theme replaces the one this device remembered, axis by axis. An axis chosen
   * meanwhile stays on screen, but until its save is confirmed the server's answer is what a failed save rolls back to.
   */
  async loadFromServer(): Promise<void> {
    const { settings } = await this.target.rpc.call('global.settings.get', {});
    const server: Theme = {
      tint: isTint(settings.theme) ? settings.theme : this.confirmed.tint,
      accent: isAccent(settings.accent) ? settings.accent : this.confirmed.accent,
    };
    const unconfirmed = AXES.filter((axis) => this.confirmedSeq[axis] === 0);
    this.confirmed = withAxes(this.confirmed, unconfirmed, server);
    const unchosen = unconfirmed.filter((axis) => this.chosenSeq[axis] === 0);
    if (unchosen.length > 0) this.show(withAxes(this.theme.get(), unchosen, server));
  }

  private show(theme: Theme): void {
    applyTheme(this.target.root, theme);
    keepTheme(this.target.storage, theme);
    this.theme.update(() => theme);
  }
}
