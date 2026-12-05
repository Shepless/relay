import { git, gitText } from '../runtime/git/Git';
import * as nodePath from 'node:path';

import { posix } from './frontMatter';
import {
  milestoneStanding, type DerivedMilestoneStatus, type MilestoneRoadmap, type MilestoneState, type MilestoneStatus, type ProjectMilestone, type ProjectRoadmap,
  type RoadmapOptions, type SliceEntry, type SliceState, type SliceStatus, type WorkspaceRoadmap,
} from './roadmapTypes';
import { parseMilestoneRoadmap, parseProjectRoadmap } from './roadmapParse';
import { CHECK_KIND_WORD, parseSliceSpec, specBodyHash, type AcceptanceItem, type CheckKind, type PlanTask, type SliceSpec } from './SliceSpec';

// What moved to files of their own is still read from here.
export type { DerivedMilestoneStatus, MilestoneRoadmap, MilestoneState, MilestoneStatus, ProjectMilestone, ProjectRoadmap, RoadmapOptions, SliceEntry, SliceState, SliceStatus, WorkspaceRoadmap };
export { CHECK_KIND_WORD, milestoneStanding, parseMilestoneRoadmap, parseProjectRoadmap, parseSliceSpec, specBodyHash };
export type { AcceptanceItem, CheckKind, PlanTask, SliceSpec };
export { deriveSliceStatus, loadWorkspaceRoadmap, outsideRelayReason, readInRelay, readSliceSpec, receiptIsEvidence, receiptVerified, roadmapFromFiles, roadmapFromStore, rollUpMilestone } from './roadmapRead';
export { SLICE_PLAN_FORMAT, SLICE_PLAN_FORMAT_IN_STORE, slicePlanFormat, tickSliceChecklistItem, withoutMilestone, withoutSliceLine } from './roadmapTextEdits';

/**
 * A project's roadmap in three levels, all Markdown in its `.relay/`:
 *
 * 1. `.relay/roadmap.md`: milestones, each a `## <id>: <title>` heading with `- key: value`
 *    bullets (`status`, `sub-roadmap`) and then summary bullets.
 * 2. A milestone's `roadmap.md`: front matter (`title`, `milestone`, `planned-slices`) and one
 *    checklist line per slice: `- [ ] <spec>.md — <title> (depends: a.md, b.md | lanes: src/x/**)`.
 * 3. A slice spec: front matter (`title`, `milestone`, `slice`, `issue`, `agreed-hash`, `lanes`, `reviewers`)
 *    and an `## Acceptance` checklist.
 *
 * Parsers return errors instead of throwing. A slice's status is derived from evidence (its
 * checklist tick, run receipts, the agreed hash, running chats), never stored. Nothing here
 * knows Relay's own repo: every path comes from the caller's workspace root.
 */


/**
 * A milestone's slices put into steps by what each needs first: step 1 needs nothing, and every
 * other slice is one step after the last slice it needs. Slices in a step do not need each other.
 * Also, for each slice, which slices it needs and which it unlocks. A circle of needs is cut where
 * it closes, so every slice still gets a step.
 */
export function sliceSteps(slices: readonly Pick<SliceState, 'specFile' | 'specPath' | 'depends'>[]): Map<string, { step: number; needs: string[]; unlocks: string[] }> {
  const find = (dep: string) => slices.find(s => s.specFile === dep || s.specPath === dep || nodePath.posix.basename(s.specFile) === nodePath.posix.basename(dep));
  const needs = new Map(slices.map(s => [s.specPath, [...new Set(s.depends.map(d => find(d)?.specPath).filter((p): p is string => !!p && p !== s.specPath))]]));
  const steps = new Map<string, number>();
  const visiting = new Set<string>();
  const stepOf = (path: string): number => {
    const known = steps.get(path);
    if (known) { return known; }
    if (visiting.has(path)) { return 0; }
    visiting.add(path);
    const step = 1 + Math.max(0, ...(needs.get(path) ?? []).map(stepOf));
    visiting.delete(path);
    steps.set(path, step);
    return step;
  };
  return new Map(slices.map(s => [s.specPath, { step: stepOf(s.specPath), needs: needs.get(s.specPath) ?? [], unlocks: slices.filter(o => needs.get(o.specPath)?.includes(s.specPath)).map(o => o.specPath) }]));
}

/**
 * Whether two slices may change the same files, going by the paths each says it changes (`lanes:`).
 * A slice that names none could change anything, so it overlaps with every other: two slices are
 * only known to be apart when both say where they work and those places do not meet.
 */
export function lanesOverlap(a: readonly string[], b: readonly string[]): boolean {
  if (!a.length || !b.length) { return true; }
  // (a glob's fixed start: everything before its first wildcard)
  const fixed = (lane: string) => posix(lane).replace(/^\.\//, '').split(/[*?[{]/)[0];
  return a.some(x => b.some(y => { const p = fixed(x); const q = fixed(y); return p.startsWith(q) || q.startsWith(p); }));
}

/** The slice a spec path (relative to the root) belongs to, and its milestone. */
export function findSlice(roadmap: WorkspaceRoadmap, specPath: string): { milestone: MilestoneState; slice: SliceState } | undefined {
  const want = posix(specPath);
  for (const milestone of roadmap.milestones) {
    const slice = milestone.slices.find(s => s.specPath === want);
    if (slice) { return { milestone, slice }; }
  }
  return undefined;
}

/** What git has said about whether a commit is in the branch checked out (or main, or master), by repository and commit. */
const ancestors = new Map<string, { yes: boolean; at: number } | 'asking'>();
/** A "not yet" is asked again after this long: adding work moves the branch. A "yes" stays yes. */
const ASK_AGAIN_MS = 30_000;

/**
 * Whether `sha` is in the branch checked out (or `main`, or `master`) in the repo at `root`; false on
 * any doubt. Never waits on git: an answer not known yet is asked for in the background and is false
 * until it comes (a slice shows as built and checked, then as in the project, at the next look).
 */
export function gitIsAncestorOfMain(root: string, onLearned?: () => void): (sha: string) => boolean {
  return sha => {
    if (!/^[0-9a-f]{7,40}$/i.test(sha)) { return false; }
    const key = `${root}\0${sha}`;
    const known = ancestors.get(key);
    if (known === undefined || (known !== 'asking' && !known.yes && Date.now() - known.at > ASK_AGAIN_MS)) {
      ancestors.set(key, 'asking');
      void (async () => {
        let yes = false;
        for (const branch of ['HEAD', 'main', 'master']) {
          if ((await git.run(root, ['merge-base', '--is-ancestor', sha, branch], { timeoutMs: 5000 })).code === 0) {
            yes = true;
            break;
          }
        }
        ancestors.set(key, { yes, at: Date.now() });
        // (a slice that turns out to be in the project is shown so at once)
        if (yes) {
          onLearned?.();
        }
      })();
    }
    const now = ancestors.get(key);
    return now !== undefined && now !== 'asking' && now.yes;
  };
}

/** The commit checked out at `root`, or undefined (not a repo, no commits, git missing). */
export async function gitHead(root: string): Promise<string | undefined> {
  const sha = (await gitText(root, ['rev-parse', 'HEAD'], 3000))?.trim();
  return sha && /^[0-9a-f]{40}$/i.test(sha) ? sha : undefined;
}

