import { describe, expect, it } from 'vitest';
import { computeSliceWaves } from './slice-waves';

const node = (id: string, ...deps: string[]) => ({ id, deps });
const chain = (length: number) => Array.from({ length }, (_, at) => (at === 0 ? node('s0') : node(`s${at}`, `s${at - 1}`)));
const diamond = [node('a'), node('b', 'a'), node('c', 'a'), node('d', 'b', 'c')];

describe('computeSliceWaves', () => {
  it('gives zeros for no slices', () => {
    expect(computeSliceWaves([])).toEqual({
      wavesById: new Map(), waveCounts: [], sliceCount: 0, waves: 0, maxParallel: 0, isSerialChain: false, unresolvedIds: [],
    });
  });

  it('places a diamond in three waves, two wide', () => {
    expect(computeSliceWaves(diamond)).toMatchObject({
      wavesById: new Map([['a', 1], ['b', 2], ['c', 2], ['d', 3]]),
      waveCounts: [1, 2, 1], sliceCount: 4, waves: 3, maxParallel: 2, isSerialChain: false, unresolvedIds: [],
    });
  });

  it('calls a chain serial from four slices', () => {
    expect(computeSliceWaves(chain(3))).toMatchObject({ waves: 3, isSerialChain: false });
    expect(computeSliceWaves(chain(4))).toMatchObject({ waves: 4, maxParallel: 1, isSerialChain: true });
  });

  it('does not let a dependency outside the set place a slice', () => {
    expect(computeSliceWaves([node('a', 'elsewhere'), node('b', 'a', 'elsewhere')]).wavesById).toEqual(new Map([['a', 1], ['b', 2]]));
  });

  it('reports slices on or behind a cycle as unresolved and places the rest', () => {
    const result = computeSliceWaves([node('root'), node('x', 'y'), node('y', 'x'), node('after', 'y'), node('self', 'self')]);
    expect(result.unresolvedIds).toEqual(['x', 'y', 'after', 'self']);
    expect(result).toMatchObject({ wavesById: new Map([['root', 1]]), sliceCount: 5, waves: 1 });
  });

  it('does not depend on input order', () => {
    const forward = computeSliceWaves(diamond);
    const backward = computeSliceWaves([...diamond].reverse());
    expect(backward.wavesById).toEqual(forward.wavesById);
    expect(backward.waveCounts).toEqual(forward.waveCounts);
  });
});
