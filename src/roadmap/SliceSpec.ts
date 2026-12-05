import { fingerprint } from '../utils/Logger';
import type { PlanData, PlanSpec } from '../shared/planData';
import { isSliceKind, SLICE_KINDS, type SliceKind } from '../shared/sliceKinds';
import { parseFrontMatter, parseList, posix } from './frontMatter';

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
  /** What it is (`kind:`); none for a slice planned before kinds, or one Relay wrote itself. */
  kind?: SliceKind;
  /** The done slice it changes, by its plan's path (`follows:`, made by Request changes, stage 5). */
  follows?: string;
  /** The done slice it takes back out, by its plan's path (`reverts:`, made by Revert, stage 5). */
  reverts?: string;
  /** For a revert: the backup of the owner's data to put back once it is added (`restore-data:`, the owner's choice). */
  restoreData?: string;
  /** The decision and the investigation it came from, by their ids ("M13/d2", "M13/i1"): `from-decision:`, `from-investigation:`. */
  fromDecision?: string;
  fromInvestigation?: string;
  /** Fingerprint of the body (front matter left out, acceptance ticks ignored). */
  bodyHash: string;
  errors: string[];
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
  if (meta.kind && !isSliceKind(meta.kind)) { errors.push(`kind: "${meta.kind}" is not one of ${SLICE_KINDS.join(', ')}`); }
  return {
    file: filePath, title, milestone: meta.milestone, slice: meta.slice, issue: meta.issue,
    agreedHash: meta['agreed-hash'] || undefined,
    lanes: parseList(meta.lanes),
    reviewers: parseList(meta.reviewers),
    ...(isSliceKind(meta.kind) ? { kind: meta.kind } : {}),
    ...(meta.follows ? { follows: posix(meta.follows) } : {}),
    ...(meta.reverts ? { reverts: posix(meta.reverts) } : {}),
    ...(meta['restore-data'] ? { restoreData: meta['restore-data'] } : {}),
    ...fromLinks(meta),
    acceptance,
    ...(outcome ?? opening ? { outcome: outcome ?? opening } : {}),
    tasks,
    bodyHash: specBodyHash(body),
    errors,
  };
}

export const KIND_WORDS: [RegExp, CheckKind][] = [[/^(in the )?product$|^e2e$|^end[- ]to[- ]end$/i, 'product'], [/^(the )?tests?$|^unit$|^integration$/i, 'tests'], [/^(by )?hand$|^manual(ly)?$/i, 'hand']];

/** A check's line as its sentence, its kind of proof and its id: `The drawer opens (proof: in the product | id: drawer)`. */
export function parseCheck(line: string, n: number): { text: string; kind: CheckKind | null; id: string } {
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

/** A slice's plan as the store's rows hold it, in the shape its file was read into; or why there is none. */
export function specFromStore(data: PlanData, specPath: string, abs: string): { spec?: SliceSpec; problem?: string } {
  const row: PlanSpec | undefined = data.specs.find((spec) => spec.path === specPath);
  if (!row || row.problem !== null) {
    return { problem: row?.problem ?? 'not found' };
  }
  const { meta } = parseFrontMatter(row.front);
  const kind = meta.kind;
  return {
    spec: {
      file: abs, title: row.title, milestone: row.milestone ?? undefined, slice: row.slice ?? undefined, issue: row.issue ?? undefined,
      agreedHash: row.agreedHash ?? undefined,
      lanes: [...row.lanes],
      reviewers: [...row.reviewers],
      ...(isSliceKind(kind) ? { kind } : {}),
      ...(row.follows ? { follows: row.follows } : {}),
      ...(row.reverts ? { reverts: row.reverts } : {}),
      ...(row.restoreData ? { restoreData: row.restoreData } : {}),
      ...fromLinks(meta),
      acceptance: row.checks.map((check) => ({ checked: check.checked, text: check.text, kind: check.kind, id: check.id })),
      ...(row.outcome !== null ? { outcome: row.outcome } : {}),
      tasks: row.tasks.map((task) => ({ checked: task.checked, text: task.text })),
      bodyHash: row.bodyHash,
      errors: [...row.errors],
    },
  };
}

/** The decision and the investigation a plan's front matter says it came from, either, both or neither. */
function fromLinks(meta: Record<string, string>): Pick<SliceSpec, 'fromDecision' | 'fromInvestigation'> {
  return { ...(meta['from-decision'] ? { fromDecision: meta['from-decision'] } : {}), ...(meta['from-investigation'] ? { fromInvestigation: meta['from-investigation'] } : {}) };
}

/** What the plan view says of a slice's links and kind: what it follows, what it reverts, what it came from, what it is. */
export function sliceLinks(spec: SliceSpec | undefined): { follows: string | null; reverts: string | null; fromDecision?: string; fromInvestigation?: string; kind: SliceKind | null } {
  // (what it came from only when it says: a slice from nothing has neither key)
  return { follows: spec?.follows ?? null, reverts: spec?.reverts ?? null, ...fromLinks({ 'from-decision': spec?.fromDecision ?? '', 'from-investigation': spec?.fromInvestigation ?? '' }), kind: spec?.kind ?? null };
}
