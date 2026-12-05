import type { RunReceipt } from './Receipts';
import type { SliceSpec } from './SliceSpec';

export type MilestoneStatus = 'shipped' | 'active' | 'scoped' | 'horizon';
export type SliceStatus = 'draft' | 'agreed' | 'drifted' | 'building' | 'verified' | 'shipped';
export type DerivedMilestoneStatus = MilestoneStatus | 'verified';

/**
 * Where a milestone stands, in the words the Plan tab and the agents both use. It comes from what
 * is true of its slices first; what the roadmap says of it only matters while it has no slices.
 */
export function milestoneStanding(m: Pick<MilestoneState, 'slices' | 'totalSlices' | 'shippedOrVerifiedCount'> & { status?: MilestoneStatus }): { label: string; tone: 'done' | 'working' | 'waiting' | 'idle'; hint: string } {
  if (m.totalSlices) {
    if (m.shippedOrVerifiedCount >= m.totalSlices) { return { label: 'Done', tone: 'done', hint: 'Every slice is built and checked.' }; }
    if (m.slices.some(s => s.status === 'building')) { return { label: 'Being built', tone: 'working', hint: 'Agents are building a slice of it now.' }; }
    if (m.shippedOrVerifiedCount > 0) { return { label: 'In progress', tone: 'working', hint: 'Some slices are done. Build the next one.' }; }
    return { label: 'Ready to build', tone: 'waiting', hint: 'Its slices are written. Build the first one.' };
  }
  if (m.status === 'shipped') { return { label: 'Done', tone: 'done', hint: 'The roadmap says this is finished.' }; }
  if (m.status === 'horizon') { return { label: 'Later', tone: 'idle', hint: 'Kept for later. It has no slices yet; plan it when you want to start.' }; }
  if (m.status === 'scoped') { return { label: 'Up next', tone: 'idle', hint: 'Next in line. It has no slices yet; plan it when you want to start.' }; }
  return { label: 'Needs planning', tone: 'waiting', hint: 'It has not been broken into slices yet. Plan it to get slices that can be built.' };
}

export interface ProjectMilestone {
  id: string;
  title: string;
  status?: MilestoneStatus;
  /** The milestone's own roadmap, relative to the workspace root. */
  subRoadmap?: string;
  meta: Record<string, string>;
  summary: string[];
  line: number;
}

export interface ProjectRoadmap { file: string; title: string; updated?: string; milestones: ProjectMilestone[]; errors: string[] }

export interface SliceEntry {
  /** As written on the line, relative to the milestone's folder. */
  specFile: string;
  title: string;
  checked: boolean;
  depends: string[];
  lanes: string[];
  line: number;
}

export interface MilestoneRoadmap {
  file: string;
  title: string;
  milestone?: string;
  plannedSlices?: number;
  slices: SliceEntry[];
  /** Slices added beyond `planned-slices` (negative: fewer than planned). */
  expandedDelta?: number;
  errors: string[];
}

export interface SliceState extends SliceEntry {
  /** Spec path relative to the workspace root, `/` separated. */
  specPath: string;
  spec?: SliceSpec;
  status: SliceStatus;
  unblocked: boolean;
  receipt?: RunReceipt;
}

export interface MilestoneState extends Partial<ProjectMilestone> {
  id: string;
  title: string;
  roadmap?: MilestoneRoadmap;
  /** The milestone roadmap's path relative to the workspace root. */
  roadmapPath?: string;
  slices: SliceState[];
  totalSlices: number;
  shippedOrVerifiedCount: number;
  progressPct: number;
  unblockedSlices: string[];
  derivedStatus?: DerivedMilestoneStatus;
}

export interface WorkspaceRoadmap {
  root: string;
  project?: ProjectRoadmap;
  milestones: MilestoneState[];
  totalSlices: number;
  shippedOrVerifiedCount: number;
  progressPct: number;
  errors: string[];
}

export interface RoadmapOptions {
  /** Specs a running chat or task is bound to (spec path relative to the root, its file name, or slug). */
  activeSpecs?: ReadonlySet<string>;
  /** Run receipts, newest first (`listRunReceipts`). */
  receipts?: readonly RunReceipt[];
  /** Whether a commit is on main (`gitIsAncestorOfMain`). */
  isAncestorOfMain?: (sha: string) => boolean;
  /**
   * The slices Relay's own record says are done, by spec path: merged, into their milestone's branch. Done
   * means merged, so such a slice is done here too, and the slices that waited for it are free to start,
   * though its work is not in the project's own branch until its milestone is merged.
   */
  merged?: ReadonlySet<string>;
  /**
   * The slices Relay's own record has, and says are not done (being built, failed, waiting for review or merge):
   * the record is the truth, so a tick in the roadmap or a verified receipt does not make such a slice shipped.
   */
  unfinished?: ReadonlySet<string>;
}
