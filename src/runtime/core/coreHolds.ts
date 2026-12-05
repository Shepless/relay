import type { CoreView } from '../../shared/contracts/core';
import { EXEMPT, FLAG, real, ruled, type Flag, type NewCoreHost } from './newCoreTypes';

// ---- Holds: why nothing builds yet, the project's main branch, and what the screens are told -------

/**
 * The project's main branch: the one its folder is kept on, and every slice is merged into. Decided once, when
 * the new core is first used on the project, and kept: the branch checked out then (where everything merged so
 * far went); with no branch checked out, the one the remote calls its head, else `main`, else `master`.
 */
export async function mainOf(core: NewCoreHost, project: string): Promise<string | undefined> {
  const key = real(project);
  const flag = core.flags.get(key);
  if (flag?.main) {
    return flag.main;
  }
  const { git } = core.deps;
  const said = async (args: string[]) => ((result) => (result.code === 0 ? result.stdout.trim() : ''))(await git.run(key, args));
  const has = async (name: string) => !!name && !!(await said(['rev-parse', '-q', '--verify', `refs/heads/${name}`]));
  let main = await said(['symbolic-ref', '-q', '--short', 'HEAD']);
  if (!main) {
    const remote = (await said(['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'])).replace(/^origin\//, '');
    main = (await has(remote)) ? remote : (await has('main')) ? 'main' : (await has('master')) ? 'master' : '';
  }
  if (!main) {
    return undefined;
  }
  const next: Flag = { ...(flag ?? { on: false }), main };
  core.flags.set(key, next);
  core.deps.state.set(FLAG + key, next);
  return main;
}

/**
 * Why a slice of the project does not start, in plain words, or undefined when it may: no baseline, no builds.
 * Asked wherever a build is started. A slice made to fix the baseline is let through (`exempt`).
 */
export function holds(core: NewCoreHost, project: string, specPath?: string): string | undefined {
  if (!core.on(project)) {
    return undefined;
  }
  const baseline = core.baselineOf(project);
  if (baseline?.state === 'passed' || baseline?.state === 'no_tests') {
    // (the test command the owner names in the rules is used at once: one edited since the baseline ran is proved
    // again before anything is built with it, not up to an hour later, when the next look finds the baseline due)
    return baseline.recipe && (ruled(real(project), baseline.recipe).test ?? null) !== (baseline.recipe.test ?? null) ? checkAgain(core, project) : undefined;
  }
  if (specPath && (core.deps.state.get<string[]>(EXEMPT + real(project)) ?? []).includes(specPath.replace(/\\/g, '/'))) {
    return undefined;
  }
  if ((!baseline || baseline.state === 'none') && core.adding(project)) {
    return 'Relay is still adding this project: it is checked once you have said "Add". Slices start once that has passed.';
  }
  if (!baseline || baseline.state === 'none') {
    // (asked before it was ever run: it is started now)
    void core.runBaseline(project).catch(() => undefined);
    return 'Relay is still checking that this project can be installed and tested in a fresh copy of it. Slices start once that has passed.';
  }
  return `Nothing is built in this project until it can be installed and tested in a fresh copy of it. ${baseline.missing.join(' ')}`.trim();
}

/** Starts the baseline again (once: one under way is waited for) and says why nothing is built meanwhile. */
export function checkAgain(core: NewCoreHost, project: string): string {
  void core.runBaseline(project).catch(() => undefined);
  return 'Relay is checking this project again with the test command now named in its rules. Slices start once that has passed.';
}

/** Whether the project's last baseline passed (its tests pass, or it installs and has none). */
export function passing(core: NewCoreHost, project: string): boolean {
  const state = core.baselineOf(project)?.state;
  return state === 'passed' || state === 'no_tests';
}

/** Whether this slice is one let build while the baseline fails (`exempt`): its own failures are its own, never the baseline's. */
export function isExempt(core: NewCoreHost, project: string, specPath: string): boolean {
  return (core.deps.state.get<string[]>(EXEMPT + real(project)) ?? []).includes(specPath.replace(/\\/g, '/'));
}

/** Lets one slice build while the baseline fails: the slice that is to put it right. */
export function exempt(core: NewCoreHost, project: string, specPath: string): void {
  const key = EXEMPT + real(project);
  core.deps.state.set(key, [...new Set([...(core.deps.state.get<string[]>(key) ?? []), specPath.replace(/\\/g, '/')])]);
}

/** The new core as a screen is told of it (the plan's `core`); undefined when it is off for the project. */
export function view(core: NewCoreHost, project: string): CoreView | undefined {
  const key = real(project);
  if (!core.on(key)) {
    return undefined;
  }
  const baseline = core.baselineOf(key) ?? null;
  const working = core.running.has(key);
  const outside = (core.deps.activity()?.list(key, 500) ?? [])
    .filter((action) => action.kind === 'outside_changes')
    .slice(0, 5)
    .map((action) => ({ at: action.at, text: action.text, files: (action.detail ?? '').split('\n').filter(Boolean), commit: action.ref }));
  const need: CoreView['need'] =
    !baseline || baseline.state === 'none'
      ? { kind: 'set-up', text: 'Relay is checking that this project can be installed and tested in a fresh copy of it. Slices start once that has passed.', missing: [], output: null, working }
      : baseline.state === 'failed'
        ? { kind: 'set-up', text: 'Nothing is built in this project until it can be installed and tested in a fresh copy of it.', missing: baseline.missing, output: baseline.tail, working }
        : null;
  return { on: true, main: core.flags.get(key)?.main ?? null, baseline, need, outside };
}
