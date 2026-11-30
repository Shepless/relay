/**
 * What Relay changed for the agent in charge (Lead) through one of its tools, said as ONE line in the chat where it
 * was asked (docs/how-relay-works.md, "One rule for each fact"). Every such tool says what it did from here and from
 * nowhere else; the line is kept as a `relay_changed` notice of the reply under way (`Runtime.saidChanged`).
 */
export const CHANGED_NOTICE = 'relay_changed';

export type RelayChange =
  /** How the product runs (`run.json`), saved; `proved` when it was then started with the new commands. */
  | { kind: 'run_recipe'; fields: string[]; proved?: 'started' | 'put_back' }
  /** How it is built and tested, saved after its baseline passed with it; or put back when it did not. */
  | { kind: 'build_recipe'; fields: string[]; passed: boolean; tookMs?: number }
  | { kind: 'slice_stopped'; title: string; queued: boolean }
  | { kind: 'slice_revert'; title: string }
  | { kind: 'setting'; label: string; value: string; agent?: string }
  /** A card put to the owner, and what came of their answer. */
  | { kind: 'restore_asked'; project: string; at: string }
  | { kind: 'restored'; project: string; at: string; problem: string | null }
  | { kind: 'restore_kept'; project: string }
  | { kind: 'release_asked'; what: string }
  | { kind: 'released'; what: string; problem: string | null }
  | { kind: 'release_not_yet'; what: string };

const listed = (fields: string[]) => (fields.length > 2 ? `${fields.slice(0, -1).join(', ')} and ${fields.at(-1)}` : fields.join(' and '));
const seconds = (ms: number | undefined) => (ms === undefined ? '' : ` in ${Math.max(1, Math.round(ms / 1000))} s`);

/** The one line. */
export function changeSaid(change: RelayChange): string {
  switch (change.kind) {
    case 'run_recipe':
      return change.proved === 'put_back'
        ? `Lead changed how the product runs (${listed(change.fields)}), but it did not start with that, so Relay put the previous way back.`
        : `Lead changed how the product runs: ${listed(change.fields)}.${change.proved === 'started' ? ' It started with the new commands.' : ''}`;
    case 'build_recipe':
      return change.passed
        ? `Lead changed how the project is built and tested (${listed(change.fields)}); it installs and its tests pass with that${seconds(change.tookMs)}.`
        : `Lead tried a new way to build and test the project (${listed(change.fields)}); it did not pass, so Relay kept the previous one.`;
    case 'slice_stopped':
      return change.queued ? `Lead took "${change.title}" out of the queue.` : `Lead stopped "${change.title}". Its work so far is kept.`;
    case 'slice_revert':
      return `Lead started "Revert ${change.title}": it takes what that slice added back out, through the usual build, tests and check.`;
    case 'setting':
      return `Lead set ${change.agent ? `${change.agent}'s ${change.label} for this project` : change.label} to ${change.value}.`;
    case 'restore_asked':
      return `Lead asked you whether to restore ${change.project}'s data to the backup of ${change.at}.`;
    case 'restored':
      return change.problem ? `Restoring ${change.project}'s data to the backup of ${change.at} did not finish: ${change.problem}` : `${change.project}'s data is restored to the backup of ${change.at}. Your data as it was just before is backed up too.`;
    case 'restore_kept':
      return `${change.project}'s data is kept as it is.`;
    case 'release_asked':
      return `Lead asked you whether to release ${change.what}.`;
    case 'released':
      return change.problem ? `Releasing ${change.what} did not go through: ${change.problem}` : `${change.what} is released.`;
    case 'release_not_yet':
      return `${change.what} is not released yet, as you said.`;
  }
}
