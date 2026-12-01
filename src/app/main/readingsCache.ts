export interface CachedReading {
  kind?: unknown;
  runnerKind?: unknown;
  name?: unknown;
  full?: unknown;
}

/**
 * Caches AI-tool readings shared across project engines so newly started engines receive the latest state immediately.
 * Full usage readings and partial single-limit events are keyed separately so a single pushed limit event never
 * clobbers a full usage reading, while a newer full usage reading supersedes earlier partial events.
 */
export class ReadingsCache {
  private readonly full = new Map<string, CachedReading>();
  private readonly partial = new Map<string, CachedReading>();

  record(reading: CachedReading): void {
    const base = `${String(reading.kind)}:${String(reading.runnerKind ?? reading.name)}`;
    if (reading.kind === 'usage') {
      if (reading.full === true) {
        this.full.set(base, reading);
        this.partial.delete(base);
      } else {
        this.partial.set(base, reading);
      }
      return;
    }
    this.full.set(base, reading);
  }

  /** Returns readings in replay order: full/general readings first, then any newer partial usage events. */
  replay(): CachedReading[] {
    return [...this.full.values(), ...this.partial.values()];
  }
}
