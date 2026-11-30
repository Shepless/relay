import { readySaid } from '../shared/core';
import { neverSwitched, switchExistingOn } from '../runtime/core/NewCore';
import type { Runtime } from '../runtime/Runtime';
import type { MoveResult } from './PlanStore';

/** What became of a project when Relay looked at switching it to the new core by itself. */
export type SwitchOutcome =
  /** `SWITCH_EXISTING` is false: nothing is done. */
  | 'off'
  /** One of `NEVER_SWITCH`: never by itself. */
  | 'never'
  /** The new core is on for it already, or this was decided at an earlier start (either way): asked once only. */
  | 'decided'
  /** Relay is closing: nothing was decided, and it is looked at again at the next start. */
  | 'closing'
  | 'switched'
  /** Its baseline did not pass, or its plan read differently in the store: it stays as it is, and a note says why. */
  | 'refused';

export interface SwitchDeps {
  runtime: Runtime;
  root: string;
  /** Moves the project's plan into Relay's store, only when the store then reads exactly as its files do (`PlanStore.move`). */
  move(): MoveResult;
  /** Puts the plan back as files, when the switch could not be finished after the move. */
  back(): void;
  /** The agent in charge, whose chat Relay's note is left in. */
  lead(): string | undefined;
  log: { info(event: string, facts?: Record<string, unknown>): void; warn(event: string, facts?: Record<string, unknown>): void };
  /** The plan changed: the screens read it again. */
  changed?(): void;
  /** Whether projects are switched by themselves at all: `SWITCH_EXISTING`, unless a test says. */
  enabled?: boolean;
  /** How often it looks again while a slice of the project is being built (a minute). */
  everyMs?: number;
  /** Relay is closing. */
  closing?(): boolean;
}

const DECIDED = 'core.switch:';
const IN_FLIGHT = new Set(['building', 'checking', 'reviewing', 'awaiting', 'merging']);
const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

/**
 * Whether a slice of the project is in flight: between Building and Merged, or its job still under way. The one rule
 * for when the new core may not be switched (here, waited for; by Lead's `project_setting_set`, refused).
 */
export function sliceInFlight(runtime: Runtime, root: string): boolean {
  return runtime.sliceRecords.list(root).some((record) => IN_FLIGHT.has(record.state)) || runtime.activeSpecs().some((entry) => runtime.journal.getSession(entry.sessionId)?.cwd === root);
}

/**
 * A project Relay already has is switched to the new core by itself (the owner, 2026-11-29; docs/plans/relay-core.md,
 * "How it is built"): at engine start, once, and only when it is proven safe to.
 *
 * - Never while `SWITCH_EXISTING` is false, never for a project of `NEVER_SWITCH`, never twice: what was decided is
 *   kept, so a project the owner turns back off in Settings stays off.
 * - Slices already being built are left to finish as they were started: it waits until no slice of the project is
 *   between Building and Merged, looking every minute. Nothing new is started meanwhile (`NewCore.switching`): a
 *   slice asked for, or waiting in the queue, starts by itself once the project is switched, on the new core.
 * - Its baseline is run first, with the flag still off (a failed one stops nothing that way). Then its plan is moved
 *   into the store, which happens only when the store reads exactly as the files do. Both pass: the new core is
 *   turned on. Either does not: nothing is switched, and the project builds as before.
 * - Either way a note of Relay's in the project's chat says what happened, in plain words, with no buttons.
 */
export async function switchExisting(deps: SwitchDeps): Promise<SwitchOutcome> {
  const { runtime, root, log } = deps;
  if (!(deps.enabled ?? switchExistingOn())) {
    return 'off';
  }
  if (neverSwitched(root)) {
    log.info('core.switch_never', { project: root });
    return 'never';
  }
  if (runtime.newCore.on(root) || runtime.projectState.get(DECIDED + root)) {
    return 'decided';
  }
  // From here to what is decided, nothing new is started in the project (`NewCore.switching`): what is in flight
  // finishes as it was started, and what is asked for meanwhile waits in the queue
  runtime.newCore.setSwitching(root, true);
  deps.changed?.();
  try {
    return await decide(deps);
  } finally {
    runtime.newCore.setSwitching(root, false);
    deps.changed?.();
  }
}

async function decide(deps: SwitchDeps): Promise<SwitchOutcome> {
  const { runtime, root, log } = deps;
  const closing = () => deps.closing?.() === true;
  const inFlight = () => sliceInFlight(runtime, root);
  let baseline: Awaited<ReturnType<Runtime['newCore']['runBaseline']>> | undefined;
  for (;;) {
    // Slices in flight on the old path finish on the old path
    if (inFlight()) {
      log.info('core.switch_waits', { project: root });
    }
    while (inFlight()) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, deps.everyMs ?? 60_000);
        timer.unref?.();
      });
      if (closing()) {
        return 'closing';
      }
    }
    // (turned on by the owner while it waited: theirs to decide, and decided)
    if (runtime.newCore.on(root)) {
      return 'decided';
    }
    // 1. Can it be installed and tested in a fresh copy? Asked with the flag off: nothing is held up by the answer
    baseline = await runtime.newCore.runBaseline(root).catch(() => undefined);
    if (closing()) {
      return 'closing';
    }
    // (a slice was started while the baseline ran: it is left to finish first, and the project is then looked at afresh)
    if (!inFlight()) {
      break;
    }
  }
  const say = (id: string, text: string): void => {
    try {
      if (runtime.projectChats.post(root, { id, text, actions: [] }, deps.lead())) {
        runtime.projectChats.settle(root, id, { state: 'done' });
      }
    } catch {
      // (no chat can be made for it yet: it is in the log)
    }
  };
  const refused = (why: string, text: string): SwitchOutcome => {
    runtime.projectState.set(DECIDED + root, { state: 'refused', why, at: Date.now() });
    log.info('core.switch_refused', { project: root, why });
    say(`core-not-switched:${why}`, text);
    return 'refused';
  };
  if (!baseline || (baseline.state !== 'passed' && baseline.state !== 'no_tests')) {
    const missing = baseline?.missing.join(' ') || 'It could not be installed and tested in a fresh copy.';
    return refused('baseline', `Relay did not switch this project to its new core, because it could not install and test it in a fresh copy of it. ${missing} Nothing was changed: it is built and merged as before. Once that is put right you can turn the new core on in Settings.`);
  }
  // 2. Does its plan read the same from Relay's store as from its files? `move` switches the plan only when it does
  let moved: MoveResult;
  try {
    moved = deps.move();
  } catch (error) {
    log.warn('core.switch_move_failed', { project: root, message: error instanceof Error ? error.message : String(error) });
    return refused('plan', 'Relay did not switch this project to its new core, because its plan could not be moved into Relay\'s store. Nothing was changed: it keeps its plan files, and is built and merged as before.');
  }
  if (moved.state === 'refused') {
    const n = moved.differences.length;
    return refused('plan', `Relay did not switch this project to its new core, because its plan reads differently from Relay's store than from its files (${n} difference${n === 1 ? '' : 's'}). Nothing was changed: it keeps its plan files, and is built and merged as before.`);
  }
  // 3. Both pass: the new core is on for it from here
  try {
    await runtime.newCore.set(root, true);
  } catch (error) {
    log.warn('core.switch_failed', { project: root, message: error instanceof Error ? error.message : String(error) });
    if (moved.state === 'moved') {
      deps.back();
    }
    return refused('switch', 'Relay did not switch this project to its new core: it could not be turned on. Nothing was changed: it is built and merged as before.');
  }
  runtime.projectState.set(DECIDED + root, { state: 'switched', at: Date.now() });
  log.info('core.switched', { project: root, plan: moved.state });
  // ("checked just now": by the clock the baseline's own time was taken with)
  const ready = readySaid({ on: true, main: null, baseline, need: null, outside: [] }, baseline.at ?? Date.now());
  say('core-switched', `Relay switched this project to its new core: it builds and merges every slice in copies of its own. ${ready ? `${ready.head}: ${lowerFirst(ready.rest)}. ` : ''}You can turn it off in Settings.`);
  return 'switched';
}
