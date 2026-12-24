/**
 * Waves of a slice dependency graph: a slice with no dependency in the set is in wave 1, any other one wave after its
 * latest dependency. Width says what could run side by side, not how many will or for how long.
 */

interface WaveNode<Id> {
  /** Unique within the set. */
  readonly id: Id;
  readonly deps: readonly Id[];
}

interface SliceWaves<Id> {
  /** 1-based; a slice on or behind a cycle has none. */
  readonly wavesById: ReadonlyMap<Id, number>;
  /** How many slices each wave holds, wave 1 first. */
  readonly waveCounts: readonly number[];
  readonly sliceCount: number;
  /** The longest dependency path, counted in slices. */
  readonly waves: number;
  readonly maxParallel: number;
  readonly isSerialChain: boolean;
  /** Slices a cycle keeps from being placed, in input order. */
  readonly unresolvedIds: readonly Id[];
}

/** Shorter chains are ordinary planning, not a sign that work was needlessly put in sequence. */
const SERIAL_CHAIN_MIN = 4;

/** Each slice's dependents and how many of its dependencies are in the set. */
function edgesOf<Id>(slices: readonly WaveNode<Id>[]): { dependents: Map<Id, Id[]>; pending: Map<Id, number> } {
  const dependents = new Map<Id, Id[]>(slices.map((slice) => [slice.id, []]));
  const pending = new Map<Id, number>();
  for (const slice of slices) {
    const inside = slice.deps.filter((dep) => dependents.has(dep));
    inside.forEach((dep) => dependents.get(dep)?.push(slice.id));
    pending.set(slice.id, inside.length);
  }
  return { dependents, pending };
}

/** An iterative Kahn walk, O(V+E). A dependency outside the set is ignored: it does not place the slice. */
function walk<Id>(slices: readonly WaveNode<Id>[]): Map<Id, number> {
  const { dependents, pending } = edgesOf(slices);
  const reached = new Map<Id, number>();
  const wavesById = new Map<Id, number>();
  const ready = slices.filter((slice) => pending.get(slice.id) === 0).map((slice) => slice.id);
  // `ready` grows while it is walked, and is first-in first-out, so waves are met in order.
  for (const id of ready) {
    const wave = reached.get(id) ?? 1;
    wavesById.set(id, wave);
    for (const next of dependents.get(id) ?? []) {
      reached.set(next, Math.max(reached.get(next) ?? 1, wave + 1));
      const left = (pending.get(next) ?? 0) - 1;
      pending.set(next, left);
      if (left === 0) ready.push(next);
    }
  }
  return wavesById;
}

export function computeSliceWaves<Id>(slices: readonly WaveNode<Id>[]): SliceWaves<Id> {
  const wavesById = walk(slices);
  const waveCounts: number[] = [];
  for (const wave of wavesById.values()) waveCounts[wave - 1] = (waveCounts[wave - 1] ?? 0) + 1;

  const sliceCount = slices.length;
  const waves = waveCounts.length;
  return {
    wavesById,
    waveCounts,
    sliceCount,
    waves,
    maxParallel: waveCounts.reduce((widest, count) => Math.max(widest, count), 0),
    isSerialChain: sliceCount >= SERIAL_CHAIN_MIN && waves === sliceCount,
    unresolvedIds: slices.filter((slice) => !wavesById.has(slice.id)).map((slice) => slice.id),
  };
}
