import { findSlice } from '../roadmap/Roadmap';
import { OFFER_KEY } from '../runtime/checks/FullRuns';
import { SIDE_REQUESTS } from '../shared/contracts/slices';
import { BASELINE_FIX, type PlanHost } from './planTypes';

/** What the plan service hands to the agent in charge (notes, fixes, re-plans, tests and the baseline) and the failures the owner settles: its methods for them. */
export function leadActs(host: PlanHost) {
  const { runtime, rootOf, changed, load, ask } = host;
  return {
    /**
     * The owner's notes on lines of a slice's change (its Changes tab), sent together, and where they go is decided
     * here only: one in the project becomes a new slice, linked to it, that Lead writes and builds; one being worked
     * on goes into its chat, for the agent in charge to hand to its builder.
     */
    notesGo(specPath: string): { label: string; to: string; how: 'slice' | 'chat'; chat?: string } | null {
      const root = rootOf();
      const record = root ? runtime.sliceRecords.get(root, specPath) : undefined;
      if (!record) {
        return null;
      }
      // (a slice of the pipeline's is changed only by its own builder, in its copy, from what the pipeline gives it: notes
      // on it become a new slice that follows it, never a second writer in that copy)
      if (record.state === 'done' || runtime.pipeline.owns(record.id)) {
        return { label: 'Send as a change request', to: 'Lead, as a new slice', how: 'slice' };
      }
      const chat = record.runId ? runtime.orchestration.getRun(record.runId)?.coordinatorSessionId : undefined;
      return chat && runtime.journal.getSession(chat) ? { label: 'Send to its builder', to: 'its builder', how: 'chat', chat } : null;
    },
    async sliceNotes(specPath: string, text: string): Promise<{ problem: string | null; sentTo: string | null }> {
      const root = rootOf();
      const record = root ? runtime.sliceRecords.get(root, specPath) : undefined;
      const go = host.calls.notesGo(specPath);
      if (!root || !record || !go) {
        return { problem: !record ? 'This slice has no change to write notes on yet.' : 'This slice has no chat to send them to. Ask for the changes with Review plan.', sentTo: null };
      }
      const title = findSlice(load(root).roadmap, specPath)?.slice.title || specPath;
      if (go.how === 'slice') {
        const problem = await ask(
          [
            record.state === 'done'
              ? `The slice "${title}" (${specPath}) is in the project${record.mergeCommit ? ` (merged as ${record.mergeCommit})` : ''}. I read its change and want these things different:\n\n${text}`
              : `The slice "${title}" (${specPath}) is being built. I read its change so far and want these things different:\n\n${text}`,
            record.state === 'done'
              ? `Write one new slice for them, in the same milestone as that one and in the same form as its plan, saying in it that it follows "${title}". Use slice_save, then build it at once with slice_build. Tell me in a sentence what the new slice is called.`
              : `Write one new slice for them, in the same milestone as that one and in the same form as its plan, saying in it that it follows "${title}" and needing it first (depends). Use slice_save, then slice_build: it starts by itself once "${title}" is merged. Tell me in a sentence what the new slice is called.`,
          ].join('\n\n'),
          `Changes to: ${title}`,
        );
        return { problem, sentTo: problem ? null : go.to };
      }
      const sent = await runtime.request('session.send', { sessionId: go.chat ?? '', text: `My notes on lines of this slice's change ("${title}"), for the agent building it. Hand them to it as they are, and have it change the work in its copy:\n\n${text}` });
      changed();
      return sent.ok ? { problem: null, sentTo: go.to } : { problem: sent.error.issues[0] || 'The notes could not be sent.', sentTo: null };
    },
    /**
     * "Fix it with Lead": a failure the owner does not want to look into themselves is given to the agent in charge,
     * in a chat of its own, with everything known about it: what failed, where its work is, the output, and what
     * was already tried. When that chat has finished, it is tried again by itself.
     */
    async fixWithLead(target: { milestoneId?: string; specPath?: string }): Promise<string | null> {
      const root = rootOf();
      if (!root) {
        return 'Open a project folder first.';
      }
      const milestone = target.milestoneId ? runtime.milestones.get(root, target.milestoneId) : undefined;
      const slice = target.specPath ? runtime.sliceRecords.get(root, target.specPath) : undefined;
      const failure = milestone ? runtime.milestones.failureOf(milestone) : slice ? runtime.sliceRecords.view(slice).failure : undefined;
      const reason = (milestone ?? slice)?.reason;
      if (!failure || !(milestone ?? slice)) {
        return 'It has not failed, so there is nothing to fix.';
      }
      const title = milestone ? milestone.title : ((target.specPath && findSlice(load(root).roadmap, target.specPath)?.slice.title) || target.specPath || '');
      const worktreeId = milestone ? milestone.worktreeId : slice?.runId ? runtime.orchestration.getRun(slice.runId)?.worktreeId : undefined;
      const folder = worktreeId ? runtime.worktrees?.get(worktreeId) : undefined;
      const at = runtime.now();
      // (a slice of the pipeline's: Lead only looks. Its builder changes the code when it is tried again; Lead may
      // rewrite its plan, which the next build is built from)
      const pipeline = !!slice && runtime.pipeline.owns(slice.id);
      const problem = await ask(
        [
          `${milestone ? `The milestone "${title}" could not be merged` : `The slice "${title}" (${target.specPath}) could not be finished`}: ${reason ?? 'no reason was recorded'}.`,
          folder ? (pipeline ? `Its work is in ${folder.path}, on the branch ${folder.branch}. Read it there; do not change any file.` : `Its work is in ${folder.path}, on the branch ${folder.branch}. Work there, not in the project's own folder.`) : 'Its own folder is no longer there.',
          failure.tried.length ? `What was already tried:\n${failure.tried.map((tried) => `- ${tried.agent}: ${tried.said}`).join('\n')}` : '',
          failure.output ? `The end of the output of what failed:\n\n\`\`\`\n${failure.output}\n\`\`\`` : '',
          pipeline
            ? 'Find the cause. It may be the code, the plan, or the project\'s set-up. Change no file: when it is tried again its builder gets what failed. If its plan asks for something that cannot be built as written, rewrite the plan with slice_save; the next build is built from it.'
            : 'Find the cause and fix it. It may be the code, or the folder itself: packages that are missing or half installed, a shared folder that was replaced by a copy, a file the tests need that is not there. Commit any code you change. Do not start the work again, and do not build anything new.',
          'Then tell me, in plain words: one sentence on what the cause was, and what you did. If only I can settle it, say exactly what I have to do. When you have finished, Relay tries again by itself.',
        ]
          .filter(Boolean)
          .join('\n\n'),
        `Fix: ${title}`,
        undefined,
        // (the owner, 2026-11-29: "Fix it with Lead" carries on in the conversation beside the failure)
        true,
      );
      if (!problem && host.asked()) {
        const specPath = target.specPath;
        host.handed.set(milestone ? `milestone:${milestone.key}` : `slice:${specPath}`, { sessionId: host.asked() as string, at, again: () => (milestone ? host.calls.retryMilestone(milestone.key) : host.calls.retry(specPath as string)) });
      }
      return problem;
    },
    /**
     * "Let Lead re-plan the slice" (D.2): after two rounds its check and its builder could not settle, Lead is given the
     * slice, each point still open and both sides of it. It rewrites the plan as a new revision; when its chat has
     * finished, the slice is built again from the new plan, from the start.
     */
    async replanWithLead(specPath: string): Promise<string | null> {
      const root = rootOf();
      const slice = root ? runtime.sliceRecords.get(root, specPath) : undefined;
      const failure = slice ? runtime.sliceRecords.view(slice).failure : undefined;
      if (!root || !slice || failure?.owner !== 'settle') {
        return 'Its check and its builder have not given up on it, so there is nothing to re-plan.';
      }
      const title = findSlice(load(root).roadmap, specPath)?.slice.title || specPath;
      const at = runtime.now();
      const problem = await ask(
        [
          `The slice "${title}" (${specPath}) was checked twice, and its reviewers and its builder could not settle what is left. Where they stand:`,
          (failure.sides ?? []).map((side) => `- ${side.reviewer} wants: ${side.wants}\n  ${side.builder} says: ${side.says ?? 'nothing against it, but it is still not settled'}`).join('\n'),
          'Re-plan the slice so it can be finished: read its plan, decide what it should do about each point, and rewrite the plan with slice_save as a new revision (its checks and tasks as they should now be). Do not build anything, and do not edit the code.',
          'Then tell me, in plain words, what you changed in the plan and why. When you have finished, Relay builds the slice again from the new plan.',
        ]
          .filter(Boolean)
          .join('\n\n'),
        `Re-plan: ${title}`,
      );
      if (!problem && host.asked()) {
        host.handed.set(`slice:${specPath}`, { sessionId: host.asked() as string, at, again: () => host.calls.retry(specPath) });
      }
      return problem;
    },
    /**
     * The owner's answer to "Set up tests for this project" (D.8): Add it saves a Side Request that sets them up;
     * Not now is remembered, and it is never offered again.
     */
    async setUpTests(answer: 'add' | 'not_now'): Promise<string | null> {
      const root = rootOf();
      if (!root) {
        return 'Open a project folder first.';
      }
      if (answer === 'add') {
        const saved = await host.calls.saveSlice(
          {
            milestone: SIDE_REQUESTS.id,
            title: 'Set up tests for this project',
            plan: [
              '## Outcome',
              '',
              "The project has tests that Relay runs on every slice, so its slices are proven by tests.",
              '',
              '## Acceptance',
              '',
              "- [ ] One command runs the project's tests, named as `check-command:` in its rules (proof: by hand | id: check-command)",
              "- [ ] A first test covers what the project already does, and passes (proof: tests | id: first-test)",
              '',
              '## Tasks',
              '',
              '- [ ] Choose the test runner the project\'s language usually uses, with no real network and nothing slow',
              '- [ ] Write a first test of what the project already does',
              "- [ ] Name the command that runs them as `check-command:` in the project's rules",
            ].join('\n'),
          },
          'Relay',
        );
        if (saved.problem) {
          return saved.problem;
        }
      }
      runtime.projectState.set(`${OFFER_KEY}:${root}`, answer === 'add' ? 'added' : 'not_now');
      changed();
      return null;
    },
    /**
     * The new core's baseline, when it says nothing builds (docs/plans/relay-core.md, rule 4). `run`: installed and
     * tested again in a fresh copy, now. `fix`: a slice in Side Requests that puts it right, with what is missing and
     * the output; it is the one slice that may build while the baseline fails (`NewCore.exempt`), and when it is
     * merged the baseline is run again.
     */
    async baseline(action: 'run' | 'fix'): Promise<string | null> {
      const root = rootOf();
      if (!root) {
        return 'Open a project folder first.';
      }
      if (!runtime.newCore.on(root)) {
        return 'Relay\'s new core is not on for this project.';
      }
      if (action === 'run') {
        void runtime.newCore.runBaseline(root).then(changed, changed);
        changed();
        return null;
      }
      const baseline = runtime.newCore.baselineOf(root);
      if (baseline?.state !== 'failed') {
        return 'Nothing is missing: the project installs and its tests run in a fresh copy.';
      }
      // (asked for a second time, from the note and from Settings: the slice that is already there is the one, and it is started)
      const have = load(root).roadmap.milestones.find((milestone) => milestone.id === SIDE_REQUESTS.id)?.slices.find((slice) => slice.title === BASELINE_FIX && !slice.checked && runtime.sliceRecords.get(root, slice.specPath)?.state !== 'done');
      if (have) {
        runtime.newCore.exempt(root, have.specPath);
        await host.calls.buildWhenReady(have.specPath);
        return null;
      }
      const saved = await host.calls.saveSlice(
        {
          milestone: SIDE_REQUESTS.id,
          title: BASELINE_FIX,
          plan: [
            '## Outcome',
            '',
            'A fresh copy of the project, made from git, installs and its tests pass in it, so Relay can build in it.',
            '',
            '## Acceptance',
            '',
            "- [ ] The project's tests pass (proof: tests | id: suite-green)",
            '',
            '## Tasks',
            '',
            `- [ ] Find out why this fails in a fresh copy of the project, and fix it in the project's own files: ${baseline.missing.join(' ') || 'it could not be installed and tested.'}`,
            ...(baseline.recipe ? [`- [ ] What Relay ran: ${[...baseline.recipe.install, ...(baseline.recipe.test ? [baseline.recipe.test] : [])].map((command) => `\`${command}\``).join(', then ') || 'nothing'}`] : []),
            ...(baseline.tail ? ['', 'The end of the output:', '', '```', baseline.tail.trim().slice(-3000), '```'] : []),
          ].join('\n'),
        },
        'Relay',
      );
      if (saved.problem || !saved.specPath) {
        return saved.problem ?? 'The slice could not be saved.';
      }
      runtime.newCore.exempt(root, saved.specPath);
      // (asking for it was the go-ahead: it is built now, or as soon as it can be)
      await host.calls.buildWhenReady(saved.specPath);
      changed();
      return null;
    },
    /** The owner settles a failure that was theirs to settle, from its card: switches back to the branch, or allows the tests. Then it is tried again. */
    async settleFailure(target: { milestoneId?: string; specPath?: string; action: 'switch' | 'allow' }): Promise<string | null> {
      const root = rootOf();
      const settled = root ? await runtime.request('failure.settle', { project: root, key: target.milestoneId, specPath: target.specPath, action: target.action }) : undefined;
      changed();
      if (!settled?.ok || settled.value.problem) {
        return settled?.ok ? settled.value.problem : 'It could not be done.';
      }
      return target.specPath && !target.milestoneId ? host.calls.retry(target.specPath) : null;
    },
  };
}
