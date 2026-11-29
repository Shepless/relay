/**
 * The plan as Relay's store holds it (docs/plans/relay-core.md, rule 2): a project's roadmap, its milestones, each
 * milestone's list of slices, and each slice's plan with its checks and tasks. This is the one home of the plan for a
 * project that was moved into the store; its pages under the records are written from it and never read back.
 *
 * Every row keeps two things: the facts every reader uses (a title, a status, what a slice needs first, a check's
 * sentence), and its own words as written (`section`, `lineText`, `front`, `body`), so its page can be written again
 * without losing a word. Both are written together, in one transaction, by one module (`src/plan/PlanStore.ts`).
 */

/** The project's roadmap page: its title, and what it says before its first milestone. */
export interface PlanProject {
  /** Whether the project has a roadmap page at all (a milestone's list can exist without one). */
  hasRoadmap: boolean;
  /** Why its roadmap could not be read, when it could not (never "not found": that is `hasRoadmap` false). */
  problem: string | null;
  title: string;
  updated: string | null;
  /** What the page says before its first milestone, as written. */
  head: string;
  /** What is wrong in the page itself, as its reading says it. */
  errors: string[];
}

/** One milestone of the roadmap page, in its order. */
export interface PlanMilestone {
  id: string;
  title: string;
  /** shipped, active, scoped or horizon; null when the page says none it knows. */
  status: string | null;
  /** Its own list, when the page names one. */
  subRoadmap: string | null;
  meta: Record<string, string>;
  summary: string[];
  line: number;
  /** Its section of the page, as written: its heading and everything under it. */
  section: string;
}

/** One slice's line in a milestone's list. */
export interface PlanSlice {
  /** Given once and kept, whatever is changed about the slice. */
  sliceId: string;
  /** As written on the line, from the list's folder. */
  specFile: string;
  title: string;
  checked: boolean;
  depends: string[];
  lanes: string[];
  line: number;
  /** What the list says between the slice before it and this one, as written. */
  lead: string;
  /** Its line, as written. */
  lineText: string;
}

/** A milestone's list of slices, by its path (`.relay/milestones/<id>/roadmap.md`). */
export interface PlanList {
  path: string;
  /** Why it could not be read, when it could not; its other facts are then empty. */
  problem: string | null;
  /** Whether there is a page at its path at all (one that cannot be read is still there). */
  present: boolean;
  title: string;
  /** The milestone it names in its own head, when it does. */
  milestone: string | null;
  /** Its title as a milestone with no section on the roadmap page is named by. */
  ownTitle: string | null;
  plannedSlices: number | null;
  errors: string[];
  slices: PlanSlice[];
  /** What the list says after its last slice (all of it, when it has none), as written. */
  tail: string;
}

export interface PlanCheck {
  /** Stays the same while its words are edited. */
  id: string;
  text: string;
  /** How it is shown to be met: in the product, by the tests, by hand; null when the plan says none. */
  kind: 'product' | 'tests' | 'hand' | null;
  checked: boolean;
}

export interface PlanTaskRow {
  text: string;
  checked: boolean;
}

/** One slice's plan, by its path (the key every record of the slice already uses). */
export interface PlanSpec {
  path: string;
  /** Why it could not be read, when it could not; its other facts are then empty. */
  problem: string | null;
  title: string;
  milestone: string | null;
  slice: string | null;
  issue: string | null;
  agreedHash: string | null;
  lanes: string[];
  reviewers: string[];
  follows: string | null;
  reverts: string | null;
  restoreData: string | null;
  outcome: string | null;
  bodyHash: string;
  errors: string[];
  checks: PlanCheck[];
  tasks: PlanTaskRow[];
  /** What Relay keeps at the top of its page (that it was agreed, what it follows), as written. */
  front: string;
  /** The plan itself, as written. */
  body: string;
  /** Raised each time its words change. */
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface PlanData {
  project: PlanProject;
  milestones: PlanMilestone[];
  lists: PlanList[];
  specs: PlanSpec[];
}

/** The first line of every page Relay writes from its store. */
export const PAGE_HEADER = '<!-- Written by Relay from its store. Changes made here are not read. -->';

/** A page's text without Relay's first line, when it has it. */
export function withoutHeader(text: string): string {
  return text.startsWith(PAGE_HEADER) ? text.slice(PAGE_HEADER.length).replace(/^\r?\n/, '') : text;
}
