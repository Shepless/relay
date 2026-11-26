import * as nodePath from 'node:path';

import type { MilestoneState, SliceState, WorkspaceRoadmap } from './Roadmap';
import { projectRelative, recordPath, recordsRoot } from '../runtime/records';

/**
 * What the Roadmap Board and the Cockpit's Plan tab draw: the workspace roadmap flattened to
 * plain JSON (no spec bodies, no receipt text), paths relative to the workspace root.
 */

export interface BoardReceipt {
  file?: string; date: string; run: string; verdict: string; checkPassed?: boolean; rounds: number; files: number;
  /** Acceptance items met, of all (receipts with acceptance results only). */
  acceptance?: { met: number; total: number };
}

export interface BoardSlice {
  specPath: string;
  specFile: string;
  title: string;
  status: string;
  checked: boolean;
  unblocked: boolean;
  depends: string[];
  /** Dependencies not yet verified or shipped (or not found). */
  blockedOn: string[];
  lanes: string[];
  acceptance: { done: number; total: number };
  receipt?: BoardReceipt;
}

export interface BoardMilestone {
  id: string;
  title: string;
  status: string;
  summary: string[];
  roadmapPath?: string;
  total: number;
  done: number;
  progressPct: number;
  plannedSlices?: number;
  /** Slices beyond `planned-slices` (the plan grew). */
  expandedDelta?: number;
  /** Has a milestone roadmap: zoom into its slices. */
  canZoom: boolean;
  /** Scoped with no roadmap yet: offer Plan Milestone. */
  canPlan: boolean;
  building: number;
  slices: BoardSlice[];
}

export interface BoardModel {
  title: string;
  updated?: string;
  hasProject: boolean;
  /** `.relay/roadmap.md`, when it exists. */
  projectPath?: string;
  milestones: BoardMilestone[];
  total: number;
  done: number;
  progressPct: number;
  /** Slices running now (a chat or task bound to their spec). */
  building: number;
  errors: string[];
  /** The milestone to show zoomed in (the board opened on a milestone roadmap). */
  focus?: string;
}

const DONE = new Set(['verified', 'shipped']);
const posix = (p: string) => p.split(nodePath.sep).join('/');

function sliceOf(s: SliceState, all: readonly SliceState[], root: string): BoardSlice {
  const find = (d: string) => all.find(x => x.specFile === d || x.specPath === d || nodePath.posix.basename(x.specFile) === nodePath.posix.basename(d));
  const acc = s.spec?.acceptance ?? [];
  return {
    specPath: s.specPath,
    specFile: s.specFile,
    title: s.title,
    status: s.status,
    checked: s.checked,
    unblocked: s.unblocked,
    depends: [...s.depends],
    blockedOn: s.depends.filter(d => { const dep = find(d); return !dep || !(dep.checked || DONE.has(dep.status)); }),
    lanes: [...(s.lanes.length ? s.lanes : s.spec?.lanes ?? [])],
    acceptance: { done: acc.filter(a => a.checked).length, total: acc.length },
    // (absent rather than undefined: the model crosses to the page as JSON)
    ...(s.receipt ? { receipt: {
      ...(s.receipt.file ? { file: projectRelative(root, s.receipt.file) } : {}),
      date: s.receipt.date, run: s.receipt.run, verdict: s.receipt.verdict, rounds: s.receipt.rounds, files: s.receipt.files.length,
      ...(s.receipt.checkPassed !== undefined ? { checkPassed: s.receipt.checkPassed } : {}),
      ...(s.receipt.acceptance ? { acceptance: { met: s.receipt.acceptance.met, total: s.receipt.acceptance.total } } : {}),
    } } : {}),
  };
}

function milestoneOf(m: MilestoneState, root: string): BoardMilestone {
  const status = m.derivedStatus ?? m.status ?? 'horizon';
  return {
    id: m.id,
    title: m.title,
    status,
    summary: [...(m.summary ?? [])],
    roadmapPath: m.roadmapPath,
    total: m.totalSlices,
    done: m.shippedOrVerifiedCount,
    progressPct: m.progressPct,
    plannedSlices: m.roadmap?.plannedSlices,
    expandedDelta: m.roadmap?.expandedDelta,
    canZoom: !!m.roadmap,
    canPlan: !m.roadmap && status !== 'shipped',
    building: m.slices.filter(s => s.status === 'building').length,
    slices: m.slices.map(s => sliceOf(s, m.slices, root)),
  };
}

/** The board's model of a loaded workspace roadmap. `focusFile`: a milestone roadmap (relative path) to open zoomed in on. */
export function roadmapBoardModel(ws: WorkspaceRoadmap, focusFile?: string): BoardModel {
  const milestones = ws.milestones.map(m => milestoneOf(m, ws.root));
  const focusRel = focusFile ? posix(nodePath.isAbsolute(focusFile) ? nodePath.relative(ws.root, focusFile) : focusFile) : undefined;
  return {
    title: ws.project?.title ?? 'Roadmap',
    updated: ws.project?.updated,
    hasProject: !!ws.project,
    projectPath: ws.project ? '.relay/roadmap.md' : undefined,
    milestones,
    total: ws.totalSlices,
    done: ws.shippedOrVerifiedCount,
    progressPct: ws.progressPct,
    building: milestones.reduce((n, m) => n + m.building, 0),
    errors: [...ws.errors],
    focus: focusRel ? milestones.find(m => m.roadmapPath === focusRel)?.id : undefined,
  };
}

/**
 * A path a board page asks to open, made absolute, only when it is inside the workspace's
 * `.relay/` folder (a page can never open other files through the board). Undefined otherwise.
 */
export function boardPathInRelay(root: string, rel: unknown): string | undefined {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) { return undefined; }
  const abs = recordPath(root, rel);
  const relay = nodePath.resolve(recordsRoot(root)) + nodePath.sep;
  return abs.startsWith(relay) ? abs : undefined;
}

/** What the Cockpit's Dashboard shows of the roadmap: the milestone in progress and what is ready. */
export interface BoardSummary {
  /** A roadmap exists (`.relay/roadmap.md`, or milestone roadmaps). */
  hasProject: boolean;
  /** Slices verified or shipped whose roadmap line is not ticked yet (the user's call). */
  verifiedUntickedCount: number;
  active?: {
    id: string;
    title: string;
    status: string;
    done: number;
    total: number;
    progressPct: number;
    /** Up to two slices free to start (not done, not building, nothing blocking them). */
    nextUnblocked: Array<{ title: string; specPath: string; specFile: string }>;
  };
}

/**
 * The Dashboard's roadmap summary. The active milestone is the first with status `active`,
 * else the first not shipped.
 */
export function boardSummary(board: BoardModel | undefined): BoardSummary {
  if (!board) { return { hasProject: false, verifiedUntickedCount: 0 }; }
  const m = board.milestones.find(x => x.status === 'active') ?? board.milestones.find(x => x.status !== 'shipped');
  const verifiedUntickedCount = board.milestones.reduce((n, x) => n + (x.roadmapPath ? x.slices.filter(s => DONE.has(s.status) && !s.checked).length : 0), 0);
  return {
    hasProject: board.hasProject || board.milestones.length > 0,
    verifiedUntickedCount,
    active: m ? {
      id: m.id, title: m.title, status: m.status, done: m.done, total: m.total, progressPct: m.progressPct,
      nextUnblocked: m.slices.filter(s => !DONE.has(s.status) && !s.checked && s.status !== 'building' && !s.blockedOn.length)
        .slice(0, 2).map(s => ({ title: s.title, specPath: s.specPath, specFile: s.specFile })),
    } : undefined,
  };
}
