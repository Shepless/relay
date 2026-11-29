import * as fs from 'node:fs';
import { git, gitText } from '../runtime/git/Git';
import * as nodePath from 'node:path';

import { parseFrontMatter } from '../utils/FrontMatter';
import { fingerprint } from '../utils/Logger';
import { parseList } from '../team/AgentDefinitions';
import { receiptLine, type RunReceipt } from './Receipts';
import { projectRelative, recordPath, recordsRoot } from '../runtime/records';
import { withoutHeader, type PlanData, type PlanList, type PlanSpec } from '../shared/planData';
import { storedPlanOf, type PlanFiles } from './PlanFiles';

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

export type MilestoneStatus = 'shipped' | 'active' | 'scoped' | 'horizon';
export type SliceStatus = 'draft' | 'agreed' | 'drifted' | 'building' | 'verified' | 'shipped';
export type DerivedMilestoneStatus = MilestoneStatus | 'verified';

/** What a roadmap may say for a milestone's status, and what it means. */
const STATUS_WORDS: Record<string, MilestoneStatus> = {
  shipped: 'shipped', done: 'shipped', complete: 'shipped', completed: 'shipped',
  active: 'active', now: 'active', current: 'active', 'in progress': 'active', building: 'active',
  scoped: 'scoped', next: 'scoped', planned: 'scoped', 'up next': 'scoped',
  horizon: 'horizon', later: 'horizon', someday: 'horizon', future: 'horizon',
};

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

/** How a check is shown to be met: in the running product, by the tests, or by hand. Null: none is given, and the reviewers judge it from the code. */
export type CheckKind = 'product' | 'tests' | 'hand';
export const CHECK_KIND_WORD: Record<CheckKind, string> = { product: 'In the product', tests: 'Tests', hand: 'By hand' };

/**
 * One check of a slice: a sentence under `## Acceptance`, with the kind of proof it needs and an id that
 * stays the same while its words are edited. Both are written at the end of its line,
 * `(proof: tests | id: jobs-survive)`; without an id it is `c<n>`, its place in the list.
 */
export interface AcceptanceItem { checked: boolean; text: string; kind: CheckKind | null; id: string }

/** One task of a slice's plan (`## Tasks`), ticked by its builder as the work is done. */
export interface PlanTask { checked: boolean; text: string }

export interface SliceSpec {
  file: string;
  title: string;
  milestone?: string;
  slice?: string;
  issue?: string;
  agreedHash?: string;
  lanes: string[];
  /** Reviewers the Lead named in the plan (`reviewers: [Security]`): added to whoever the check's size asks for. */
  reviewers: string[];
  acceptance: AcceptanceItem[];
  /** What the slice is for, in a sentence: the first line under `## Outcome`. */
  outcome?: string;
  /** Its `## Tasks` list. */
  tasks: PlanTask[];
  /** The done slice it changes, by its plan's path (`follows:`, made by Request changes, stage 5). */
  follows?: string;
  /** The done slice it takes back out, by its plan's path (`reverts:`, made by Revert, stage 5). */
  reverts?: string;
  /** For a revert: the backup of the owner's data to put back once it is added (`restore-data:`, the owner's choice). */
  restoreData?: string;
  /** Fingerprint of the body (front matter left out, acceptance ticks ignored). */
  bodyHash: string;
  errors: string[];
}

const posix = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '');
/** Undo Markdown escapes in a glob (`resources/\*\*` from a formatter is `resources/**`); run before any slash change, or Worktrees would read the backslashes as separators. */
const unescapeGlob = (g: string) => g.replace(/\\([*?[\]])/g, '$1');
const slugOf = (s: string) => s.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-|-$/g, '');

// ---- Level 1 ---------------------------------------------------------------

/** `.relay/roadmap.md`: its milestones in order. */
export function parseProjectRoadmap(text: string, filePath: string): ProjectRoadmap {
  const { meta, body, errors } = parseFrontMatter(text);
  const offset = text.slice(0, text.length - body.length).split(/\r?\n/).length - 1;
  const milestones: ProjectMilestone[] = [];
  let title = meta.title ?? '';
  let current: ProjectMilestone | undefined;
  let inSummary = false;
  body.split(/\r?\n/).forEach((raw, i) => {
    const line = offset + i + 1;
    const h1 = /^#\s+(.+?)\s*$/.exec(raw);
    if (h1) { title ||= h1[1]; return; }
    const h2 = /^##\s+(.+?)\s*$/.exec(raw);
    if (h2) {
      const m = /^(\S+?):\s+(.+)$/.exec(h2[1]);
      const id = m ? m[1] : slugOf(h2[1]);
      if (!id) { errors.push(`line ${line}: a milestone heading without a name`); current = undefined; return; }
      if (milestones.some(x => x.id === id)) { errors.push(`line ${line}: milestone "${id}" appears twice`); }
      current = { id, title: (m ? m[2] : h2[1]).trim(), meta: {}, summary: [], line };
      milestones.push(current);
      inSummary = false;
      return;
    }
    if (/^#{3,}\s/.test(raw)) { return; }
    const bullet = /^\s*[-*]\s+(.*)$/.exec(raw);
    if (!bullet || !current) { return; }
    // `- key: value` metadata comes first; the first other bullet starts the summary
    // An agent may write "- **Status:** Active" or "- Purpose: ...": read as meant, wherever it sits
    const plain = bullet[1].replace(/\*\*|__/g, '').trim();
    const said = /^(status|sub-roadmap|purpose|goal|summary)\s*:\s*(.*)$/i.exec(plain);
    if (said && /^(purpose|goal|summary)$/i.test(said[1])) { if (said[2].trim()) { current.summary.push(said[2].trim()); } return; }
    const kv = said ? [said[0], said[1].toLowerCase(), said[2]] : inSummary ? undefined : /^([a-z][a-z0-9-]*):\s*(.*)$/.exec(bullet[1]);
    if (!kv) { inSummary = true; current.summary.push(bullet[1].trim()); return; }
    const key = kv[1];
    const value = kv[2].trim();
    current.meta[key] = value;
    if (key === 'status') {
      const status = STATUS_WORDS[value.toLowerCase().replace(/[.`]/g, '').trim()];
      if (status) { current.status = status; } else { errors.push(`line ${line}: unknown status "${value}" (shipped, active, scoped or horizon)`); }
    } else if (key === 'sub-roadmap') {
      current.subRoadmap = posix(value.replace(/^`|`$/g, ''));
    }
  });
  return { file: filePath, title, updated: meta.updated, milestones, errors };
}

// ---- Level 2 ---------------------------------------------------------------

const SLICE_LINE = /^\s*[-*]\s+\[([ xX])\]\s+(.*)$/;

/** A milestone's `roadmap.md`: its slices in build order. */
export function parseMilestoneRoadmap(text: string, filePath: string): MilestoneRoadmap {
  const { meta, body, errors } = parseFrontMatter(text);
  const offset = text.slice(0, text.length - body.length).split(/\r?\n/).length - 1;
  let title = meta.title ?? '';
  const slices: SliceEntry[] = [];
  body.split(/\r?\n/).forEach((raw, i) => {
    const line = offset + i + 1;
    const h1 = /^#\s+(.+?)\s*$/.exec(raw);
    if (h1) { title ||= h1[1]; return; }
    const m = SLICE_LINE.exec(raw);
    if (!m) { return; }
    let rest = m[2].trim();
    const spec = /^`?([^\s`]+?\.md)`?(?=\s|$)/.exec(rest);
    if (!spec) { errors.push(`line ${line}: a slice line must start with its spec file (\`name.md\`)`); return; }
    rest = rest.slice(spec[0].length).trim().replace(/^(?:—|–|-{1,2})\s*/, '');
    const depends: string[] = [];
    const lanes: string[] = [];
    // "(depends: a | lanes: b)" as documented. An agent may leave the brackets off, or write each in its own
    // group ("(lanes: b) depends: a"): every such group at the end of the line is read, the last one first
    for (;;) {
      const tail = /\s*\(([^()]*)\)\s*$/.exec(rest) ?? /(?:^|\s+)(?:[—–|,;-]\s*)?((?:depends|lanes)\s*:[^()]*)$/.exec(rest);
      if (!tail || !/\b(?:depends|lanes)\s*:/.test(tail[1])) { break; }
      rest = rest.slice(0, tail.index).trim();
      for (const part of tail[1].split('|')) {
        const kv = /^\s*([a-z-]+)\s*:\s*(.*?)\s*$/.exec(part);
        if (!kv) { if (part.trim()) { errors.push(`line ${line}: "${part.trim()}" is not "key: values"`); } continue; }
        const values = kv[2].split(',').map(v => v.trim().replace(/^`|`$/g, '')).filter(v => v && v.toLowerCase() !== 'none');
        if (kv[1] === 'depends') { depends.push(...values.map(posix)); } else if (kv[1] === 'lanes') { lanes.push(...values.map(unescapeGlob)); } else { errors.push(`line ${line}: unknown key "${kv[1]}" (depends or lanes)`); }
      }
    }
    const specFile = posix(spec[1]);
    if (slices.some(s => s.specFile === specFile)) { errors.push(`line ${line}: ${specFile} is listed twice`); }
    slices.push({ specFile, title: rest || nodePath.posix.basename(specFile, '.md'), checked: m[1] !== ' ', depends, lanes, line });
  });
  let plannedSlices: number | undefined;
  if (meta['planned-slices'] !== undefined) {
    const n = Number(meta['planned-slices']);
    if (Number.isInteger(n) && n >= 0) { plannedSlices = n; } else { errors.push(`planned-slices: "${meta['planned-slices']}" is not a whole number`); }
  }
  const expandedDelta = plannedSlices ? slices.length - plannedSlices : undefined;
  return { file: filePath, title, milestone: meta.milestone, plannedSlices, slices, expandedDelta, errors };
}

// ---- Level 3 ---------------------------------------------------------------

/** A slice spec: its front matter, acceptance list and body fingerprint. */
export function parseSliceSpec(text: string, filePath: string): SliceSpec {
  const { meta, body, errors } = parseFrontMatter(text);
  const acceptance: AcceptanceItem[] = [];
  const tasks: PlanTask[] = [];
  let outcome: string | undefined;
  let section: 'acceptance' | 'tasks' | 'outcome' | undefined;
  let title = meta.title ?? '';
  // What it says before its first section, when it has no "Outcome": a plan that opens with what it is for
  let opening: string | undefined;
  let sectioned = false;
  for (const raw of body.split(/\r?\n/)) {
    const h1 = /^#\s+(.+?)\s*$/.exec(raw);
    if (h1) { title ||= h1[1]; continue; }
    const h = /^(#{2,})\s+(.+?)\s*$/.exec(raw);
    // (a plan written without Relay's own headings says what it is for under "Goal", "Purpose", "Summary" or "Why")
    if (h) { sectioned = true; if (h[1].length === 2) { section = /^acceptance\b/i.test(h[2]) ? 'acceptance' : /^tasks?\b/i.test(h[2]) ? 'tasks' : /^(outcome|goal|purpose|summary|why|overview)\b/i.test(h[2]) && !outcome ? 'outcome' : undefined; } continue; }
    if (!sectioned && !opening && raw.trim() && !/^[-*>|`]/.test(raw.trim())) { opening = raw.trim(); }
    if (section === 'outcome') {
      if (!outcome && raw.trim()) { outcome = raw.trim().replace(/^[-*]\s+/, ''); }
      continue;
    }
    if (!section) { continue; }
    const item = /^\s*[-*]\s+\[([ xX])\]\s+(.+?)\s*$/.exec(raw);
    if (!item) { continue; }
    if (section === 'tasks') { tasks.push({ checked: item[1] !== ' ', text: item[2] }); continue; }
    const check = parseCheck(item[2], acceptance.length + 1);
    if (acceptance.some((other) => other.id === check.id)) { errors.push(`acceptance item ${acceptance.length + 1}: the id "${check.id}" is used twice`); check.id = `c${acceptance.length + 1}`; }
    acceptance.push({ checked: item[1] !== ' ', ...check });
  }
  return {
    file: filePath, title, milestone: meta.milestone, slice: meta.slice, issue: meta.issue,
    agreedHash: meta['agreed-hash'] || undefined,
    lanes: parseList(meta.lanes),
    reviewers: parseList(meta.reviewers),
    ...(meta.follows ? { follows: posix(meta.follows) } : {}),
    ...(meta.reverts ? { reverts: posix(meta.reverts) } : {}),
    ...(meta['restore-data'] ? { restoreData: meta['restore-data'] } : {}),
    acceptance,
    ...(outcome ?? opening ? { outcome: outcome ?? opening } : {}),
    tasks,
    bodyHash: specBodyHash(body),
    errors,
  };
}

const KIND_WORDS: [RegExp, CheckKind][] = [[/^(in the )?product$|^e2e$|^end[- ]to[- ]end$/i, 'product'], [/^(the )?tests?$|^unit$|^integration$/i, 'tests'], [/^(by )?hand$|^manual(ly)?$/i, 'hand']];

/** A check's line as its sentence, its kind of proof and its id: `The drawer opens (proof: in the product | id: drawer)`. */
function parseCheck(line: string, n: number): { text: string; kind: CheckKind | null; id: string } {
  let text = line;
  let kind: CheckKind | null = null;
  let id = '';
  const tail = /\s*\(([^()]*)\)\s*$/.exec(line);
  if (tail && /\b(?:proof|id)\s*:/i.test(tail[1])) {
    text = line.slice(0, tail.index).trim();
    for (const part of tail[1].split('|')) {
      const kv = /^\s*(proof|id)\s*:\s*(.*?)\s*$/i.exec(part);
      if (!kv) { continue; }
      if (kv[1].toLowerCase() === 'id') { id = kv[2].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40); } else { kind = KIND_WORDS.find(([words]) => words.test(kv[2]))?.[1] ?? null; }
    }
  }
  return { text, kind, id: id || `c${n}` };
}

/**
 * The fingerprint `agreed-hash` is compared with: the body without front matter, trimmed,
 * line endings normalised and acceptance ticks ignored (ticking an item off is progress,
 * not a change to what was agreed).
 */
export function specBodyHash(body: string): string {
  return fingerprint(body.replace(/\r\n/g, '\n').replace(/^(\s*[-*]\s+)\[[xX]\]/gm, '$1[ ]').trim());
}

// ---- Derived status and rollup -------------------------------------------------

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

const DONE: ReadonlySet<SliceStatus> = new Set(['verified', 'shipped']);
const pct = (n: number, d: number) => (d ? Math.round((n / d) * 100) : 0);

function read(file: string): string | undefined {
  // (a page Relay wrote from its store starts with a line of its own, which is no part of the plan)
  try { return withoutHeader(fs.readFileSync(file, 'utf8')); } catch { return undefined; }
}

/**
 * Why `abs` may not be read or written as part of the roadmap, or undefined when it may: it
 * must lie inside `<wsRoot>/.relay/`, with no symbolic link at `.relay` or below it (dangling
 * links included: `lstat` sees them), and the deepest folder that exists must resolve inside
 * the real `.relay/`. Parts not created yet are fine. Roadmap files name other files, so an
 * edited roadmap must not lead a read or a write out of the project's `.relay/`.
 */
export function outsideRelayReason(wsRoot: string, abs: string): string | undefined {
  const relayDir = nodePath.resolve(recordsRoot(wsRoot));
  const target = nodePath.resolve(abs);
  const rel = nodePath.relative(relayDir, target);
  if (!rel || rel === '..' || rel.startsWith(`..${nodePath.sep}`) || nodePath.isAbsolute(rel)) { return 'is outside .relay/'; }
  let deepest: string | undefined;
  let cur = relayDir;
  for (const part of ['', ...rel.split(nodePath.sep)]) {
    cur = part ? nodePath.join(cur, part) : cur;
    let st: fs.Stats;
    try { st = fs.lstatSync(cur); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') { break; }
      return 'could not be checked';
    }
    if (st.isSymbolicLink()) { return 'goes through a symbolic link'; }
    if (st.isDirectory()) { deepest = cur; }
  }
  if (deepest) {
    try {
      const realRelay = fs.realpathSync(relayDir);
      const real = fs.realpathSync(deepest);
      if (real !== realRelay && !real.startsWith(realRelay + nodePath.sep)) { return 'leads outside .relay/'; }
    } catch { return 'could not be checked'; }
  }
  return undefined;
}

/** A roadmap file's text, read only from inside `.relay/` (`outsideRelayReason`); else why not. */
export function readInRelay(wsRoot: string, abs: string): { text?: string; problem?: string } {
  const outside = outsideRelayReason(wsRoot, abs);
  if (outside) { return { problem: outside }; }
  const text = read(abs);
  return text === undefined ? { problem: 'not found' } : { text };
}

/**
 * A spec read and parsed from inside the project's `.relay/` (`outsideRelayReason`); else why
 * not. `specPath` is relative to the workspace root (or absolute).
 */
export function readSliceSpec(wsRoot: string, specPath: string): SliceSpec | string {
  const abs = recordPath(wsRoot, specPath);
  // (a project whose plan is in Relay's store: from its rows, never from the page)
  const stored = storedPlanOf(wsRoot);
  if (stored) {
    const got = specFromStore(stored.data(), projectRelative(wsRoot, abs), abs);
    return got.spec ?? `${posix(specPath)} ${got.problem}`;
  }
  const { text, problem } = readInRelay(wsRoot, abs);
  return text === undefined ? `${posix(specPath)} ${problem}` : parseSliceSpec(text, abs);
}

/**
 * Whether a slice should be ticked in its milestone's list by itself: not ticked yet, built and
 * checked (whether or not its work has reached main), and its work no longer waiting in a job's copy.
 */
export function shouldTickSlice(slice: Pick<SliceState, 'checked' | 'status' | 'receipt' | 'spec'>, workWaiting: boolean): boolean {
  return !slice.checked && (slice.status === 'verified' || slice.status === 'shipped') && receiptVerified(slice.receipt, slice.spec) && !workWaiting;
}

/**
 * A receipt that proves a slice works: the check passed and the critics approved (or nothing
 * needed review); and, when it holds acceptance results judged against the spec's current
 * body, every item met. Results judged against an older body are ignored. Acceptance results
 * only add a condition: they never stand in for the critics' approval.
 *
 * A project with no tests is not held to a passing run of them: when no check ran at all, the
 * reviewers' approval (and the acceptance items) is what proves it. A check that ran and failed
 * never counts, and nor does work that nobody reviewed.
 */
export function receiptVerified(r: RunReceipt | undefined, spec?: Pick<SliceSpec, 'bodyHash'>): boolean {
  if (!r || r.checkPassed === false || (r.verdict !== 'approved' && r.verdict !== 'clean')) { return false; }
  if (r.checkPassed === undefined && r.verdict !== 'approved') { return false; }
  const acc = r.acceptance;
  if (acc && spec && acc.spec === spec.bodyHash) { return acc.met === acc.total; }
  // Results judged against an older body: an edit to the spec must not turn items that were not met into a pass
  if (acc && spec && acc.met !== acc.total) { return false; }
  return true;
}

/**
 * Whether a receipt is evidence a slice can be judged by: it lists changed files, has a check
 * outcome, a verdict other than `unreviewed`, or acceptance results. A turn that only asked or
 * answered is not, so it cannot take `verified` away; one that changed files is, since its
 * changes landed after any review.
 */
export function receiptIsEvidence(r: RunReceipt): boolean {
  return r.files.length > 0 || r.checkPassed !== undefined || r.verdict !== 'unreviewed' || !!r.acceptance;
}

/**
 * One slice's status, first that applies: building (a chat or task runs it), shipped (ticked,
 * or a verified receipt whose run made commits now on main), verified (its newest evidence
 * receipt is, `receiptIsEvidence`), drifted (agreed, then edited), agreed, draft. Reads no
 * file and starts no process: it works from the receipts already given.
 */
export function deriveSliceStatus(entry: SliceEntry, specPath: string, spec: SliceSpec | undefined, opts: RoadmapOptions): { status: SliceStatus; receipt?: RunReceipt } {
  const receipt = opts.receipts?.find(r => r.spec === specPath && receiptIsEvidence(r));
  const active = opts.activeSpecs;
  const slug = nodePath.posix.basename(specPath, '.md');
  if (active && (active.has(specPath) || active.has(entry.specFile) || active.has(slug))) { return { status: 'building', receipt }; }
  if (opts.merged?.has(specPath)) { return { status: 'shipped', receipt }; }
  const committed = !!receipt?.headSha && receipt.headSha !== receipt.baseSha;
  const verified = receiptVerified(receipt, spec);
  const recordSaysNot = !!opts.unfinished?.has(specPath);
  if (!recordSaysNot && (entry.checked || (verified && committed && !!opts.isAncestorOfMain?.(receipt!.headSha!)))) { return { status: 'shipped', receipt }; }
  if (verified) { return { status: 'verified', receipt }; }
  if (spec?.agreedHash) { return { status: spec.agreedHash === spec.bodyHash ? 'agreed' : 'drifted', receipt }; }
  return { status: 'draft', receipt };
}

/** A milestone's slices with status, unblocked flags and counts. */
export function rollUpMilestone(root: string, roadmap: MilestoneRoadmap, opts: RoadmapOptions = {}, specOf?: (specPath: string, abs: string) => { spec?: SliceSpec; problem?: string }): Omit<MilestoneState, 'id' | 'title'> {
  const dir = nodePath.dirname(roadmap.file);
  const slices: SliceState[] = roadmap.slices.map(entry => {
    const abs = nodePath.resolve(dir, entry.specFile);
    const specPath = projectRelative(root, abs);
    // (`specOf`: a slice's plan from Relay's store; without it, from its file, as always)
    const given = specOf?.(specPath, abs);
    const { text, problem } = given ? { text: given.spec ? '' : undefined, problem: given.problem } : readInRelay(root, abs);
    const spec = given ? given.spec : text === undefined ? undefined : parseSliceSpec(text, abs);
    if (text === undefined) { roadmap.errors.push(`line ${entry.line}: spec ${entry.specFile} ${problem}`); }
    for (const e of spec?.errors ?? []) { roadmap.errors.push(`${entry.specFile}: ${e}`); }
    return { ...entry, specPath, spec, ...deriveSliceStatus(entry, specPath, spec, opts), unblocked: false };
  });
  const byName = (dep: string) => slices.find(s => s.specFile === dep || s.specPath === dep || nodePath.posix.basename(s.specFile) === nodePath.posix.basename(dep));
  for (const s of slices) {
    s.unblocked = s.depends.every(d => {
      const dep = byName(d);
      if (!dep) { roadmap.errors.push(`line ${s.line}: depends on ${d}, which is not a slice of this milestone`); }
      // (done means merged: one that is only approved, or waits for review or a merge, is not yet in what this one builds on)
      return !!dep && dep.status === 'shipped';
    });
  }
  const done = slices.filter(s => DONE.has(s.status)).length;
  const unblockedSlices = slices.filter(s => s.unblocked && !DONE.has(s.status)).map(s => s.specFile);
  let derivedStatus: DerivedMilestoneStatus | undefined;
  if (slices.length && slices.every(s => s.status === 'shipped')) { derivedStatus = 'shipped'; } else if (slices.length && done === slices.length) { derivedStatus = 'verified'; } else if (slices.some(s => s.status !== 'draft' && s.status !== 'agreed' && s.status !== 'drifted')) { derivedStatus = 'active'; }
  return { roadmap, slices, totalSlices: slices.length, shippedOrVerifiedCount: done, progressPct: pct(done, slices.length), unblockedSlices, derivedStatus };
}

/**
 * The workspace's roadmap, all three levels, with derived statuses rolled up from slices to
 * milestones to the project. Milestone roadmaps in `.relay/milestones/*` not linked from the
 * project roadmap are included too. Missing files give an empty result, never a throw.
 */
export function loadWorkspaceRoadmap(wsRoot: string, opts: RoadmapOptions = {}): WorkspaceRoadmap {
  // The ONE reader of a plan. A project whose plan is in Relay's store is read from its rows (rule 2: its pages are
  // written from the store and never read back); any other from its files, as always
  const stored = storedPlanOf(wsRoot);
  return stored ? roadmapFromStore(wsRoot, stored.data(), opts) : roadmapFromFiles(wsRoot, opts);
}

/** The roadmap as the project's plan files say it: today's reading, and what a move into the store is compared with. */
export function roadmapFromFiles(wsRoot: string, opts: RoadmapOptions = {}): WorkspaceRoadmap {
  const errors: string[] = [];
  const projectFile = nodePath.join(recordsRoot(wsRoot), 'roadmap.md');
  const projectRead = readInRelay(wsRoot, projectFile);
  const projectText = projectRead.text;
  if (projectRead.problem && projectRead.problem !== 'not found') { errors.push(`roadmap.md ${projectRead.problem}`); }
  const project = projectText === undefined ? undefined : parseProjectRoadmap(projectText, projectFile);
  if (project) { errors.push(...project.errors.map(e => `roadmap.md: ${e}`)); }
  const milestones: MilestoneState[] = [];
  const seen = new Set<string>();
  const add = (base: Partial<ProjectMilestone> & { id: string; title: string }, roadmapAbs?: string) => {
    let roadmap: MilestoneRoadmap | undefined;
    if (roadmapAbs) {
      const { text, problem } = readInRelay(wsRoot, roadmapAbs);
      if (text === undefined) { errors.push(`${base.id}: sub-roadmap ${projectRelative(wsRoot, roadmapAbs)} ${problem}`); } else { roadmap = parseMilestoneRoadmap(text, roadmapAbs); seen.add(nodePath.resolve(roadmapAbs)); }
    }
    const rolled = roadmap ? rollUpMilestone(wsRoot, roadmap, opts) : { slices: [], totalSlices: 0, shippedOrVerifiedCount: 0, progressPct: 0, unblockedSlices: [] };
    const roadmapPath = roadmapAbs ? projectRelative(wsRoot, roadmapAbs) : undefined;
    if (roadmap) { errors.push(...roadmap.errors.map(e => `${roadmapPath}: ${e}`)); }
    const declared = base.status;
    milestones.push({ ...base, ...rolled, roadmapPath, derivedStatus: rolled.totalSlices ? rolled.derivedStatus ?? declared : declared });
  };
  const milestonesDir = nodePath.join(recordsRoot(wsRoot), 'milestones');
  let extra: string[] = [];
  try { extra = fs.readdirSync(milestonesDir).filter(n => fs.existsSync(nodePath.join(milestonesDir, n, 'roadmap.md'))).sort(); } catch { /* none */ }
  // A milestone with no link to its list still owns the folder named after it (or whose list names it)
  const names = (n: string) => [n, parseFrontMatter(readInRelay(wsRoot, nodePath.join(milestonesDir, n, 'roadmap.md')).text ?? '').meta.milestone ?? ''].map(v => v.toLowerCase());
  const same = (a: string, b: string) => !!a && (a === b.toLowerCase() || a === slugOf(b));
  for (const m of project?.milestones ?? []) {
    const folder = m.subRoadmap ? undefined : extra.find(n => names(n).some(v => same(v, m.id) || same(v, m.title)));
    add(m, m.subRoadmap ? recordPath(wsRoot, m.subRoadmap) : folder ? nodePath.resolve(milestonesDir, folder, 'roadmap.md') : undefined);
  }
  for (const n of extra) {
    const abs = nodePath.resolve(milestonesDir, n, 'roadmap.md');
    if (seen.has(abs)) { continue; }
    const text = readInRelay(wsRoot, abs).text ?? '';
    const fm = parseFrontMatter(text).meta;
    add({ id: fm.milestone || n, title: fm.title || /^#\s+(.+?)\s*$/m.exec(text)?.[1] || n }, abs);
  }
  const total = milestones.reduce((s, m) => s + m.totalSlices, 0);
  const done = milestones.reduce((s, m) => s + m.shippedOrVerifiedCount, 0);
  return { root: wsRoot, project, milestones, totalSlices: total, shippedOrVerifiedCount: done, progressPct: pct(done, total), errors };
}

/** A slice's plan as the store's rows hold it, in the shape its file was read into; or why there is none. */
function specFromStore(data: PlanData, specPath: string, abs: string): { spec?: SliceSpec; problem?: string } {
  const row: PlanSpec | undefined = data.specs.find((spec) => spec.path === specPath);
  if (!row || row.problem !== null) {
    return { problem: row?.problem ?? 'not found' };
  }
  return {
    spec: {
      file: abs, title: row.title, milestone: row.milestone ?? undefined, slice: row.slice ?? undefined, issue: row.issue ?? undefined,
      agreedHash: row.agreedHash ?? undefined,
      lanes: [...row.lanes],
      reviewers: [...row.reviewers],
      ...(row.follows ? { follows: row.follows } : {}),
      ...(row.reverts ? { reverts: row.reverts } : {}),
      ...(row.restoreData ? { restoreData: row.restoreData } : {}),
      acceptance: row.checks.map((check) => ({ checked: check.checked, text: check.text, kind: check.kind, id: check.id })),
      ...(row.outcome !== null ? { outcome: row.outcome } : {}),
      tasks: row.tasks.map((task) => ({ checked: task.checked, text: task.text })),
      bodyHash: row.bodyHash,
      errors: [...row.errors],
    },
  };
}

/** A milestone's list as the store's rows hold it, in the shape its file was read into. Made afresh each time: rolling it up adds to its errors. */
function listFromStore(list: PlanList, abs: string): MilestoneRoadmap {
  const plannedSlices = list.plannedSlices ?? undefined;
  const slices: SliceEntry[] = list.slices.map((slice) => ({ specFile: slice.specFile, title: slice.title, checked: slice.checked, depends: [...slice.depends], lanes: [...slice.lanes], line: slice.line }));
  return { file: abs, title: list.title, milestone: list.milestone ?? undefined, plannedSlices, slices, expandedDelta: plannedSlices ? slices.length - plannedSlices : undefined, errors: [...list.errors] };
}

/**
 * The roadmap of a project whose plan is in Relay's store, built from its rows in the same shape, with the same
 * rules, as `roadmapFromFiles` builds it from files: which list a milestone has, which lists stand as milestones of
 * their own, what is wrong, and every status rolled up. Nothing is parsed, and no plan file is read.
 */
export function roadmapFromStore(wsRoot: string, data: PlanData, opts: RoadmapOptions = {}): WorkspaceRoadmap {
  const errors: string[] = [];
  const projectFile = nodePath.join(recordsRoot(wsRoot), 'roadmap.md');
  if (data.project.problem && data.project.problem !== 'not found') { errors.push(`roadmap.md ${data.project.problem}`); }
  const project: ProjectRoadmap | undefined = !data.project.hasRoadmap ? undefined : {
    file: projectFile, title: data.project.title, updated: data.project.updated ?? undefined,
    milestones: data.milestones.map((row) => ({ id: row.id, title: row.title, meta: { ...row.meta }, summary: [...row.summary], line: row.line, ...(row.status ? { status: row.status as MilestoneStatus } : {}), ...(row.subRoadmap !== null ? { subRoadmap: row.subRoadmap } : {}) })),
    errors: [...data.project.errors],
  };
  if (project) { errors.push(...project.errors.map(e => `roadmap.md: ${e}`)); }
  const lists = new Map(data.lists.map((list) => [list.path, list]));
  const specOf = (specPath: string, abs: string) => specFromStore(data, specPath, abs);
  const milestones: MilestoneState[] = [];
  const seen = new Set<string>();
  const add = (base: Partial<ProjectMilestone> & { id: string; title: string }, roadmapAbs?: string) => {
    let roadmap: MilestoneRoadmap | undefined;
    if (roadmapAbs) {
      const list = lists.get(projectRelative(wsRoot, roadmapAbs));
      if (!list || list.problem !== null) { errors.push(`${base.id}: sub-roadmap ${projectRelative(wsRoot, roadmapAbs)} ${list?.problem ?? 'not found'}`); } else { roadmap = listFromStore(list, roadmapAbs); seen.add(nodePath.resolve(roadmapAbs)); }
    }
    const rolled = roadmap ? rollUpMilestone(wsRoot, roadmap, opts, specOf) : { slices: [], totalSlices: 0, shippedOrVerifiedCount: 0, progressPct: 0, unblockedSlices: [] };
    const roadmapPath = roadmapAbs ? projectRelative(wsRoot, roadmapAbs) : undefined;
    if (roadmap) { errors.push(...roadmap.errors.map(e => `${roadmapPath}: ${e}`)); }
    const declared = base.status;
    milestones.push({ ...base, ...rolled, roadmapPath, derivedStatus: rolled.totalSlices ? rolled.derivedStatus ?? declared : declared });
  };
  const milestonesDir = nodePath.join(recordsRoot(wsRoot), 'milestones');
  // (the lists that stand in a folder of their own under milestones/, by that folder's name, as a folder listing gives them)
  const folders = new Map(data.lists.filter((list) => list.present).map((list) => [/^\.relay\/milestones\/([^/]+)\/roadmap\.md$/.exec(list.path)?.[1], list] as const).filter((entry): entry is readonly [string, PlanList] => !!entry[0]));
  const extra = [...folders.keys()].sort();
  const names = (n: string) => [n, folders.get(n)?.milestone ?? ''].map(v => v.toLowerCase());
  const same = (a: string, b: string) => !!a && (a === b.toLowerCase() || a === slugOf(b));
  for (const m of project?.milestones ?? []) {
    const folder = m.subRoadmap ? undefined : extra.find(n => names(n).some(v => same(v, m.id) || same(v, m.title)));
    add(m, m.subRoadmap ? recordPath(wsRoot, m.subRoadmap) : folder ? nodePath.resolve(milestonesDir, folder, 'roadmap.md') : undefined);
  }
  for (const n of extra) {
    const abs = nodePath.resolve(milestonesDir, n, 'roadmap.md');
    if (seen.has(abs)) { continue; }
    const list = folders.get(n) as PlanList;
    add({ id: list.milestone || n, title: list.ownTitle || n }, abs);
  }
  const total = milestones.reduce((s, m) => s + m.totalSlices, 0);
  const done = milestones.reduce((s, m) => s + m.shippedOrVerifiedCount, 0);
  return { root: wsRoot, project, milestones, totalSlices: total, shippedOrVerifiedCount: done, progressPct: pct(done, total), errors };
}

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

/**
 * Tick (or untick) a slice's line in its milestone roadmap. Only ever called from the user's
 * click (`relay.roadmap.tickSlice`): a run never ticks a slice by itself. Returns whether the
 * file changed, or an error.
 */
export function tickSliceChecklistItem(roadmapFilePath: string, specFile: string, checked: boolean, files?: PlanFiles): { ok: boolean; changed: boolean; error?: string } {
  // (`files`: where the project's plan pages are, when that is Relay's store; without it, the file itself)
  const text = files ? ((): string | undefined => { try { return files.exists(roadmapFilePath) ? files.read(roadmapFilePath) : undefined; } catch { return undefined; } })() : read(roadmapFilePath);
  if (text === undefined) { return { ok: false, changed: false, error: `${roadmapFilePath} not found` }; }
  const want = posix(specFile);
  let found = false;
  let changed = false;
  const lines = text.split(/(\r?\n)/);
  for (let i = 0; i < lines.length; i += 2) {
    const m = /^(\s*[-*]\s+\[)([ xX])(\]\s+`?)([^\s`]+?\.md)(?=[`\s]|$)/.exec(lines[i]);
    if (!m || posix(m[4]) !== want) { continue; }
    found = true;
    const mark = checked ? 'x' : ' ';
    if ((m[2] !== ' ') !== checked) {
      lines[i] = `${m[1]}${mark}${lines[i].slice(m[1].length + 1)}`;
      changed = true;
    }
  }
  if (!found) { return { ok: false, changed: false, error: `${specFile} is not a slice in ${nodePath.basename(roadmapFilePath)}` }; }
  if (changed) {
    try { if (files) { files.write(roadmapFilePath, lines.join('')); } else { fs.writeFileSync(roadmapFilePath, lines.join('')); } } catch (e) { return { ok: false, changed: false, error: e instanceof Error ? e.message : String(e) }; }
  }
  return { ok: true, changed };
}

/** How a slice's plan is written, said to every agent that reads the roadmap, so a plan reads the same whoever wrote it and however it was asked for. */
export const SLICE_PLAN_FORMAT = [
  '## How to write a slice\'s plan',
  '',
  'A slice\'s plan (its spec file) says what to build and where, and has these three sections, which the user reads before agreeing it:',
  '',
  '- `## Outcome`: one sentence, in the user\'s words, on what they will be able to do or see when it is done. Not how it is built.',
  '- `## Acceptance`: the checks that say what done means, written before any code, one per line: `- [ ] A sentence that can be checked (proof: tests | id: short-name)`. "proof" is `tests` (a test covers it), `in the product` (it is seen in the running product) or `by hand`; "id" is a short name that stays the same when the sentence is reworded.',
  '- `## Tasks`: the work in order, three to seven `- [ ] ...` lines; its builder ticks them as it goes.',
  '',
  'What you write under .relay/ appears on the user\'s Roadmap by itself. Do not ask them whether to go ahead with a plan: they agree each slice there. A choice they must make about a slice belongs in that slice\'s plan.',
].join('\n');

/** The same, for a project whose plan is in Relay's store: its pages are written by Relay, and the plan is changed only through the tools. */
export const SLICE_PLAN_FORMAT_IN_STORE = [
  ...SLICE_PLAN_FORMAT.split('\n').slice(0, -1),
  'This project\'s plan is kept in Relay\'s own store. Change it only with the tools: milestone_save for a milestone, slice_save for a slice and its plan, slice_remove and milestone_remove to take one away. The pages under .relay/ (roadmap.md, a milestone\'s roadmap.md, a slice\'s plan) are written by Relay from its store so they can be read: a change made in one of those files is not read, and is written over. What you save appears on the user\'s Roadmap by itself. Do not ask them whether to go ahead with a plan. A choice they must make about a slice belongs in that slice\'s plan.',
].join('\n');

/** How a slice's plan is written, as an agent in this project is told it. */
export function slicePlanFormat(wsRoot: string): string {
  return storedPlanOf(wsRoot) ? SLICE_PLAN_FORMAT_IN_STORE : SLICE_PLAN_FORMAT;
}

/** A milestone's roadmap without the line that lists one slice; undefined when it lists no such slice. */
export function withoutSliceLine(text: string, specFile: string): string | undefined {
  const want = posix(specFile);
  const lines = text.split(/(\r?\n)/);
  let found = false;
  for (let i = lines.length - (lines.length % 2 ? 1 : 2); i >= 0; i -= 2) {
    const m = /^\s*[-*]\s+\[[ xX]\]\s+`?([^\s`]+?\.md)(?=[`\s]|$)/.exec(lines[i]);
    if (m && posix(m[1]) === want) {
      lines.splice(i, 2);
      found = true;
    }
  }
  return found ? lines.join('') : undefined;
}

/** The project's roadmap without one milestone: its heading and everything under it, up to the next milestone. Undefined when it has no such milestone. */
export function withoutMilestone(text: string, id: string): string | undefined {
  const lines = text.split(/\r?\n/);
  const idOf = (line: string) => {
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    return h2 ? (/^(\S+?):\s+(.+)$/.exec(h2[1])?.[1] ?? slugOf(h2[1])) : undefined;
  };
  const start = lines.findIndex((line) => idOf(line) === id);
  if (start < 0) {
    return undefined;
  }
  const next = lines.findIndex((line, index) => index > start && /^##\s/.test(line));
  const kept = [...lines.slice(0, start), ...(next < 0 ? [] : lines.slice(next))];
  return `${kept.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '')}\n`;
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

const ICON: Record<SliceStatus, string> = { draft: '○', agreed: '◐', drifted: '△', building: '▶', verified: '✓', shipped: '●' };

/**
 * The roadmap as a short Markdown summary (the `roadmap_status` tool): milestones with
 * progress, each slice's status and dependencies, what can start now, and recent receipts.
 * Structure only: titles and paths from the roadmap files, never spec bodies.
 */
export function formatRoadmapStatus(roadmap: WorkspaceRoadmap, receipts: readonly RunReceipt[] = [], maxReceipts = 5): string {
  if (!roadmap.project && !roadmap.milestones.length) {
    return 'This project has no roadmap yet (`.relay/roadmap.md` and `.relay/milestones/<id>/roadmap.md`).';
  }
  const out: string[] = [`# ${roadmap.project?.title || 'Roadmap'}`, ''];
  out.push(`${roadmap.shippedOrVerifiedCount}/${roadmap.totalSlices} slices verified or shipped (${roadmap.progressPct}%).`, '');
  for (const m of roadmap.milestones) {
    out.push(`## ${m.id}: ${m.title} [${milestoneStanding(m).label}]`);
    if (!m.roadmap) {
      out.push('', m.status === 'scoped' || m.status === 'horizon' ? '_No slices yet. It can be planned from the Plan tab when the user wants to start it._' : '_No slices yet. It needs planning: the user can do that from the Plan tab._', '');
      continue;
    }
    const delta = m.roadmap.expandedDelta ? ` (planned ${m.roadmap.plannedSlices}, ${m.roadmap.expandedDelta > 0 ? '+' : ''}${m.roadmap.expandedDelta})` : '';
    out.push('', `${m.shippedOrVerifiedCount}/${m.totalSlices} done, ${m.progressPct}%${delta}. Roadmap: \`${m.roadmapPath}\``, '');
    for (const s of m.slices) {
      const deps = s.depends.length ? `; depends: ${s.depends.join(', ')}` : '';
      const lanes = s.lanes.length ? `; lanes: ${s.lanes.join(', ')}` : '';
      const ready = !DONE.has(s.status) && s.status !== 'building' ? (s.unblocked ? '; ready' : '; blocked') : '';
      const acc = s.receipt?.acceptance ? `; acceptance ${s.receipt.acceptance.met}/${s.receipt.acceptance.total}` : '';
      out.push(`- ${ICON[s.status]} ${s.status} \`${s.specPath}\` — ${s.title}${deps}${lanes}${acc}${ready}`);
    }
    if (m.unblockedSlices.length) { out.push('', `Can start now: ${m.unblockedSlices.map(f => `\`${f}\``).join(', ')}`); }
    out.push('');
  }
  if (receipts.length) {
    out.push('## Recent run receipts', '', ...receipts.slice(0, maxReceipts).map(r => `- ${receiptLine(r)}`), '');
  }
  if (roadmap.errors.length) {
    out.push('## Problems in the roadmap files', '', ...roadmap.errors.slice(0, 10).map(e => `- ${e}`), '');
  }
  return out.join('\n').trimEnd();
}
