// The `git.diff` procedure: project, slice and release changes, read from git (`git/diff.ts`) for review.
import type { RpcHandlerMap } from '@relay-v3/contract';
import { readReleaseDiff, readSliceDiff, readWorkingDiff, type DiffPlaces } from '../git/diff';

export function gitHandlers(places: DiffPlaces): Pick<RpcHandlerMap, 'git.diff'> {
  return {
    'git.diff': (input) => {
      if (input.target === 'working') return readWorkingDiff(places, input.path, input.includeTree, input.fullFile);
      return input.target === 'slice' ? readSliceDiff(places, input.sliceId, input.path, input.fullFile) : readReleaseDiff(places, input.releaseId, input.path, input.fullFile);
    },
  };
}
