// The `git.diff` procedure: what a slice changed or a release ships, read from git (`git/diff.ts`) for review.
import type { RpcHandlerMap } from '@relay-v3/contract';
import { readReleaseDiff, readSliceDiff, type DiffPlaces } from '../git/diff';

export function gitHandlers(places: DiffPlaces): Pick<RpcHandlerMap, 'git.diff'> {
  return {
    'git.diff': (input) => (input.target === 'slice' ? readSliceDiff(places, input.sliceId, input.path) : readReleaseDiff(places, input.releaseId, input.path)),
  };
}
