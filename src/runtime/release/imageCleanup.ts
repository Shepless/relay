import type { CommandRunner } from '../commands/CommandRunner';
import type { RuntimeLog } from '../store/StoreCore';
import { normalizeRegistryHost, type ReleaseRecipe } from './recipe';

/** How many versions of a release image stay on this computer. */
export const KEEP_IMAGES = 3;

const VERSION_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

const quoted = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

/** The recipe's own repository, `<registry>/<image>`: the only one clean-up ever touches. */
export function repositoryOf(recipe: Extract<ReleaseRecipe, { kind: 'registry' }>): string {
  return `${normalizeRegistryHost(recipe.registry)}/${recipe.image.replace(/^\/+|\/+$/g, '')}`;
}

/** From `docker images` lines (`repository:tag`), the references of `repository` to remove: every version tag but the newest `keep`. Never `latest`, untagged images or another repository. */
export function imagesToRemove(listing: string, repository: string, keep = KEEP_IMAGES): string[] {
  const versions = new Map<string, number[]>();
  for (const line of listing.split('\n')) {
    const ref = line.trim();
    const cut = ref.lastIndexOf(':');
    const found = cut > 0 && ref.slice(0, cut) === repository ? VERSION_TAG.exec(ref.slice(cut + 1)) : null;
    if (found) {
      versions.set(ref, found.slice(1).map(Number));
    }
  }
  const newestFirst = [...versions].sort(([, a], [, b]) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2]);
  return newestFirst.slice(keep).map(([ref]) => ref);
}

/**
 * After a registry release has built, tagged and pushed: removes this recipe's own images older than the newest three.
 * Plain `docker rmi` only, so an image a container uses stays. A failure is logged and never fails the release.
 */
export async function cleanOldImages(commands: CommandRunner, cwd: string, recipe: Extract<ReleaseRecipe, { kind: 'registry' }>, log: RuntimeLog): Promise<void> {
  const repository = repositoryOf(recipe);
  try {
    const listed = await commands.run({ cwd, command: `docker images --format '{{.Repository}}:{{.Tag}}' ${quoted(repository)}`, timeoutMs: 60_000, tailChars: 20_000 });
    if (listed.code !== 0) {
      log.warn('release.cleanup', { repository, removed: 0, problem: 'could not list images' });
      return;
    }
    let removed = 0;
    for (const ref of imagesToRemove(listed.tail, repository)) {
      const ran = await commands.run({ cwd, command: `docker rmi ${quoted(ref)}`, timeoutMs: 120_000, tailChars: 500 });
      if (ran.code === 0) {
        removed += 1;
      } else {
        log.warn('release.cleanup', { repository, skipped: ref, problem: ran.tail.trim().split('\n').pop() ?? '' });
      }
    }
    log.info('release.cleanup', { repository, removed });
  } catch (error) {
    log.warn('release.cleanup', { repository, removed: 0, problem: error instanceof Error ? error.message : String(error) });
  }
}
