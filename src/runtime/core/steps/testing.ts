import { oversized, rulesOf } from '../../checks/fileSizes';
import { afterTestsFailed, flakyNote, goOf, planOf, triesOf, type LogData, type LogEvent } from '../sliceLog';
import type { At, PipelineHost } from '../pipelineTypes';
import { declinedSaid } from './builderStart';
import { briefSummary, holdBlockedBuilder } from './building';

/**
 * The testing step of the pipeline (`Pipeline.once`, in Testing): the project's tests run on its copy, the files it
 * left too big folded in, and what follows a pass, a failure, or a run that could not start.
 */
export async function testing(host: PipelineHost, at: At): Promise<boolean> {
  const { checks, changes, newCore } = host.deps;
  const { events, project, run } = at;
  const plan = planOf(events);
  if (!at.copy) {
    return host.holdToRetry(at, 'Its copy of the project is not there to test.');
  }
  const stamp = (await changes.snapshot(at.copy.path, { runId: run.id })) ?? '';
  const lastTest = plan.filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged).at(-1);
  const entered = events.filter((event): event is LogEvent<'state'> => event.kind === 'state' && event.data.to === 'testing').at(-1) as LogEvent<'state'>;
  // (run again on the same files, its builder having changed nothing: once, to tell a flaky test from a real failure, `building`)
  const rerun = entered.data.why === 'rerun';
  // (already run on exactly these files and passed: not run twice)
  const passed = lastTest && (lastTest.data.exit === 0 || lastTest.data.none) && lastTest.data.stamp === stamp;
  if (!passed && lastTest && lastTest.seq > entered.seq && !lastTest.data.cannotStart && lastTest.data.stamp === stamp) {
    // (it failed in this stay, and what followed was cut short: decided again from the same run)
    return rerun ? rerunFailed(host, at) : testsFailed(host, at, lastTest);
  }
  if (!passed) {
    // Its packages are made to fit its files first, by Relay (a slice that added a dependency, a copy brought up to
    // date on main): the tests never depend on whether an agent remembered to install
    const packages = await newCore.ensureInstalled(project, at.copy.path);
    if (host.stopped || host.deps.sessions.closing) {
      return false;
    }
    if (packages.failed) {
      // (the install its own files ask for does not go through: said as a failed run, with the output, like any other)
      return testsFailed(host, at, host.add(at, 'test', { command: packages.failed.command, exit: 1, stamp, tail: packages.failed.output.slice(-4000) }));
    }
    if (packages.changed) {
      host.add(at, 'note', { text: `packages changed: ${packages.how === 'installed' ? `installed in ${(packages.ms / 1000).toFixed(1)} s` : `${packages.how} in ${(packages.ms / 1000).toFixed(1)} s`}` });
    }
    const command = newCore.testCommand(project);
    // (files left too big fail like a test, in the same run's event: `fileSizes`)
    const sizes = await sizesOf(host, at);
    if (!command || command === 'none') {
      if (sizes.length) {
        return testsFailed(host, at, host.add(at, 'test', withSizes({ command: 'file size', exit: 0, stamp }, sizes)));
      }
      host.add(at, 'test', { command: '', exit: 0, stamp, none: true });
    } else {
      const copyPath = at.copy.path;
      // (in a test slot: at most N of Relay's test runs at once on this computer, `TestSlots`)
      const ran = await host.inTestSlot(run.id, () => checks.run({ runId: run.id, cwd: copyPath, askSessionId: run.coordinatorSessionId, project, find: false }));
      // (Relay is quitting: its command was cut short, which says nothing of the slice)
      if (host.stopped || host.deps.sessions.closing) {
        return false;
      }
      host.at('tests_ran', at.sliceId);
      if (ran.kind === 'none') {
        if (sizes.length) {
          return testsFailed(host, at, host.add(at, 'test', withSizes({ command: 'file size', exit: 0, stamp }, sizes)));
        }
        host.add(at, 'test', { command, exit: 0, stamp, none: true });
      } else if (ran.kind !== 'ran') {
        return ran.kind === 'refused' ? host.askOwner(at, `Relay is not allowed to run this project's tests (\`${command}\`), so "${at.begun.data.title}" cannot be proven. Allow the tests in Settings, then try it again; or stop it.`, ['Tried to run the tests: not allowed.']) : host.holdToRetry(at, 'Relay could not take stock of the files in its copy to test them.');
      } else {
        const check = ran.check;
        let testedBase: string | undefined;
        if (check.state === 'passed') {
          const main = await newCore.mainOf(project);
          const mergeBase = main ? await host.deps.git.run(copyPath, ['merge-base', `refs/heads/${main}`, 'HEAD']) : undefined;
          if (host.stopped || host.deps.sessions.closing) {
            return false;
          }
          testedBase = (mergeBase?.code === 0 ? mergeBase.stdout.trim() : '') || at.begun.data.base || at.copy.baseCommit;
        }
        // (what failed is found in the whole output, not its end: the failing tests by name, where each failed, and the file of all of it)
        const data: LogData['test'] = { command: check.command, exit: check.exitCode ?? null, stamp: check.treeStamp || stamp, ...(testedBase ? { base: testedBase } : {}), ...(rerun ? { rerun: true } : {}), ...(check.state === 'not_started' ? { cannotStart: true } : {}), passed: check.passCount, failed: check.failCount, ...(check.state === 'passed' ? {} : { tail: ran.report, ...(ran.failures.length ? { failures: ran.failures.slice(0, 50) } : {}), ...(ran.output ? { output: ran.output } : {}) }) };
        const test = host.add(at, 'test', check.state === 'not_started' ? data : withSizes(data, sizes));
        if (check.state === 'not_started') {
          // The command never ran the tests: the recipe's fault, not the slice's (rule 4). Never looked for again from here
          void newCore.runBaseline(project).catch(() => undefined);
          const cannot = goOf(at.events.concat(at.events.includes(test) ? [] : [test])).filter((event) => event.kind === 'test' && event.data.cannotStart).length;
          if (host.exempt(at)) {
            // (the slice made to fix the set-up is never held for it: its builder is given it, 3 tries in all, then the owner is asked)
            if (cannot < 3) {
              host.add(at, 'state', { to: 'building', why: 'tests' });
              return true;
            }
            return host.askOwner(at, `"${at.begun.data.title}" is the slice that puts the project's set-up right, but the project's tests still cannot start in its copy after ${cannot} tries (\`${check.command}\`). Try it again, or stop it?`, [`Ran \`${check.command}\` ${cannot} times; it could not start.`]);
          }
          // (held for the baseline, released when it passes, and still the command cannot start in its copy: not held for ever.
          // After 3 tries the owner is asked, with what each button does)
          if (cannot >= BASELINE_TRIES) {
            return host.askOwner(
              at,
              `The project's tests could not start in "${at.begun.data.title}"'s copy, ${cannot} times (\`${check.command}\`), though they start on the project itself. Let Lead look at it, or stop this slice?`,
              [`Ran \`${check.command}\` in its copy ${cannot} times; it could not start.`, 'Checked the project itself each time in between: its tests start there.'],
              { again: 'replan', label: 'Let Lead look at it' },
            );
          }
          return host.holdForBaseline(at, `The project's tests could not be run in its copy: \`${check.command}\` could not start.`);
        }
        if (check.state !== 'passed' || test.data.exit !== 0) {
          return rerun ? rerunFailed(host, at) : testsFailed(host, at, test);
        }
        if (rerun) {
          // (they failed before on exactly these files, and pass now: a flaky test, named in the slice's list; it carries on)
          const before = plan.filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged && event.data.exit !== 0 && event.seq < test.seq).at(-1);
          host.add(at, 'note', { text: flakyNote(before?.data.failures ?? []) });
        }
      }
    }
  }
  // Passed. After the small fixes of an approval there is no second check: it is approved
  const round = plan.filter((event): event is LogEvent<'round'> => event.kind === 'round').at(-1);
  host.add(at, 'state', { to: 'checking' });
  if (round?.data.outcome === 'fixes') {
    host.add(at, 'approved', { why: 'fixes_made' });
  }
  return true;
}

/** What is wrong with the sizes of the files its copy changed (`fileSizes`); nothing when its diff cannot be had. */
async function sizesOf(host: PipelineHost, at: At): Promise<string[]> {
  const diff = at.copy && host.deps.worktrees ? await host.deps.worktrees.diff(at.copy.id) : undefined;
  if (!at.copy || !diff?.ok) {
    return [];
  }
  return oversized({ cwd: at.copy.path, files: diff.value, rules: rulesOf(at.project, at.copy.path) });
}

/** The tests run again on the same files failed again: not a flaky test. When the rerun followed a builder `reported_failed` report, hold immediately with its explanation; otherwise send back to the builder by name once more. */
export function rerunFailed(host: PipelineHost, at: At): boolean | Promise<boolean> {
  const plan = planOf(host.log.of(at.sliceId));
  const lastBuild = plan.filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'build').at(-1);
  if (lastBuild?.data.why === 'reported_failed' && !plan.some((event) => event.kind === 'agent_started' && event.data.role === 'build' && event.seq > lastBuild.seq)) {
    return holdBlockedBuilder(host, at, 'tests', {
      said: briefSummary(declinedSaid(host, lastBuild.data.taskId)),
      fromMerge: false,
      rerunFailed: true,
      emitNote: false,
    });
  }
  host.add(at, 'state', { to: 'building', why: 'tests' });
  return true;
}

/** The tests failed on what the builder left. The baseline is asked first whether main fails too; then the builder, 3 tries in all; then one question. */
export async function testsFailed(host: PipelineHost, at: At, test: LogEvent<'test'>): Promise<boolean> {
  // (the slice made to fix a failing baseline is never held for that same baseline: its failure goes back to its builder)
  if (!host.exempt(at) && await recipeAtFault(host, at.project)) {
    return host.stopped ? false : host.holdForBaseline(at, 'The project\'s tests fail on the project as it is, before this slice.');
  }
  if (host.stopped) {
    return false;
  }
  const tries = triesOf(at.events.concat(at.events.includes(test) ? [] : [test]));
  if (afterTestsFailed(tries) === 'builder') {
    host.add(at, 'state', { to: 'building', why: 'tests' });
    return true;
  }
  return host.askOwner(at, `"${at.begun.data.title}" is built, but the project's tests still fail on it after ${tries.testsFailed} tries by ${at.begun.data.builder}, and they pass on the project without it. Try it again, or stop it?`, [`Ran the tests ${tries.testsFailed} times, and gave ${at.begun.data.builder} the output each time.`, 'Ran the tests on the project without this slice: they pass.']);
}

/**
 * Whether a failure is the recipe's and not a slice's: the baseline does not pass on main as it is now. A baseline
 * proven on main's current commit says it is the slice's; one from an older commit is run again first.
 */
export async function recipeAtFault(host: PipelineHost, project: string): Promise<boolean> {
  const { newCore, git } = host.deps;
  if (!newCore.passing(project)) {
    return true;
  }
  const main = await newCore.mainOf(project);
  const head = main ? (await git.run(project, ['rev-parse', '-q', '--verify', `refs/heads/${main}^{commit}`])).stdout.trim() : '';
  if (!head || newCore.baselineOf(project)?.commit === head.slice(0, 7)) {
    return false;
  }
  await newCore.runBaseline(project).catch(() => undefined);
  return !host.stopped && !newCore.passing(project);
}

/** Times the test command may fail to start in a slice's copy, while it starts on the project, before Relay asks. */
const BASELINE_TRIES = 3;

/** A run of the tests with the files left too big folded in: it fails, and each file is named among what failed. */
const withSizes = (data: LogData['test'], sizes: string[]): LogData['test'] =>
  sizes.length
    ? { ...data, exit: data.exit === 0 ? 1 : data.exit, failed: (data.failed ?? 0) + sizes.length, failures: [...(data.failures ?? []), ...sizes.map((line) => line.replace(/ has \d+ lines.*$/, ''))], tail: [data.tail, sizes.join('\n')].filter(Boolean).join('\n\n') }
    : data;
