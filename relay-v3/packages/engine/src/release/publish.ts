// The swappable ways a release is published. Each one is idempotent by the release's `idempotency_key`: run again
// after a crash mid-publish, it finds its own earlier publish and answers with it instead of publishing twice.
import { gitTest, revParse, runGit, type GitProject } from '../git/git';

/** One publish of one release; `version` and `notes` were stored before the publish began, so a resume repeats them. */
interface PublishRequest {
  readonly idempotencyKey: string;
  readonly version: string;
  readonly notes: string;
  readonly signal: AbortSignal;
}

/** What was published: the version and the commit it was published from (null when the target has no commit). */
interface Published {
  readonly version: string;
  readonly commitId: string | null;
}

export interface PublishAdapter {
  publish(request: PublishRequest): Promise<Published>;
}

/** The trailer an annotated release tag carries, so a resumed publish knows the tag is its own. */
const keyTrailer = (key: string): string => `Relay-Release: ${key}`;

/**
 * Tags the main branch's head with an annotated tag named `version`. A tag of that name carrying this release's key is
 * this release's own earlier publish and is answered as done; one without it belongs to something else and is refused,
 * never moved.
 */
export function gitTagPublisher(project: Pick<GitProject, 'repoDir' | 'mainBranch'>): PublishAdapter {
  return {
    async publish({ idempotencyKey, version, notes, signal }) {
      const ref = `refs/tags/${version}`;
      if (await gitTest(project.repoDir, ['rev-parse', '--verify', '--quiet', ref], signal)) {
        const message = await runGit(project.repoDir, ['for-each-ref', '--format=%(contents)', ref], signal);
        // A whole line, so key `m1:1` never claims the tag of `m1:10`.
        const ours = message.split(/\r?\n/).some((line) => line.trim() === keyTrailer(idempotencyKey));
        if (!ours) throw new Error(`Tag ${version} already exists and is not this release's`);
        return { version, commitId: await revParse(project.repoDir, ref) };
      }
      const commitId = await revParse(project.repoDir, project.mainBranch);
      const message = `${notes.trim() || version}\n\n${keyTrailer(idempotencyKey)}`;
      await runGit(project.repoDir, ['tag', '--annotate', version, commitId, '--message', message], signal);
      return { version, commitId };
    },
  };
}

/**
 * The `relay-updater` sidecar: the only process that builds, pushes and swaps container images. The engine hands it
 * the job and its key; the sidecar answers a key it has already done with that job's result.
 */
interface RegistrySidecar {
  publish(job: { readonly idempotencyKey: string; readonly version: string }, signal: AbortSignal): Promise<Published>;
}

/** Publishes to the local registry through the sidecar; the engine itself never runs Docker. */
export function registryPublisher(sidecar: RegistrySidecar): PublishAdapter {
  return { publish: ({ idempotencyKey, version, signal }) => sidecar.publish({ idempotencyKey, version }, signal) };
}

/** Runs one shell command for the project and reports how it exited. */
type CommandRunner = (
  command: string,
  env: Readonly<Record<string, string>>,
  signal: AbortSignal,
) => Promise<{ readonly exitCode: number; readonly output: string }>;

/**
 * Runs the project's own release command, given the key in `RELAY_RELEASE_KEY` and the version in
 * `RELAY_RELEASE_VERSION`; the command must treat a key it has already published as done.
 */
export function commandPublisher(run: CommandRunner, command: string): PublishAdapter {
  return {
    async publish({ idempotencyKey, version, signal }) {
      const { exitCode, output } = await run(command, { RELAY_RELEASE_KEY: idempotencyKey, RELAY_RELEASE_VERSION: version }, signal);
      if (exitCode !== 0) throw new Error(`Release command exited ${exitCode}: ${output.trim().slice(-500)}`);
      return { version, commitId: null };
    },
  };
}
