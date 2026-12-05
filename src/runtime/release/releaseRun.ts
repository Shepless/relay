import { cleanOldImages } from './imageCleanup';
import type { LogFacts } from '../store/StoreCore';
import { placeOf, registryBuildCommand, registryPushCommand, remoteOf, tagStands, versionTags } from './recipe';
import type { ReleaseRecord, ReleasesHost } from './releasesTypes';

/** How long a release's own command may run. */
const RELEASE_MS = 30 * 60_000;

const firstLine = (text: string) => text.trim().split('\n')[0] ?? '';

/**
 * Releases a milestone that is ready, or tries again one whose release failed: runs the project's recipe in its
 * folder, at what is merged. Before anything runs, what an earlier try already did is looked for (the tag here,
 * the tag on the remote): a tagged release does only what is left, and a command that already made its tag is not
 * run a second time. Says why it could not be, or null.
 */
export function release(releases: ReleasesHost, project: string, milestone: string, byItself = false): Promise<string | null> {
  return releases.inLine(project, async () => {
    const saved = releases.recipe(project)?.recipe;
    const before = releases.get(project, milestone);
    if (!before || (before.state !== 'ready' && before.state !== 'failed')) {
      return 'This milestone is not ready to release.';
    }
    if (!saved || saved.kind === 'none') {
      return 'Relay does not know how this project is released.';
    }
    // (checked again here, from the roadmap as it is now: a slice added since it was prepared is not left out)
    const left = releases.unmerged(project, milestone);
    if (left.length) {
      releases.dropWaiting(before);
      return `Not every slice of this milestone is merged yet (${left.map((specPath) => specPath.split('/').pop()?.replace(/\.md$/, '') ?? specPath).join(', ')}). It can be released once they are.`;
    }
    const { git, log } = releases.deps;
    const remote = await remoteOf(git, project);
    const place = remote ? await placeOf(git, project, remote) : undefined;
    const where = place === 'its remote' ? 'the remote' : place;
    let record = releases.set(await releases.standing(project, before, saved), { state: 'releasing', notYet: false });
    const failed = async (output: string, already: string | null, extra: LogFacts = {}): Promise<string | null> => {
      const looked = await diagnose(releases, project, record, output, already);
      record = releases.set(record, { state: 'failed', output: output.slice(-6000), already, ...looked });
      log.warn('release.failed', { milestone, safe: looked.safe, ...extra });
      if (byItself) {
        releases.deps.said?.(project, `release-failed:${record.id}:${record.updatedAt}`, `Relay tried to release ${record.title} by itself, and it failed. ${looked.found ?? ''} It is under Needs you.`.replace(/\s+/g, ' '));
      }
      return null;
    };
    const released = async (version: string | null, already: string | null, extra: LogFacts = {}): Promise<string | null> => {
      // (what its tag names, when it has one: Relay may commit its own records to the project just after a release,
      // and then the head is no longer what was released)
      const tagged = version ? await git.run(project, ['rev-parse', '--short', `${version}^{commit}`]) : undefined;
      const commit = firstLine((tagged?.code === 0 ? tagged : await git.run(project, ['rev-parse', '--short', 'HEAD'])).stdout) || null;
      record = releases.set(record, { state: 'released', version, releasedAt: releases.deps.core.clock.now(), commit, output: null, found: null, safe: null, already });
      log.info('release.released', { milestone, byItself, ...extra });
      if (byItself) {
        releases.deps.said?.(project, `released:${record.id}:${record.releasedAt}`, `Relay released ${record.title}${version ? ` as ${version}` : ''} by itself. ${record.runs}`);
      }
      return null;
    };
    if (saved.kind === 'tag') {
      const version = record.version as string;
      const stands = await tagStands(git, project, version, remote);
      if (stands.here && (stands.there || !remote)) {
        return released(version, `The tag ${version} was already ${remote ? `here and on ${where}` : 'made here'}: nothing was left to do.`);
      }
      const already = stands.here ? `The tag ${version} was already made here; only the push to ${where} was left.` : stands.there ? `The tag ${version} was already on ${where}.` : null;
      if (!stands.here) {
        const tagged = await git.run(project, ['tag', '-a', version, '-m', record.notes]);
        if (tagged.code !== 0) {
          return failed(`git tag ${version}\n${tagged.stderr}`, already);
        }
      }
      if (remote) {
        const branch = firstLine((await git.run(project, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout);
        const refs = branch && branch !== 'HEAD' ? [branch, `refs/tags/${version}`] : [`refs/tags/${version}`];
        for (const ref of refs) {
          const pushed = await git.run(project, ['push', remote, ref], { timeoutMs: 120_000 });
          if (pushed.code !== 0) {
            return failed(`git push ${remote} ${ref}\n${pushed.stderr}`, `The tag ${version} was made here. The push to ${where} did not happen.`);
          }
        }
      }
      return released(version, already);
    }
    if (saved.kind === 'registry') {
      const version = record.version as string;
      const releaseEnv = { RELAY_RELEASE_NOTES: record.notes, RELAY_RELEASE_TITLE: record.title, RELAY_RELEASE_VERSION: version };
      const now = () => releases.deps.core.clock.now();
      const logPhase = (phase: 'build' | 'git' | 'push', ok: boolean, durationMs: number) => {
        const facts: LogFacts = { milestone, version, phase, ok, durationMs };
        if (ok) {
          log.info('release.phase', facts);
        } else {
          log.warn('release.phase', facts);
        }
      };

      // 1. Build Docker image FIRST (with --build-arg RELAY_VERSION) before creating or pushing any git tag,
      // so failed builds leave git untouched and retries after fix commits tag & publish the fixed tree.
      const releaseStart = now();
      const buildStart = releaseStart;
      const buildRan = await releases.deps.commands.run({
        cwd: project,
        command: registryBuildCommand(saved, version, project),
        timeoutMs: RELEASE_MS,
        tailChars: 6000,
        env: releaseEnv,
      });
      const buildEnd = now();
      const buildMs = Math.max(0, buildEnd - buildStart);
      logPhase('build', buildRan.code === 0, buildMs);
      if (buildRan.code !== 0) {
        return failed(
          buildRan.timedOut ? `${buildRan.tail}\n(stopped after 30 minutes)` : buildRan.tail || `Docker build exited with code ${buildRan.code ?? 'none'}.`,
          null,
          { kind: 'registry', version, failedPhase: 'build', buildMs, gitMs: null, pushMs: null, totalMs: Math.max(0, buildEnd - releaseStart) },
        );
      }

      // 2. Tag and push git backup only after Docker build succeeds.
      const gitStart = buildEnd;
      const stands = await tagStands(git, project, version, remote);
      if (!stands.here) {
        const tagged = await git.run(project, ['tag', '-a', version, '-m', record.notes]);
        if (tagged.code !== 0) {
          const gitEnd = now();
          const gitMs = Math.max(0, gitEnd - gitStart);
          logPhase('git', false, gitMs);
          return failed(`git tag ${version}\n${tagged.stderr}`, `Built ${saved.registry}/${saved.image}:${version} locally, but creating git tag ${version} failed.`, { kind: 'registry', version, failedPhase: 'git', buildMs, gitMs, pushMs: null, totalMs: Math.max(0, gitEnd - releaseStart) });
        }
      }
      if (remote && !stands.there) {
        const branch = firstLine((await git.run(project, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout);
        const refs = branch && branch !== 'HEAD' ? [branch, `refs/tags/${version}`] : [`refs/tags/${version}`];
        for (const ref of refs) {
          const pushed = await git.run(project, ['push', remote, ref], { timeoutMs: 120_000 });
          if (pushed.code !== 0) {
            const gitEnd = now();
            const gitMs = Math.max(0, gitEnd - gitStart);
            logPhase('git', false, gitMs);
            return failed(`git push ${remote} ${ref}\n${pushed.stderr}`, `Built ${saved.registry}/${saved.image}:${version} locally and created tag ${version}. The push to ${where} did not happen.`, { kind: 'registry', version, failedPhase: 'git', buildMs, gitMs, pushMs: null, totalMs: Math.max(0, gitEnd - releaseStart) });
          }
        }
      }
      const gitEnd = now();
      const gitMs = Math.max(0, gitEnd - gitStart);
      logPhase('git', true, gitMs);

      // 3. Push the already-built versioned & :latest tags to the local registry.
      const pushRan = await releases.deps.commands.run({ cwd: project, command: registryPushCommand(saved, version), timeoutMs: RELEASE_MS, tailChars: 6000, env: releaseEnv });
      const pushEnd = now(), pushMs = Math.max(0, pushEnd - gitEnd);
      logPhase('push', pushRan.code === 0, pushMs);
      const totalMs = Math.max(0, pushEnd - releaseStart);
      if (pushRan.code === 0) {
        await cleanOldImages(releases.deps.commands, project, saved, log);
        return released(version, null, { kind: 'registry', version, buildMs, gitMs, pushMs, totalMs });
      }
      const already = `The git tag ${version} is ${remote ? `pushed to ${where}` : 'made here'}, and the image was built locally, but pushing ${saved.registry}/${saved.image}:${version} to the registry failed.`;
      record = releases.set(record, { version });
      return failed(
        pushRan.timedOut ? `${pushRan.tail}\n(stopped after 30 minutes)` : pushRan.tail || `Docker push exited with code ${pushRan.code ?? 'none'}.`,
        already,
        { kind: 'registry', version, failedPhase: 'push', buildMs, gitMs, pushMs, totalMs },
      );
    }
    // A command of the project's own. One that already made its tag in an earlier try is not run a second time
    if (before.state === 'failed') {
      const half = await halfDone(releases, project, before, remote, where);
      if (half) {
        record = releases.set(record, { state: 'failed', already: half, safe: false });
        return `Part of this release already happened. ${half} Running it again could do it twice: ask Lead to finish it.`;
      }
    }
    const tagsBefore = new Set(await versionTags(git, project));
    const ran = await releases.deps.commands.run({ cwd: project, command: saved.command, timeoutMs: RELEASE_MS, tailChars: 6000, env: { RELAY_RELEASE_NOTES: record.notes, RELAY_RELEASE_TITLE: record.title } });
    const made = (await versionTags(git, project)).filter((tag) => !tagsBefore.has(tag));
    if (ran.code === 0) {
      return released(made[0] ?? null, null);
    }
    let already: string | null = null;
    if (made.length) {
      const stands = await tagStands(git, project, made[0], remote);
      already = `The tag ${made[0]} was made here${stands.there ? `, and is on ${where}` : remote ? `, but is not on ${where}` : ''}.`;
      record = releases.set(record, { version: made[0] });
    }
    return failed(ran.timedOut ? `${ran.tail}\n(stopped after 30 minutes)` : ran.tail || `The command ended with code ${ran.code ?? 'none'} and printed nothing.`, already);
  });
}

/** What a failed release of a command's already did, found again now: its tag here, and on the remote. Undefined when nothing of it stands. */
export async function halfDone(releases: ReleasesHost, project: string, record: ReleaseRecord, remote: string | undefined, where: string | undefined): Promise<string | undefined> {
  if (!record.version) {
    return undefined;
  }
  const stands = await tagStands(releases.deps.git, project, record.version, remote);
  if (!stands.here && !stands.there) {
    return undefined;
  }
  return `The tag ${record.version} is ${stands.here && stands.there ? `here and on ${where}` : stands.here ? `here${remote ? `, but not on ${where}` : ''}` : `on ${where}`}.`;
}

/**
 * A failed release is read by an agent before the owner is told: what went wrong, in plain words, and whether it
 * is safe to try again. With no agent to read it, that is said, and the output is what there is.
 */
export async function diagnose(releases: ReleasesHost, project: string, record: ReleaseRecord, output: string, already: string | null): Promise<{ found: string; safe: boolean | null }> {
  const asked = await releases.deps
    .ask?.(
      project,
      [
        `Releasing "${record.title}" of this project failed. ${record.runs}`,
        already ? `What Relay found was already done: ${already}` : '',
        'Do not change anything. Say, in two or three plain sentences a person who does not code can follow, what went wrong and what would put it right. Then end with exactly one line: "SAFE TO TRY AGAIN: yes" when running the same release again cannot publish anything twice or leave things half done, else "SAFE TO TRY AGAIN: no".',
        `The end of what it printed:\n\n${output.slice(-4000)}`,
      ]
        .filter(Boolean)
        .join('\n\n'),
    )
    .catch(() => undefined);
  const safe = /SAFE TO TRY AGAIN:\s*(yes|no)/i.exec(asked ?? '')?.[1]?.toLowerCase();
  const words = (asked ?? '').replace(/^.*SAFE TO TRY AGAIN:.*$/gim, '').replace(/\s+/g, ' ').trim();
  return words ? { found: words.slice(0, 700), safe: safe ? safe === 'yes' : null } : { found: `No agent could read what went wrong. The release ended with: ${firstLine(output.trim().split('\n').at(-1) ?? '').slice(0, 300) || 'nothing printed'}`, safe: null };
}
