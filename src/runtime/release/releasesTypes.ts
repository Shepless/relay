import type { CommandRunner } from '../commands/CommandRunner';
import type { GitRunner } from '../git/Git';
import type { RoadmapMilestone } from '../slices/Milestones';
import type { ProjectState } from '../store/ProjectState';
import type { RuntimeLog, StoreCore } from '../store/StoreCore';
import type { NoteSlice } from './notes';
import type { ReleaseRecipe, SavedRecipe } from './recipe';

export type ReleaseState = 'ready' | 'releasing' | 'released' | 'failed';

/** A milestone's release, as the store keeps it: one for each milestone, made when its last slice is merged. */
export interface ReleaseRecord {
  id: string;
  project: string;
  milestone: string;
  title: string;
  state: ReleaseState;
  /** The version it would be, or was: known ahead for a tagged release; for a command's, read once it has run. */
  version: string | null;
  notes: string;
  /** What the recipe will run, in one plain line. */
  runs: string;
  /** The owner said "Not yet": it stays ready, quietly, on the milestone's page. */
  notYet: boolean;
  /** The slices it holds (their plans' paths): a slice merged into the milestone after a release makes a new one ready. */
  slices: string[];
  /** A release that failed: the end of what it printed, what Lead found in plain words, whether it is safe to try again, and what was already done. */
  output: string | null;
  found: string | null;
  safe: boolean | null;
  already: string | null;
  commit: string | null;
  createdAt: number;
  updatedAt: number;
  releasedAt: number | null;
}

export interface ReleasesDeps {
  core: StoreCore;
  state: ProjectState;
  git: GitRunner;
  /** Runs the release command in the project's folder, and gives back the end of what it printed. */
  commands: CommandRunner;
  log: RuntimeLog;
  /** The project's roadmap, as its files say it now. */
  roadmap(project: string): RoadmapMilestone[] | undefined;
  /** A milestone's short tag ("M5"). */
  tagOf(project: string, ids: string[]): Map<string, string>;
  /** A merged slice, as the notes need it; undefined while it is not merged. */
  slice(project: string, specPath: string): NoteSlice | undefined;
  /** The owner chose "Release by itself" for this project (off unless they did). */
  byItself(project: string): boolean;
  /** An agent (Lead) reads a failed release's output, in a chat of Relay's own that only looks: its reply. */
  ask?(project: string, text: string): Promise<string | undefined>;
  /** Told when Relay released by itself, or could not: said afterwards, as a note in the project's chat. */
  said?(project: string, id: string, text: string): void;
}

/** What the methods that leave `Releases` (`releaseRun.ts`) reach. */
export interface ReleasesHost {
  readonly deps: ReleasesDeps;
  recipe(project: string): SavedRecipe | undefined;
  get(project: string, milestone: string): ReleaseRecord | undefined;
  set(record: ReleaseRecord, fields: Partial<Pick<ReleaseRecord, 'state' | 'version' | 'notes' | 'runs' | 'notYet' | 'output' | 'found' | 'safe' | 'already' | 'commit' | 'releasedAt'>>): ReleaseRecord;
  inLine<T>(project: string, work: () => Promise<T>): Promise<T>;
  standing(project: string, record: ReleaseRecord, saved: ReleaseRecipe): Promise<ReleaseRecord>;
  dropWaiting(record: ReleaseRecord | undefined): void;
  unmerged(project: string, milestone: string): string[];
}
