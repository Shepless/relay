import { createHash } from 'node:crypto';
import { parseMilestoneRoadmap, parseProjectRoadmap, parseSliceSpec, type WorkspaceRoadmap } from '../roadmap/Roadmap';
import type { PlanData, PlanList, PlanMilestone, PlanProject, PlanSpec } from '../shared/planData';
import { parseFrontMatter } from '../utils/FrontMatter';

/** The plan store's pages (`PlanStore.ts`): what a page's text is as rows and back, and how two readings are compared. */

/**
 * Whether projects on the new core are moved into the store by themselves (at start, and when the new core is turned
 * on). Every way a plan is changed goes through the store for a moved project, so this is on.
 */
export const MOVE_PLANS = true;

/** Where the plan files as they were before a move are kept, beside the records. */
export const KEPT = 'plan-files-before-move';

export type MoveResult =
  /** Its plan is in the store now. */
  | { state: 'moved'; milestones: number; slices: number; checks: number; pages: number }
  /** It was there already: nothing was done. */
  | { state: 'already' }
  /** The store read differently from the files: nothing was switched. */
  | { state: 'refused'; differences: string[]; said: string };

// ---- A page's text, and the rows it becomes ---------------------------------------------------------------------

/** A page cut at the lines given (each the first line of a part, counted from 1): what comes before the first, then each part. Put together again they are the page, to the letter. */
function cut(text: string, starts: number[]): { head: string; parts: string[] } {
  const lines = text.split('\n');
  const piece = (from: number, to: number) => lines.slice(from, to).join('\n') + (to < lines.length && to > from ? '\n' : '');
  const at = starts.map((line) => line - 1);
  return { head: piece(0, at[0] ?? lines.length), parts: at.map((from, index) => piece(from, at[index + 1] ?? lines.length)) };
}

export function projectRows(text: string, file: string): { project: PlanProject; milestones: PlanMilestone[] } {
  const parsed = parseProjectRoadmap(text, file);
  const { head, parts } = cut(text, parsed.milestones.map((milestone) => milestone.line));
  return {
    project: { hasRoadmap: true, problem: null, title: parsed.title, updated: parsed.updated ?? null, head, errors: [...parsed.errors] },
    milestones: parsed.milestones.map((milestone, index) => ({ id: milestone.id, title: milestone.title, status: milestone.status ?? null, subRoadmap: milestone.subRoadmap ?? null, meta: { ...milestone.meta }, summary: [...milestone.summary], line: milestone.line, section: parts[index] })),
  };
}

export function listRows(text: string, rel: string, file: string, before?: PlanList): PlanList {
  // (read before it is rolled up: what is wrong in the list itself, and nothing a slice's plan adds)
  const parsed = parseMilestoneRoadmap(text, file);
  const lines = text.split('\n');
  const piece = (from: number, to: number) => lines.slice(from, to).join('\n') + (to < lines.length && to > from ? '\n' : '');
  let done = 0;
  const slices = parsed.slices.map((slice) => {
    const at = slice.line - 1;
    const row = { sliceId: before?.slices.find((had) => had.specFile === slice.specFile)?.sliceId ?? '', specFile: slice.specFile, title: slice.title, checked: slice.checked, depends: [...slice.depends], lanes: [...slice.lanes], line: slice.line, lead: piece(done, at), lineText: piece(at, at + 1) };
    done = at + 1;
    return row;
  });
  const front = parseFrontMatter(text).meta;
  // (how a list with no section on the roadmap page is named: its head's title, else its first heading)
  const ownTitle = front.title || /^#\s+(.+?)\s*$/m.exec(text)?.[1] || null;
  return { path: rel, problem: null, present: true, title: parsed.title, milestone: parsed.milestone ?? null, ownTitle, plannedSlices: parsed.plannedSlices ?? null, errors: [...parsed.errors], slices, tail: piece(done, lines.length) };
}

export function specRows(text: string, rel: string, file: string): PlanSpec {
  const parsed = parseSliceSpec(text, file);
  const body = parseFrontMatter(text).body;
  return {
    path: rel,
    problem: null,
    title: parsed.title,
    milestone: parsed.milestone ?? null,
    slice: parsed.slice ?? null,
    issue: parsed.issue ?? null,
    agreedHash: parsed.agreedHash ?? null,
    lanes: [...parsed.lanes],
    reviewers: [...parsed.reviewers],
    follows: parsed.follows ?? null,
    reverts: parsed.reverts ?? null,
    restoreData: parsed.restoreData ?? null,
    outcome: parsed.outcome ?? null,
    bodyHash: parsed.bodyHash,
    errors: [...parsed.errors],
    checks: parsed.acceptance.map((check) => ({ id: check.id, text: check.text, kind: check.kind, checked: check.checked })),
    tasks: parsed.tasks.map((task) => ({ text: task.text, checked: task.checked })),
    front: text.slice(0, text.length - body.length),
    body,
    revision: 1,
    createdAt: 0,
    updatedAt: 0,
  };
}

export const projectText = (data: PlanData): string => data.project.head + data.milestones.map((milestone) => milestone.section).join('');
export const listText = (list: PlanList): string => list.slices.map((slice) => slice.lead + slice.lineText).join('') + list.tail;
export const specText = (spec: PlanSpec): string => spec.front + spec.body;

export const ROADMAP = '.relay/roadmap.md';
export const hashOf = (text: string): string => createHash('sha1').update(text).digest('hex');

/** Every page of a plan as text, by its path: the roadmap, each list that can be read, each slice's plan. */
export function pagesOf(data: PlanData): Map<string, string> {
  const pages = new Map<string, string>();
  if (data.project.hasRoadmap) {
    pages.set(ROADMAP, projectText(data));
  }
  for (const list of data.lists.filter((candidate) => candidate.problem === null)) {
    pages.set(list.path, listText(list));
  }
  for (const spec of data.specs.filter((candidate) => candidate.problem === null)) {
    pages.set(spec.path, specText(spec));
  }
  return pages;
}

// ---- Comparing two readings ------------------------------------------------------------------------------------

/** Where two values differ, each as a path and the two sides in short; a field that is not there is the same as one left undefined. */
export function differences(before: unknown, after: unknown, at = '', found: string[] = []): string[] {
  const short = (value: unknown) => {
    const text = value === undefined ? 'nothing' : JSON.stringify(value);
    return text.length > 160 ? `${text.slice(0, 160)}…` : text;
  };
  if (found.length >= 200) {
    return found;
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    if (before.length !== after.length) {
      found.push(`${at || 'it'}: ${before.length} in the files, ${after.length} in the store`);
    }
    for (let index = 0; index < Math.min(before.length, after.length); index++) {
      differences(before[index], after[index], `${at}[${index}]`, found);
    }
    return found;
  }
  if (before && after && typeof before === 'object' && typeof after === 'object' && !Array.isArray(before) && !Array.isArray(after)) {
    const a = before as Record<string, unknown>;
    const b = after as Record<string, unknown>;
    for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      differences(a[key], b[key], at ? `${at}.${key}` : key, found);
    }
    return found;
  }
  if (before !== after && !(before === undefined && after === undefined)) {
    found.push(`${at || 'it'}: ${short(before)} in the files, ${short(after)} in the store`);
  }
  return found;
}

/** A difference's place said by name: the milestone and the slice it is in, from the files' reading. */
function placeOf(difference: string, read: WorkspaceRoadmap): { slice?: string; milestone?: string } {
  const at = /^milestones\[(\d+)\](?:(?:\.roadmap)?\.slices\[(\d+)\])?/.exec(difference);
  const milestone = at ? read.milestones[Number(at[1])] : undefined;
  const slice = at?.[2] !== undefined ? milestone?.slices[Number(at[2])] : undefined;
  return { ...(slice ? { slice: slice.specFile } : {}), ...(milestone ? { milestone: milestone.id } : {}) };
}

/** What a refused move says, in plain words: how many slices and milestones read differently, and which. */
export function refusalSaid(found: string[], read: WorkspaceRoadmap): string {
  const slices = new Set<string>();
  const milestones = new Set<string>();
  let other = 0;
  for (const difference of found) {
    const place = placeOf(difference, read);
    if (place.slice) {
      slices.add(place.slice);
    } else if (place.milestone) {
      milestones.add(place.milestone);
    } else {
      other++;
    }
  }
  const named = (names: Set<string>) => `${[...names].slice(0, 3).join(', ')}${names.size > 3 ? ` and ${names.size - 3} more` : ''}`;
  const parts = [
    ...(slices.size ? [`${slices.size} slice${slices.size === 1 ? '' : 's'} read differently (${named(slices)})`] : []),
    ...(milestones.size ? [`${milestones.size} milestone${milestones.size === 1 ? '' : 's'} read differently (${named(milestones)})`] : []),
    ...(other ? [`${other} other thing${other === 1 ? '' : 's'} read differently`] : []),
  ];
  return `Relay could not move this project's plan into its store: ${parts.join('; ') || 'it read differently there'}. It keeps using the plan files.`;
}
