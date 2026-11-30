/**
 * What the Dock and the menu bar count: the needs of every project whose engine is up now. A project taken out, or
 * one whose engine stopped (until it is up again and says its own count), is not counted.
 */
export function liveNeeds(engines: Iterable<{ up: boolean; needs: number | null }>): number {
  let sum = 0;
  for (const one of engines) {
    if (one.up) {
      sum += one.needs ?? 0;
    }
  }
  return sum;
}
