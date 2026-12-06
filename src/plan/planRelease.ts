import type { PlanHost } from './planTypes';

/** A milestone's release, its merge tried again, and committing first: the plan service's methods for them. */
export function releaseActs(host: PlanHost) {
  const { env, runtime, rootOf, changed, ask } = host;
  return {
    /**
     * The owner's go: releases a milestone that is ready (its recipe is run in the project's folder), or tries again one
     * whose release failed. What an earlier try already did is found first (`Releases.release`).
     */
    async release(id: string): Promise<string | null> {
      const root = rootOf();
      const answer = root ? await runtime.request('release.go', { project: root, milestone: id }) : undefined;
      changed();
      return answer?.ok ? answer.value.problem : 'Open a project folder first.';
    },
    /** "Not yet": the milestone stays ready to release, on its own page, and asks nothing. */
    async releaseNotYet(id: string): Promise<string | null> {
      const root = rootOf();
      const answer = root ? await runtime.request('release.notYet', { project: root, milestone: id }) : undefined;
      changed();
      return answer?.ok && answer.value.done ? null : 'This milestone is not waiting to be released.';
    },
    /** "Ask Lead to fix the release": Lead is given what failed, its output and what was already done, in the project's chat. */
    releaseFix(id: string): Promise<string | null> {
      const root = rootOf();
      const milestone = root ? host.calls.get().milestones.find((candidate) => candidate.id === id) : undefined;
      const release = milestone?.release;
      if (!milestone || !release || release.state !== 'failed') {
        return Promise.resolve('This milestone has no failed release to fix.');
      }
      return ask(
        [
          `Releasing "${milestone.title}" failed. ${release.runs}`,
          release.found ? `What was found: ${release.found}` : '',
          release.already ? `What was already done: ${release.already}` : '',
          release.output ? `The end of what it printed:\n\n${release.output.slice(-3000)}` : '',
          'Find out what stops the release. If the project itself must change (its release script, its version, its settings), write that as a slice with slice_save in Side Requests and start it with slice_build; you never edit the project yourself. Tell me in plain words what was wrong and what happens next. Do not run the release yourself: I start it from Relay once it is fixed.',
        ]
          .filter(Boolean)
          .join('\n\n'),
        `Fix the release: ${milestone.title}`,
        id,
        true,
      );
    },
    /** Tries again to merge a milestone that could not be merged. */
    async retryMilestone(id: string): Promise<string | null> {
      const root = rootOf();
      const retried = root ? await runtime.request('milestone.retry', { project: root, key: id }) : undefined;
      changed();
      return retried?.ok && retried.value.retried ? null : 'This milestone is not waiting to be merged again.';
    },
    /** "Commit first": the user's message, then their uncommitted changes are committed and the merge that waited carries on. */
    async commitFirst(): Promise<string | null> {
      const root = rootOf();
      if (!root) {
        return 'Open a project folder first.';
      }
      const message = await env.ask({ title: 'Commit your changes', prompt: 'Everything uncommitted in your project is committed with this message, then the merge carries on.', value: 'Changes before merging a milestone' });
      if (message === undefined || !message.trim()) {
        return null;
      }
      const committed = await runtime.request('project.commitFirst', { project: root, message });
      changed();
      return committed.ok ? committed.value.problem : (committed.error.issues[0] ?? 'It could not be committed.');
    },
  };
}
