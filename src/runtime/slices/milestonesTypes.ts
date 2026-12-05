import type { Failure, OutcomeReview } from '../../shared/contracts/slices';
import type { CheckOutcome } from '../checks/Checks';
import type { GitActivity } from '../git/GitActivity';
import type { GitRunner } from '../git/Git';
import type { RuntimeLog, StoreCore } from '../store/StoreCore';
import type { Worktrees } from '../worktrees/Worktrees';
import type { MilestoneState, RoadmapMilestone } from './Milestones';
import type { SliceRecords } from './SliceRecords';

/** The engine's one record of a milestone: its branch, where it is merged when its slices are done, and how that went. */
export interface MilestoneRecord {
  id: string;
  project: string;
  key: string;
  title: string;
  branch: string;
  /** The user's branch it was cut from, and is merged into. */
  baseBranch: string | null;
  worktreeId: string | null;
  state: MilestoneState;
  reason: string | null;
  mergeCommit: string | null;
  mergedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface MilestonesDeps {
  core: StoreCore;
  git: GitRunner;
  log: RuntimeLog;
  worktrees: () => Worktrees | undefined;
  slices: () => SliceRecords;
  activity: () => GitActivity;
  /** The project's roadmap, as its files say it now. Undefined: the project has none Relay can read. */
  roadmap(project: string): RoadmapMilestone[] | undefined;
  /** Runs the project's tests in a folder, on behalf of a job (see Checks.run). */
  check(input: { runId: string; cwd: string; project: string }): Promise<CheckOutcome>;
  /**
   * The one line everything that goes into the owner's project waits in (a slice's or a chat's work, a milestone): a
   * milestone is brought up to date, tested and merged in its turn, so nothing goes in on a combination never tested.
   */
  inLine?<T>(work: () => Promise<T>): Promise<T>;
  /** A finished milestone is merged by itself (the default). */
  autoMerge(): boolean;
  /** When the owner reviews an outcome before it is merged (never, unless they asked to be asked). */
  outcomeReview?(project: string): OutcomeReview;
  /** The milestone is merged and its worktree is about to go: anything still using that folder (the product running from it) is stopped first. */
  retiring?(project: string, key: string): Promise<void>;
  /** Just before a milestone goes into the project: the owner's data is backed up. A problem in a line, or null. */
  beforeMerge?(project: string, title: string): Promise<string | null>;
  /** Has an agent settle a clash left under way in the milestone's worktree (see Runtime.settleClash). True when it is settled. */
  settle(input: { title: string; worktreeId: string; runId: string; files: string[] }): Promise<boolean>;
  /**
   * Has an agent find out why the tests fail on the whole milestone, in its worktree, and fix it (see Runtime.repair).
   * What the agent reported, or null when no agent could be asked.
   */
  repair?(input: { title: string; worktreeId: string; runId: string; command: string; output: string }): Promise<{ agent: string; said: string } | null>;
}

/** The members of `Milestones` that the functions moved out of it reach (`milestoneMerge.ts`). */
export interface MilestonesHost {
  readonly deps: MilestonesDeps;
  readonly stopped: boolean;
  readonly tried: Set<string>;
  set(record: MilestoneRecord, state: MilestoneState, reason: string | null, detail?: { output: string; tried: Failure['tried'] }): void;
}
