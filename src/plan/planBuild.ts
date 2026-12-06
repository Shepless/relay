import * as fs from 'node:fs';
import * as path from 'node:path';
import { findSlice, lanesOverlap } from '../roadmap/Roadmap';
import type { SliceInput } from '../runtime/orchestration/relayActions';
import { resolveProjectCheck, withCheckCommand } from '../runtime/checks/projectCheck';
import { recordsRoot } from '../runtime/records';
import type { PlanEnv, PlanHost } from './planTypes';
import { slowTask, storeTaskDeps } from '../runtime/slowTask';

// Build when ready (the owner, 2026-11-27): the slices the owner asked to build, in the order asked, each started by
// itself as soon as it can be (what it needs is in, there is a free build slot, nothing under way shares its files)
const QUEUE = 'relay.plan.queue';

/** The build queue, kept in the project's state between runs: read by the plan's view, changed by builds and deletes. */
export function planQueue(env: PlanEnv): { readonly queue: string[]; setQueue(next: string[]): void } {
  let queue = env.state.get<string[]>(QUEUE) ?? [];
  const setQueue = (next: string[]) => {
    queue = next;
    env.state.set(QUEUE, next);
  };
  return {
    get queue() {
      return queue;
    },
    setQueue,
  };
}

/** Building slices (Build, Build when ready, the queue, Stop, Put back): the plan service's methods for it. */
export function buildActs(host: PlanHost) {
  let starting: Promise<unknown> = Promise.resolve();
  /** Starts what can be started from the queue, in order; drops what is built, being built, or gone. */
  const drainNow = async (): Promise<void> => {
    const root = host.rootOf();
    if (!root) {
      return;
    }
    // A slice cut off by a restart is carried on once by Relay itself, in the copy that holds its work, before the
    // owner is asked anything; cut off again, it stays failed for them (its reason says it was already tried)
    // (only the failed ones are read, in one query: a cut-off build is marked failed on its row)
    for (const { specPath } of host.runtime.core.all<{ specPath: string }>("SELECT spec_path AS specPath FROM slices WHERE project = ? AND state = 'failed' AND run_id IS NOT NULL ORDER BY created_at, rowid", root)) {
      const record = host.runtime.sliceRecords.get(root, specPath);
      if (record?.state === 'failed' && host.runtime.sliceRecords.wasCutOff(root, specPath) && !/even after carrying it on once/.test(record.reason ?? '')) {
        await host.calls.retry(specPath);
      }
    }
    if (!host.queue.length) {
      return;
    }
    const roadmap = host.load(root).roadmap;
    for (const specPath of [...host.queue]) {
      const record = host.runtime.sliceRecords.get(root, specPath);
      const gone = !findSlice(roadmap, specPath);
      const settled = record && record.state !== 'stopped' && record.state !== 'failed';
      if (gone || settled || host.runtime.activeSpecs().some((entry) => entry.specPath.replace(/\\/g, '/') === specPath)) {
        host.setQueue(host.queue.filter((queued) => queued !== specPath));
        continue;
      }
      const answer = await host.calls.build(specPath);
      if (!answer.waits) {
        // (started, or refused for good, as a slice already built whose work waits to be added: it leaves the queue)
        host.setQueue(host.queue.filter((queued) => queued !== specPath));
      }
    }
    host.changed();
  };
  return {
    /**
     * Builds a slice from its plan as it is written. Nothing is agreed first (decision 7): a plan with its checks
     * written is ready to build.
     */
    build(specPath: string): Promise<{ problem: string | null; waits?: boolean }> {
      // One at a time: two clicks close together must not both pass the checks below before either build exists
      const next = starting.then(() => host.calls.buildOne(specPath));
      starting = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    async buildOne(specPath: string): Promise<{ problem: string | null; waits?: boolean }> {
      await host.lookForGit();
      const root = host.rootOf();
      if (!root) {
        return { problem: 'Open a project folder first.' };
      }
      const slice = findSlice(host.load(root).roadmap, specPath)?.slice;
      if (!slice) {
        return { problem: `${specPath} is not a slice of this project's roadmap.` };
      }
      if (!slice.spec) {
        return { problem: 'Its spec has not been written yet, so there is nothing to build from.' };
      }
      if (!slice.unblocked && slice.depends.length) {
        return { problem: 'This slice is locked until the slices it needs are done.', waits: true };
      }
      if (slice.status === 'building') {
        return { problem: 'Nothing to do: this slice is already being built again. Its agent in charge started it; it is under Active.' };
      }
      // The new core: no baseline, no builds. Said here once, in plain words, with what is missing (the plan's `core.need`)
      const held = host.runtime.newCore.holds(root, slice.specPath);
      if (held) {
        return { problem: held, waits: true };
      }
      // Builds that share the folder would write over each other; builds with their own copy are limited in number
      const under = host.runtime.activeSpecs().length;
      const limit = host.env.settings.buildAtOnce();
      if (!host.inGit && under > 0) {
        return { problem: 'This folder is not in git, so builds here run one at a time. Wait for the one under way to finish.', waits: true };
      }
      if (host.inGit && under >= limit) {
        return { problem: `${under} builds are already under way in this project, the most at once. This one starts when one of them finishes.`, waits: true };
      }
      const clashing = host.runtime.activeSpecs().map((entry) => findSlice(host.load(root).roadmap, entry.specPath.replace(/\\/g, '/'))?.slice).find((other) => other && other.specPath !== slice.specPath && lanesOverlap(slice.lanes, other.lanes));
      if (clashing) {
        return { problem: `"${clashing.title}" is being built and may change the same files, so this one starts when that is done. (Slices are built side by side only when each says which files it changes, with "lanes:" in the milestone's list, and those do not meet.)`, waits: true };
      }
      // (the plan is taken as written: nothing is stamped on it, and nothing is agreed first)
      return { problem: await host.start(specPath, slice.title) };
    },
    /**
     * The command that runs the project's tests, asked of the user and saved as `check-command:` in
     * the project's `.relay/rules.md`, where Relay looks first. Relay asks again before first running it.
     */
    async setCheck(): Promise<string | null> {
      const root = host.rootOf();
      if (!root) {
        return 'Open a project folder first.';
      }
      const command = await host.env.ask({
        title: 'How are this project\'s tests run?',
        prompt: 'The command, as you would type it in a terminal from the project folder. Relay runs it after each build, and asks you before the first time.',
        placeHolder: 'For example: npm test, or node --test calculator/',
        value: resolveProjectCheck(root).command ?? '',
      });
      if (command === undefined) {
        return null;
      }
      const rules = path.join(recordsRoot(root), 'rules.md');
      const written = withCheckCommand(fs.existsSync(rules) ? fs.readFileSync(rules, 'utf8') : '', command);
      try {
        fs.mkdirSync(recordsRoot(root), { recursive: true });
        fs.writeFileSync(rules, written);
      } catch {
        return 'The command could not be saved in .relay/rules.md.';
      }
      host.changed();
      return null;
    },
    /** Starts every slice of a milestone that is ready, up to the limit on builds at once. */
    async buildReady(id: string): Promise<{ problem: string | null; said: string | null }> {
      const milestone = host.calls.get().milestones.find((candidate) => candidate.id === id);
      if (!milestone) {
        return { problem: 'That milestone is no longer in the plan.', said: null };
      }
      const limit = host.env.settings.buildAtOnce();
      const under = host.runtime.activeSpecs().length;
      const room = Math.max(0, limit - under);
      const wanted = milestone.ready.slice(0, room);
      let started = 0;
      let problem: string | null = null;
      for (const specPath of wanted) {
        const answer = await host.calls.build(specPath);
        if (answer.problem) {
          problem = answer.problem;
          break;
        }
        started++;
      }
      const left = milestone.ready.length - started;
      const said = [started ? `Started ${started} ${started === 1 ? 'build' : 'builds'}.` : '', left > 0 && !problem ? `${left} more ${left === 1 ? 'is' : 'are'} ready and will fit once one finishes.` : ''].filter(Boolean).join(' ');
      return { problem, said: said || null };
    },
    /** Build when ready: built now if it can be, else queued to start by itself as soon as it can. */
    async buildWhenReady(specPath: string): Promise<{ problem: string | null; queued: boolean }> {
      const answer = await host.calls.build(specPath);
      if (!answer.waits) {
        host.setQueue(host.queue.filter((queued) => queued !== specPath));
        host.changed();
        return { problem: answer.problem, queued: false };
      }
      if (!host.queue.includes(specPath)) {
        host.setQueue([...host.queue, specPath]);
      }
      host.changed();
      return { problem: null, queued: true };
    },
    /** A slice Relay writes for the owner (Request changes, Revert): saved, and built now, or as soon as it can be. */
    async buildNow(_root: string, input: SliceInput): Promise<{ problem: string | null; specPath: string | null }> {
      const saved = await host.calls.saveSlice(input, 'you');
      if (saved.problem || !saved.specPath) {
        return { problem: saved.problem ?? 'The new slice could not be saved.', specPath: null };
      }
      const started = await host.calls.buildWhenReady(saved.specPath);
      return { problem: started.problem, specPath: saved.specPath };
    },
    /** The owner opened a done slice: its dot on Home clears (stage 5, Part E). */
    seen(specPath: string): void {
      const root = host.rootOf();
      if (root && host.runtime.sliceRecords.seen(root, specPath)) {
        host.changed();
      }
    },
    /** Takes a slice out of the queue: it waits for the owner's Build again. */
    unqueue(specPath: string): void {
      host.setQueue(host.queue.filter((queued) => queued !== specPath));
      host.changed();
    },
    /** Starts what can be started from the queue, named in the log when it holds the engine. */
    drain(): Promise<void> {
      return slowTask('plan.drain', drainNow, storeTaskDeps(host.runtime.core));
    },
    /** Puts a slice back to Planned (its builder did not build it, on purpose): it waits, unbuilt, and leaves the queue. */
    async putBack(specPath: string, by = 'You'): Promise<string | null> {
      const root = host.rootOf();
      if (!root) {
        return 'Open a project folder first.';
      }
      const answer = await host.runtime.request('slice.putBack', { project: root, specPath, by });
      host.setQueue(host.queue.filter((queued) => queued !== specPath));
      host.changed();
      return answer.ok ? answer.value.problem : (answer.error.issues[0] ?? 'It could not be put back to Planned.');
    },
    /** The owner stops a slice's build: its work is kept, and building it again carries on from there. */
    async stopSlice(specPath: string, ask = false): Promise<{ problem: string | null; cancelled?: boolean }> {
      const root = host.rootOf();
      const title = root ? findSlice(host.load(root).roadmap, specPath)?.slice.title || specPath : specPath;
      if (ask && !(await host.env.confirm({ message: `Stop "${title}"?`, detail: 'Its agents stop after the step under way. Its work so far is kept in its own copy; building it again carries on from there.', action: 'Stop' }))) {
        return { problem: null, cancelled: true };
      }
      const answer = root ? await host.runtime.request('slice.stop', { project: root, specPath }) : undefined;
      host.setQueue(host.queue.filter((queued) => queued !== specPath));
      host.changed();
      return { problem: !answer ? 'Open a project folder first.' : answer.ok ? answer.value.problem : (answer.error.issues[0] ?? 'Its build could not be stopped.') };
    },
  };
}
