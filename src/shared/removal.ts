/**
 * Removing a project from Relay (the owner, 2026-11-30, docs/design/mockups/question-cards.html, B): what is asked
 * before, and what is said after. The engine reads the project (`removalOf` in src/app/engine/removal.ts) and does it
 * (`takeOut`); the drawer shows what it read, and the line after is said here, once.
 */

/** What becomes of a slice's unfinished work: saved with Relay's data to come back, the finished merged first, or thrown away. */
export type RemoveWork = 'later' | 'merge' | 'discard';
/** Relay's own data for the project: kept (adding the folder again brings it all back), or deleted. */
export type RemoveData = 'keep' | 'delete';

/** A slice whose work is not in the project yet. */
export interface Unfinished {
  specPath: string;
  /** "M1 · 19". */
  where: string;
  title: string;
  /** Being built, tested or checked; built and passed its check, not merged yet; or stopped (by the owner, or failed) with its work kept. */
  kind: 'building' | 'built' | 'stopped';
}

/** A project as the removal drawer shows it. Sizes are in bytes. */
export interface RemovalView {
  name: string;
  folder: string;
  /** The branch the project's folder has checked out, where what is merged is. */
  branch: string;
  /** Where Relay keeps its data for the project ("~/.relay/projects/d494e1f757c4"). */
  kept: string;
  milestones: number;
  slices: number;
  /** Slices merged: on the project's main branch. */
  merged: number;
  chats: number;
  knowledge: number;
  backups: number;
  unfinished: Unfinished[];
  sizes: { store: number; records: number; backups: number; logs: number; copies: number; data: number; total: number };
}

/** "241 MB", "6.8 MB", "0 KB": a size as the drawer says it. */
export function sizeSaid(bytes: number): string {
  if (bytes >= 1024 ** 3) {
    return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  }
  if (bytes >= 1024 ** 2) {
    const mb = bytes / 1024 ** 2;
    return `${mb >= 10 ? Math.round(mb) : mb.toFixed(1)} MB`;
  }
  return `${Math.round(bytes / 1024)} KB`;
}

/** What was done, as one line afterwards: what became of the unfinished work, then of the project, its folder and its data. */
export function removedSaid(view: Pick<RemovalView, 'name' | 'kept' | 'unfinished' | 'sizes'>, work: RemoveWork, data: RemoveData, merged: string[]): string {
  const tags = (list: string[]) => (list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list.at(-1)}` : (list[0] ?? ''));
  const unfinished = view.unfinished.map((one) => one.where);
  const left = view.unfinished.filter((one) => !merged.includes(one.where)).map((one) => one.where);
  const first = !unfinished.length
    ? ''
    : work === 'later' && data === 'keep'
      ? `The work of ${tags(unfinished)} was kept for later. `
      : `${merged.length ? `${tags(merged)} ${merged.length === 1 ? 'was' : 'were'} merged first. ` : ''}${left.length ? `The work of ${tags(left)} was discarded; ${left.length === 1 ? 'it is' : 'they are'} back in Planned. ` : ''}`;
  const nothing = merged.length ? 'Nothing else' : 'Nothing';
  return data === 'keep'
    ? `${first}${view.name} was removed from Relay. ${nothing} in its folder’s files changed. Relay kept its data (${sizeSaid(view.sizes.data)}) in ${view.kept} and removed its build copies (${sizeSaid(view.sizes.copies)}). The project menu can add it again.`
    : `${first}${view.name} was removed from Relay, and Relay’s data for it was deleted (${sizeSaid(view.sizes.total)} freed). ${nothing} in its folder’s files changed.`;
}
