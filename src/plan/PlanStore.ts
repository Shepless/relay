import * as fs from 'node:fs';
import * as path from 'node:path';
import { useStoredPlans, type PlanFiles, type StoredPlan } from '../roadmap/PlanFiles';
import { listRunReceipts } from '../roadmap/Receipts';
import { readInRelay, roadmapFromFiles, roadmapFromStore, type WorkspaceRoadmap } from '../roadmap/Roadmap';
import { projectRelative, recordPath, recordsRoot } from '../runtime/records';
import type { Runtime } from '../runtime/Runtime';
import { PAGE_HEADER, type PlanData, type PlanList, type PlanProject, type PlanSpec } from '../shared/planData';
import { KEPT, MOVE_PLANS, ROADMAP, hashOf, listRows, pagesOf, projectRows, refusalSaid, specRows, differences, type MoveResult } from './planStorePages';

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
 */

export { KEPT, MOVE_PLANS, differences, pagesOf, type MoveResult } from './planStorePages';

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

  return {
    of,
    writePages,
    /** Relay is closing this store: no plan is read from it any more. */
    close(): void {
      closed = true;
      useStoredPlans(undefined);
    },
    /**
     * Moves the project's plan by itself, when that is switched on (`MOVE_PLANS`): asked at start and when the
     * new core is turned on. Never throws: what went wrong is logged, and the project keeps its files.
     */
    moveByItself(root: string): MoveResult | undefined {
      if (!MOVE_PLANS || rows.moved(root)) {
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
  };
}

export type PlanStore = ReturnType<typeof planStore>;
