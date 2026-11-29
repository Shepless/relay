import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { useStoredPlans, type PlanFiles, type StoredPlan } from '../roadmap/PlanFiles';
import { listRunReceipts } from '../roadmap/Receipts';
import { parseMilestoneRoadmap, parseProjectRoadmap, parseSliceSpec, readInRelay, roadmapFromFiles, roadmapFromStore, type WorkspaceRoadmap } from '../roadmap/Roadmap';
import { projectRelative, recordPath, recordsRoot } from '../runtime/records';
import type { Runtime } from '../runtime/Runtime';
import { PAGE_HEADER, type PlanData, type PlanList, type PlanMilestone, type PlanProject, type PlanSpec } from '../shared/planData';
import { parseFrontMatter } from '../utils/FrontMatter';

/**
 * The plan in Relay's store (docs/plans/relay-core.md, rule 2, stage 4): THE module through which a project's plan is
 * moved into the store, changed there, and written out as pages. The rows themselves are the engine's
 * (`runtime.planRows`); what they mean in markdown is decided here, and nowhere else.
 *
 * - **Bringing a project over, once** (`move`). Its plan files are read with today's reader; the rows are written;
 *   they are read back through the store's reader and compared with the files' reading, field by field, and every
 *   page is checked to come back word for word. Only when nothing differs is the project switched (`planRows.moved`).
 *   The files as they were are kept beside the records, in `plan-files-before-move/`. Otherwise nothing is switched,
 *   every difference is logged, and a note says so in plain words.
 * - **A change** is made to a page's text put together from the rows (`files`), by the same functions with the same
 *   refusals as for a project whose plan is files (`RoadmapEdit`, `SpecAgree`, the ticks), and the changed page becomes
 *   rows again in one transaction. No file is read.
 * - **Pages** are written from the rows after every change (`writePages`), under the records where they always were,
 *   each starting with a line that says changes made there are not read. A page somebody changed by hand is written
 *   over, and a note says so.
 * - **Switching back** (`back`) puts the kept files in place and takes the project's rows out of the store.
 */

/**
 * Whether projects on the new core are moved into the store by themselves (at start, and when the new core is turned
 * on). Every way a plan is changed goes through the store for a moved project, so this is on.
 */
export const MOVE_PLANS = true;

/** Where the plan files as they were before a move are kept, beside the records. */
export const KEPT = 'plan-files-before-move';
/** Where the pages as they stood are put when a project is switched back to its files. */
export const KEPT_PAGES = 'plan-pages-before-switching-back';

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

function projectRows(text: string, file: string): { project: PlanProject; milestones: PlanMilestone[] } {
  const parsed = parseProjectRoadmap(text, file);
  const { head, parts } = cut(text, parsed.milestones.map((milestone) => milestone.line));
  return {
    project: { hasRoadmap: true, problem: null, title: parsed.title, updated: parsed.updated ?? null, head, errors: [...parsed.errors] },
    milestones: parsed.milestones.map((milestone, index) => ({ id: milestone.id, title: milestone.title, status: milestone.status ?? null, subRoadmap: milestone.subRoadmap ?? null, meta: { ...milestone.meta }, summary: [...milestone.summary], line: milestone.line, section: parts[index] })),
  };
}

function listRows(text: string, rel: string, file: string, before?: PlanList): PlanList {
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

function specRows(text: string, rel: string, file: string): PlanSpec {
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

const projectText = (data: PlanData): string => data.project.head + data.milestones.map((milestone) => milestone.section).join('');
const listText = (list: PlanList): string => list.slices.map((slice) => slice.lead + slice.lineText).join('') + list.tail;
const specText = (spec: PlanSpec): string => spec.front + spec.body;

const ROADMAP = '.relay/roadmap.md';
const hashOf = (text: string): string => createHash('sha1').update(text).digest('hex');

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
function refusalSaid(found: string[], read: WorkspaceRoadmap): string {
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

// ---- The store ------------------------------------------------------------------------------------------------

export interface PlanStoreLog {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
}

export function planStore(runtime: Runtime, log: PlanStoreLog = { info: () => undefined, warn: () => undefined }, /** The agent in charge, whose chat Relay's notes are left in. */ lead: () => string | undefined = () => undefined) {
  const rows = runtime.planRows;
  /** The path of the plan a line of a list names, from the list's own folder. */
  const specPathOf = (root: string) => (listPath: string, specFile: string) => projectRelative(root, path.resolve(path.dirname(recordPath(root, listPath)), specFile));
  /** A note of Relay's that only says what it did: no buttons. */
  const say = (root: string, id: string, text: string): void => {
    try {
      if (runtime.projectChats.post(root, { id, text, actions: [] }, lead())) {
        runtime.projectChats.settle(root, id, { state: 'done' });
      }
    } catch {
      // (no chat can be made for it yet: it is in the log)
    }
  };

  /** The plan as the files hold it, as rows: every fact from today's reading of them, and each page's own words. */
  const fromFiles = (root: string, read: WorkspaceRoadmap): PlanData => {
    const projectFile = path.join(recordsRoot(root), 'roadmap.md');
    const page = readInRelay(root, projectFile);
    const top = page.text === undefined ? { project: { hasRoadmap: false, problem: page.problem && page.problem !== 'not found' ? page.problem : null, title: '', updated: null, head: '', errors: [] } satisfies PlanProject, milestones: [] } : projectRows(page.text, projectFile);
    // Every list the reading named (a milestone's own, or one it was told of), and every folder under milestones/ that holds one
    const listPaths = new Set(read.milestones.map((milestone) => milestone.roadmapPath).filter((listed): listed is string => !!listed));
    const milestonesDir = path.join(recordsRoot(root), 'milestones');
    try {
      for (const name of fs.readdirSync(milestonesDir)) {
        if (fs.existsSync(path.join(milestonesDir, name, 'roadmap.md'))) {
          listPaths.add(projectRelative(root, path.join(milestonesDir, name, 'roadmap.md')));
        }
      }
    } catch {
      // (no milestones folder)
    }
    const lists: PlanList[] = [];
    const specs = new Map<string, PlanSpec>();
    const unreadable = (rel: string, problem: string): PlanSpec => ({ path: rel, problem, title: '', milestone: null, slice: null, issue: null, agreedHash: null, lanes: [], reviewers: [], follows: null, reverts: null, restoreData: null, outcome: null, bodyHash: '', errors: [], checks: [], tasks: [], front: '', body: '', revision: 1, createdAt: 0, updatedAt: 0 });
    for (const rel of [...listPaths].sort()) {
      const file = recordPath(root, rel);
      const got = readInRelay(root, file);
      const present = fs.existsSync(file);
      if (got.text === undefined) {
        // (not there at all: the store says "not found" of a list it has no row for, as the files do)
        if (present || got.problem !== 'not found') {
          lists.push({ path: rel, problem: got.problem ?? 'not found', present, title: '', milestone: null, ownTitle: null, plannedSlices: null, errors: [], slices: [], tail: '' });
        }
        continue;
      }
      const list = listRows(got.text, rel, file);
      lists.push(list);
      for (const slice of list.slices) {
        const specPath = specPathOf(root)(rel, slice.specFile);
        if (specs.has(specPath)) {
          continue;
        }
        const specFile = recordPath(root, specPath);
        const spec = readInRelay(root, specFile);
        if (spec.text !== undefined) {
          specs.set(specPath, specRows(spec.text, specPath, specFile));
        } else if (spec.problem && spec.problem !== 'not found') {
          specs.set(specPath, unreadable(specPath, spec.problem));
        }
      }
    }
    return { project: top.project, milestones: top.milestones, lists, specs: [...specs.values()] };
  };

  /** What is counted of a plan, for the line that says a move went through. */
  const counts = (read: WorkspaceRoadmap) => ({ milestones: read.milestones.length, slices: read.totalSlices, checks: read.milestones.reduce((sum, milestone) => sum + milestone.slices.reduce((inner, slice) => inner + (slice.spec?.acceptance.length ?? 0), 0), 0) });

  /**
   * Copies the plan's own files as they are, beside the records: the roadmap, every markdown file under milestones/,
   * and every page of the plan that is kept somewhere else in the records (a list its milestone names by its path).
   */
  const keepFiles = (root: string, into: string, pages: Iterable<string>): number => {
    const records = recordsRoot(root);
    const target = path.join(records, into);
    fs.rmSync(target, { recursive: true, force: true });
    const copied = new Set<string>();
    const copy = (rel: string) => {
      if (copied.has(rel) || !fs.existsSync(path.join(records, rel))) {
        return;
      }
      fs.mkdirSync(path.dirname(path.join(target, rel)), { recursive: true });
      fs.copyFileSync(path.join(records, rel), path.join(target, rel));
      copied.add(rel);
    };
    if (fs.existsSync(path.join(records, 'roadmap.md'))) {
      copy('roadmap.md');
    }
    const walk = (rel: string) => {
      for (const entry of fs.readdirSync(path.join(records, rel), { withFileTypes: true })) {
        const inside = path.join(rel, entry.name);
        if (entry.isDirectory()) {
          walk(inside);
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
          copy(inside);
        }
      }
    };
    if (fs.existsSync(path.join(records, 'milestones'))) {
      walk('milestones');
    }
    for (const page of pages) {
      const inRecords = path.relative(records, recordPath(root, page));
      if (!inRecords.startsWith('..') && !path.isAbsolute(inRecords)) {
        copy(inRecords);
      }
    }
    fs.mkdirSync(target, { recursive: true });
    return copied.size;
  };

  /**
   * Writes the plan's pages from the store, where they always were under the records, each with Relay's first line.
   * A page that is not what Relay last wrote there was changed by hand: it is written over, and that is said once a
   * day. A page of something no longer in the plan is taken away when it is still as Relay wrote it.
   */
  const writePages = (root: string): { written: string[]; writtenOver: string[] } => {
    const data = rows.read(root);
    if (!data) {
      return { written: [], writtenOver: [] };
    }
    const last = rows.exported(root);
    const now = new Map<string, string>();
    const written: string[] = [];
    const writtenOver: string[] = [];
    const onDisk = (file: string): string | undefined => {
      try {
        return fs.readFileSync(file, 'utf8');
      } catch {
        return undefined;
      }
    };
    for (const [rel, text] of pagesOf(data)) {
      const file = recordPath(root, rel);
      const wanted = `${PAGE_HEADER}\n${text}`;
      now.set(rel, hashOf(wanted));
      const there = onDisk(file);
      if (there === wanted) {
        continue;
      }
      // (a page Relay wrote before, that is no longer what it wrote: somebody changed it there)
      if (there !== undefined && last.has(rel) && hashOf(there) !== last.get(rel)) {
        writtenOver.push(rel);
      }
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, wanted);
        written.push(rel);
      } catch (error) {
        log.warn('plan.page_not_written', { page: rel, message: error instanceof Error ? error.message : String(error) });
      }
    }
    for (const [rel, hash] of last) {
      const file = recordPath(root, rel);
      const there = now.has(rel) ? undefined : onDisk(file);
      if (there !== undefined && hashOf(there) === hash) {
        fs.rmSync(file, { force: true });
      }
    }
    const same = last.size === now.size && [...now].every(([rel, hash]) => last.get(rel) === hash);
    if (!same) {
      rows.setExported(root, now);
    }
    if (writtenOver.length) {
      log.warn('plan.pages_written_over', { pages: writtenOver.length });
      const names = writtenOver.map((rel) => rel.replace(/^\.relay\//, ''));
      say(
        root,
        `plan-pages-written-over:${new Date(runtime.now()).toISOString().slice(0, 10)}`,
        `${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''} ${names.length === 1 ? 'was' : 'were'} changed as a file. This project's plan is kept in Relay's store and its pages are written from it, so that change was not read, and the page was written again from the store. To change the plan, ask Lead: it changes it with its tools.`,
      );
    }
    return { written, writtenOver };
  };

  /** The pages of one project's plan as text, read from and written to the store. */
  const filesOf = (root: string): PlanFiles => {
    const relOf = (file: string) => projectRelative(root, file);
    const now = (): PlanData => rows.read(root) as PlanData;
    const isList = (data: PlanData, rel: string) => data.lists.some((list) => list.path === rel) || path.posix.basename(rel) === 'roadmap.md';
    const put = (next: PlanData): void => {
      rows.write(root, next, specPathOf(root));
      writePages(root);
    };
    return {
      exists: (file) => {
        const rel = relOf(file);
        const data = now();
        return rel === ROADMAP ? data.project.hasRoadmap : data.lists.some((list) => list.path === rel && list.present) || data.specs.some((spec) => spec.path === rel);
      },
      read: (file) => {
        const rel = relOf(file);
        const text = pagesOf(now()).get(rel);
        if (text === undefined) {
          throw new Error(`${rel} is not a page of this project's plan`);
        }
        return text;
      },
      write: (file, text) => {
        const rel = relOf(file);
        const data = now();
        if (rel === ROADMAP) {
          put({ ...data, ...projectRows(text, file) });
        } else if (isList(data, rel)) {
          put({ ...data, lists: [...data.lists.filter((list) => list.path !== rel), listRows(text, rel, file, data.lists.find((list) => list.path === rel))] });
        } else {
          put({ ...data, specs: [...data.specs.filter((spec) => spec.path !== rel), specRows(text, rel, file)] });
        }
      },
      remove: (file) => {
        const rel = relOf(file);
        const data = now();
        put({ ...data, lists: data.lists.filter((list) => list.path !== rel), specs: data.specs.filter((spec) => spec.path !== rel) });
      },
      removeFolder: (folder) => {
        const under = `${relOf(folder)}/`;
        const data = now();
        put({ ...data, lists: data.lists.filter((list) => !list.path.startsWith(under)), specs: data.specs.filter((spec) => !spec.path.startsWith(under)) });
      },
    };
  };

  const stored = new Map<string, StoredPlan>();
  let closed = false;
  /** The project's plan in the store, when it was moved there: what every reader and writer of a plan asks first. */
  const of = (root: string): StoredPlan | undefined => {
    if (closed || !rows.moved(root)) {
      return undefined;
    }
    let plan = stored.get(root);
    if (!plan) {
      plan = { data: () => rows.read(root) as PlanData, files: filesOf(root) };
      stored.set(root, plan);
    }
    return plan;
  };
  useStoredPlans(of);

  /** Said on a project the owner (or a test) switched back to its files: it is not moved again by itself. */
  const STAYS = 'plan.staysInFiles:';

  return {
    of,
    writePages,
    /** Relay is closing this store: no plan is read from it any more. */
    close(): void {
      closed = true;
      useStoredPlans(undefined);
    },
    /**
     * Moves the project's plan by itself, when that is switched on (`MOVE_PLANS`) and the project was not switched
     * back to its files: asked at start and when the new core is turned on. Never throws: what went wrong is logged,
     * and the project keeps its files.
     */
    moveByItself(root: string): MoveResult | undefined {
      if (!MOVE_PLANS || rows.moved(root) || runtime.projectState.get<boolean>(STAYS + rows.keyOf(root))) {
        return undefined;
      }
      try {
        return this.move(root);
      } catch (error) {
        log.warn('plan.move_failed', { project: root, message: error instanceof Error ? error.message : String(error) });
        try {
          rows.forget(root);
        } catch {
          // (the store is closing)
        }
        return undefined;
      }
    },
    /** Whether the project's plan is in the store. */
    moved: (root: string) => rows.moved(root),

    /**
     * Compares the files' reading of a plan with the store's reading of the rows made from it, without switching
     * anything: what `move` decides by. `data` is what the rows hold (read back from the store by `move`).
     */
    compare(root: string, data: PlanData): string[] {
      const found: string[] = [];
      for (const opts of [{}, { receipts: listRunReceipts(root) }]) {
        const before = JSON.parse(JSON.stringify(roadmapFromFiles(root, opts))) as unknown;
        const after = JSON.parse(JSON.stringify(roadmapFromStore(root, data, opts))) as unknown;
        for (const difference of differences(before, after)) {
          if (!found.includes(difference)) {
            found.push(difference);
          }
        }
      }
      // Every page must come back from the rows word for word: a change is made to a page put together from them
      for (const [rel, text] of pagesOf(data)) {
        const there = readInRelay(root, recordPath(root, rel)).text;
        if (there !== text) {
          found.push(`${rel}: the page put together from the store is not the file, word for word`);
        }
      }
      return found;
    },

    /**
     * Brings a project's plan into the store, once. Safe to ask again: a project that was moved is left alone.
     * Nothing is switched unless the store reads exactly as the files do.
     */
    move(root: string): MoveResult {
      if (rows.moved(root)) {
        return { state: 'already' };
      }
      // (asked for outright: a project that was switched back may be moved again)
      runtime.projectState.set(STAYS + rows.keyOf(root), false);
      const read = roadmapFromFiles(root);
      rows.forget(root);
      rows.write(root, fromFiles(root, read), specPathOf(root), { staged: true });
      // (read back from the store itself, not from what was just handed to it)
      const back = rows.read(root, { staged: true, fresh: true }) as PlanData;
      const found = this.compare(root, back);
      if (found.length) {
        rows.forget(root);
        const said = refusalSaid(found, read);
        log.warn('plan.move_refused', { project: root, differences: found.length });
        for (const difference of found) {
          log.warn('plan.move_difference', { project: root, difference });
        }
        say(root, `plan-not-moved:${hashOf(found.join('\n')).slice(0, 8)}`, said);
        return { state: 'refused', differences: found, said };
      }
      const kept = keepFiles(root, KEPT, pagesOf(back).keys());
      rows.markMoved(root);
      const pages = writePages(root).written.length;
      const counted = counts(read);
      log.info('plan.moved', { project: root, ...counted, kept, pages });
      return { state: 'moved', ...counted, pages };
    },

    /**
     * Switches a project back to its plan files: the files kept at the move are put in place, and its rows are taken
     * out of the store. The pages as they stood (with what was planned since) are kept beside them first, so nothing
     * is lost. A problem when there is nothing to switch back to.
     */
    back(root: string): string | null {
      if (!rows.moved(root)) {
        return 'This project\'s plan is not in Relay\'s store.';
      }
      const records = recordsRoot(root);
      const kept = path.join(records, KEPT);
      if (!fs.existsSync(kept)) {
        return 'The plan files kept when this project was moved are not there any more, so it cannot be switched back.';
      }
      const data = rows.read(root) as PlanData;
      keepFiles(root, KEPT_PAGES, pagesOf(data).keys());
      // (the pages Relay wrote go: what is left is the files as they were)
      for (const rel of pagesOf(data).keys()) {
        fs.rmSync(recordPath(root, rel), { force: true });
      }
      // (only what is not there: a file beside the plan that was changed since the move, a mock-up's notes say, is not put back to how it was)
      fs.cpSync(kept, records, { recursive: true, force: false, errorOnExist: false });
      runtime.projectState.set(STAYS + rows.keyOf(root), true);
      rows.forget(root);
      stored.delete(root);
      log.info('plan.switched_back', { project: root });
      return null;
    },
  };
}

export type PlanStore = ReturnType<typeof planStore>;
