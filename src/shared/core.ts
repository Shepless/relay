import type { CoreView, OutsideChange } from './contracts/core';
import type { SliceNow } from './contracts/slices';

/**
 * The new core as it is said to the owner (docs/plans/relay-core.md, rules 1 and 4): THE sentences, read by
 * Settings › General, by Relay's notes in the project's chat and by a waiting slice's line. No screen words these
 * for itself.
 */

/** How long something took, in a few characters: "9 s", "2 min", "1 h 05 min". */
export function tookSaid(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 90) {
    return `${seconds} s`;
  }
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min`;
}

/** How long something has been going, in a few characters ("4 min", "1 h 12 min"). Never an estimate of what is left. */
export function lastedSaid(since: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - since) / 60_000);
  return minutes < 60 ? `${Math.max(1, minutes)} min` : `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
}

/**
 * A slice's "Now:" line as it is shown (its words are `nowSaid`'s, in src/runtime/core/sliceLog.ts): "Now:", the step
 * and what is happening in it, and how long that part has been going, which is never cut; once merged, "Merged" and
 * how long it took. `title` is the whole of it, with whole paths: the hover, and all a Board card shows of it.
 */
export function nowLine(now: SliceNow, at: number): { head: string; text: string; time: string | null; title: string } {
  if (now.done) {
    return { head: now.word, text: now.text, time: null, title: now.text };
  }
  const time = now.since !== null ? lastedSaid(now.since, at) : null;
  return { head: 'Now:', text: `${now.word} · ${now.text}`, time: time ? `· ${time}` : null, title: `${now.word} · ${now.whole}${time ? ` · ${time}` : ''}` };
}

/** How long ago, in a few characters ("just now", "14m ago", "3h ago", "2d ago"). */
const ago = (at: number, now: number): string => {
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  return minutes < 1 ? 'just now' : minutes < 60 ? `${minutes}m ago` : minutes < 60 * 24 ? `${Math.floor(minutes / 60)}h ago` : `${Math.floor(minutes / (60 * 24))}d ago`;
};

/**
 * A check that a project can be built that is under way, said as how far along it is: "Checking the project can be
 * built: running its tests, 2 min so far". The one sentence for it: a first check holds every build for as long as
 * the project's install and tests take (minutes, on a real one), and the owner is told what Relay is doing meanwhile.
 * Undefined when no check is under way.
 */
export function checkingSaid(core: CoreView | undefined | null, now: number): string | undefined {
  const doing = (core?.on || core?.switching) && core.baseline?.running ? core.baseline.doing : undefined;
  if (!doing) {
    return undefined;
  }
  const minutes = Math.floor(Math.max(0, now - doing.since) / 60_000);
  const step = doing.step === 'install' ? 'installing what it needs' : doing.step === 'test' ? 'running its tests' : doing.step === 'give' ? 'giving it what it needs' : 'making a fresh copy of it';
  return `Checking the project can be built: ${step}${minutes >= 1 ? `, ${minutes} min so far` : ''}`;
}

/**
 * A project Relay already had, being moved to the new core by itself (`switchExisting`), said as how far along it
 * is: "Relay is moving this project to its new core: checking it can be built: running its tests, 1 min so far".
 * THE sentence for it: the Project page's line, the row in Settings, and a slice that waits for it all say this.
 * Undefined when it is not being moved.
 */
export function movingSaid(core: CoreView | undefined | null, now: number): string | undefined {
  if (!core?.switching || core.on) {
    return undefined;
  }
  const checking = checkingSaid(core, now)?.replace(/^Checking the project can be built/, 'checking it can be built');
  return `Relay is moving this project to its new core${checking ? `: ${checking}` : ''}`;
}

export interface ReadySaid {
  /** `checking`: a first check is under way. `ready`: it can be built. `not_ready`: it cannot, and why. */
  state: 'checking' | 'ready' | 'not_ready';
  /** The one line: "Ready to build · checked 2h ago · installs and its 47 tests… pass in 23 s". */
  text: string;
  /** The same line in two parts, for a row with a name and a line under it: "Ready to build", and the rest. */
  head: string;
  rest: string;
  /** A check is under way now (the first, or one asked for again). */
  working: boolean;
}

/**
 * Whether a project is ready to build, in one line, from its baseline (rule 4). Undefined while the new core is off
 * for it: nothing is said then.
 */
export function readySaid(core: CoreView | undefined | null, now: number): ReadySaid | undefined {
  // (being moved to the new core by Relay itself: the one sentence for that, wherever readiness is said)
  const moving = movingSaid(core, now);
  if (moving) {
    const far = moving.split(': ').slice(1).join(': ');
    return { state: 'checking', text: moving, head: 'Moving to the new core…', rest: far ? `${far.charAt(0).toUpperCase()}${far.slice(1)}` : '', working: true };
  }
  if (!core?.on) {
    return undefined;
  }
  const { baseline } = core;
  const working = !!baseline?.running || !!core.need?.working;
  if (!baseline || baseline.state === 'none') {
    if (!working) {
      return undefined;
    }
    const far = checkingSaid(core, now)?.split(': ')[1] ?? '';
    return { state: 'checking', text: `Checking it can be built…${far ? ` ${far}` : ''}`, head: 'Checking it can be built…', rest: far ? `${far.charAt(0).toUpperCase()}${far.slice(1)}` : '', working: true };
  }
  if (baseline.state === 'failed') {
    const missing = baseline.missing.join(' ') || 'It could not be installed and tested in a fresh copy.';
    return { state: 'not_ready', text: `Not ready: ${missing}`, head: 'Not ready', rest: missing, working };
  }
  const took = baseline.tookMs !== null ? ` in ${tookSaid(baseline.tookMs)}` : '';
  const how = baseline.state === 'no_tests' ? `installs${took}; it has no tests` : `installs and its tests pass${took}`;
  const rest = [...(baseline.at !== null ? [`checked ${ago(baseline.at, now)}`] : []), how].join(' · ');
  return { state: 'ready', text: `Ready to build · ${rest}`, head: 'Ready to build', rest: `${rest.charAt(0).toUpperCase()}${rest.slice(1)}`, working };
}

/** The note Relay leaves when a project cannot be built: what is missing, and that nothing is built until it is put right. */
export function notReadyNote(core: CoreView | undefined | null): string | undefined {
  const need = core?.on ? core.need : null;
  if (!need || core?.baseline?.state !== 'failed') {
    return undefined;
  }
  return `Relay cannot build in this project yet. ${need.missing.join(' ') || 'It could not be installed and tested in a fresh copy.'} Nothing is built until that is put right; slices you start wait, and start by themselves once it is.`;
}

/** Why a slice the owner asked to build has not started, as the end of its own line ("Plan · waiting until…"), when the reason is that the project cannot be built yet. */
export function waitsToBuild(core: CoreView | undefined | null, now = Date.now()): string | undefined {
  if (!core?.on || !core.need) {
    return undefined;
  }
  return heldToBuild(core, now);
}

/**
 * The same two sentences for a slice that is already under way and that its pipeline holds for the baseline (its
 * tests could not be run in its copy, or fail on the project as it is): it waits for one of the two whatever the
 * project's need says this minute, since the baseline is being run again.
 */
export function heldToBuild(core: CoreView | undefined | null, now = Date.now()): string {
  // (while Relay is at it, what it is doing and for how long: a first check on a real project takes minutes)
  const checking = checkingSaid(core, now);
  if (checking) {
    return `waiting: ${checking.charAt(0).toLowerCase()}${checking.slice(1)}`;
  }
  return core?.baseline?.state === 'failed' ? 'waiting until the project can be built: see Relay’s note' : 'waiting until Relay has checked the project can be built';
}

/**
 * A slice asked for while Relay moves a project it already had to the new core by itself (`switchExisting`): what
 * its Build is answered, and the end of its line while it waits ("Plan · waiting: …", `waitsForSwitch`). It starts by
 * itself after.
 */
export const SWITCHING_HOLDS = 'Relay is moving this project to its new core, which takes as long as installing and testing it once in a fresh copy. This slice starts by itself when that is done.';
/** The end of a waiting slice's line, from the one sentence (`movingSaid`): "waiting: Relay is moving this project to its new core: checking it can be built: running its tests, 2 min so far". */
export function waitsForSwitch(core: CoreView | undefined | null, now = Date.now()): string {
  return `waiting: ${movingSaid(core, now) ?? 'Relay is moving this project to its new core'}`;
}

/** A list of files in a line: the first five, a file in the same folder as the one before it by its name alone, then "and 3 more". */
export function filesSaid(files: string[], shown = 5): string {
  const names = files.slice(0, shown).map((file, index) => {
    const slash = file.lastIndexOf('/');
    const before = index > 0 ? files[index - 1] : '';
    return slash >= 0 && before.slice(0, before.lastIndexOf('/') + 1) === file.slice(0, slash + 1) ? file.slice(slash + 1) : file;
  });
  return `${names.join(', ')}${files.length > shown ? ` and ${files.length - shown} more` : ''}`;
}

/** What was changed in the project folder outside Relay, as its note says it: "2 files were changed outside Relay and committed as b194f10: backend/app/x.py, y.py". */
export function outsideSaid(change: Pick<OutsideChange, 'files' | 'commit'>): string {
  const n = change.files.length;
  return `${n} file${n === 1 ? ' was' : 's were'} changed outside Relay and committed${change.commit ? ` as ${change.commit}` : ''}${n ? `: ${filesSaid(change.files)}` : ''}.`;
}

/**
 * The project's leftover `.relay/` folder held files Relay's records did not have: what its note says, from its
 * record of it (`relay_folder_kept`: the files, one to a line).
 */
export function keptSaid(action: { detail: string | null }): string {
  const files = (action.detail ?? '').split('\n').filter(Boolean);
  const n = files.length;
  return `Relay removed its old .relay folder from the project. ${n} file${n === 1 ? '' : 's'} in it ${n === 1 ? 'was' : 'were'} not in Relay's records: ${n === 1 ? 'it is' : 'they are'} kept there, under "kept from the project": ${filesSaid(files)}.`;
}

/**
 * What Relay did to put the project folder right, as its note says it, from its record of it (`folder_put_right`:
 * each thing done as a sentence, and where the files as they were found are kept).
 */
export function putRightSaid(action: { text: string; detail: string | null }): string {
  const did = action.text.trim().replace(/\.$/, '');
  return `Relay put the project folder right before merging. ${did}.${action.detail ? ` ${action.detail.trim().replace(/\.$/, '')}.` : ''}`;
}
