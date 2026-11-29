import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { useStoredPlans } from '../roadmap/PlanFiles';
import { loadWorkspaceRoadmap, readSliceSpec, roadmapFromFiles, slicePlanFormat, SLICE_PLAN_FORMAT } from '../roadmap/Roadmap';
import { agreeSpec } from '../roadmap/SpecAgree';
import { useRecordsRoot } from '../runtime/records';
import { Runtime } from '../runtime/Runtime';
import { PAGE_HEADER, type PlanData } from '../shared/planData';
import { readSettings } from '../shared/settings';
import { createPlan, type PlanEnv } from './PlanService';
import { KEPT, KEPT_PAGES, differences, pagesOf, planStore } from './PlanStore';

/**
 * The plan in Relay's store (docs/plans/relay-core.md, rule 2, stage 4). Two scratch projects are given the same plan
 * files: one keeps them as files, the other is moved into the store. Whatever is then done to both, through the same
 * actions the screens and the agents' tools use, the two must read the same, and the moved one's pages must be the
 * other's files under Relay's first line.
 */
suite('The plan in Relay\'s store', () => {
  let tmp: string;
  let runtime: Runtime;
  const stops: (() => void)[] = [];
  const write = (file: string, text: string) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));

  const PLAN = (what: string) => `## Outcome\n\n${what} works.\n\n## Acceptance\n\n- [ ] ${what} gives the right answer (proof: tests | id: right-answer)\n- [ ] It is seen in the product (proof: in the product)\n\n## Tasks\n\n- [ ] Write it\n- [ ] Test it\n- [ ] Show it\n`;

  /** A plan with most of what a real one holds, and most of what can be wrong in one. */
  const fixture = (records: string): void => {
    write(
      path.join(records, 'roadmap.md'),
      [
        '---',
        'title: Scratch plan',
        'updated: 2026-11-20',
        '---',
        '# Scratch roadmap',
        '',
        'Some words before the milestones.',
        '',
        '## m1: First things',
        '',
        '- status: active',
        '- Outcome: The basics work.',
        '- A second line of summary.',
        '',
        '### Notes',
        '',
        'Free text under a milestone.',
        '',
        '## m2: Later things',
        '',
        '- **Status:** Scoped',
        '- Purpose: Things for later.',
        '- owner: nobody',
        '',
        '## m3: Elsewhere',
        '- status: horizon',
        '- sub-roadmap: `.relay/plans/m3.md`',
        '',
        '## m4: Not planned',
        '',
        '- status: wat',
        '',
        '## m5: Gone',
        '- sub-roadmap: .relay/plans/gone.md',
        '',
        '## m1: Twice',
        '- status: shipped',
        '',
      ].join('\n'),
    );
    write(
      path.join(records, 'milestones', 'm1', 'roadmap.md'),
      [
        '---',
        'title: First things',
        'milestone: m1',
        'planned-slices: 2',
        '---',
        '',
        '# Milestone: First',
        '',
        'Intro words.',
        '',
        '- [x] `01-a.md` Add numbers (lanes: src/add/**)',
        '- [ ] `02-b.md` — Subtract numbers (depends: `01-a.md` | lanes: src/sub/\\*\\*, test/sub.test.js)',
        '',
        'A note between slices.',
        '',
        '- [ ] 03-c.md Missing spec depends: 09-nope.md',
        '- [ ] not a slice line',
        '- [ ] `04-d.md` Listed twice',
        '- [ ] `04-d.md` Listed twice again',
        '',
        'Tail words.',
        '',
      ].join('\n'),
    );
    write(
      path.join(records, 'milestones', 'm1', '01-a.md'),
      ['---', 'title: Add numbers', 'milestone: m1', 'slice: 1', 'issue: 12', 'lanes: [src/add/**]', 'reviewers: [Security]', 'agreed-hash: 0000', '---', '', '## Outcome', '', 'Two numbers can be added.', '', '## Acceptance', '', '- [x] 2 + 3 shows 5 (proof: tests | id: sum)', '- [ ] It is on the page (proof: in the product | id: sum)', '- [ ] Checked by hand (proof: by hand)', '- [ ] No kind given', '', '## Tasks', '', '- [x] Add it', '- [ ] Test it', '', '## Notes', '', 'More words.', ''].join('\n'),
    );
    write(path.join(records, 'milestones', 'm1', '02-b.md'), ['# Subtract numbers', '', 'It opens with what it is for.', '', '## Goal', '', '- Numbers can be subtracted.', '', '## Acceptance', '', '- [ ] 5 - 3 shows 2 (proof: tests)', '', '## Tasks', '', '- [ ] Subtract it', ''].join('\n'));
    // (Windows line endings, front matter Relay writes, and a line of front matter that cannot be read)
    write(path.join(records, 'milestones', 'm1', '04-d.md'), ['---', 'title: "Listed: twice"', 'follows: .relay/milestones/m1/01-a.md', 'reverts: .relay/milestones/m1/02-b.md', 'restore-data: backup-7', 'this line is wrong', '---', '## Outcome', 'It is listed twice.', '## Acceptance', '- [ ] It is there (proof: tests)', '## Tasks', '- [ ] Do it', ''].join('\r\n'));
    // A folder named after a milestone's title, with no head of its own
    write(path.join(records, 'milestones', 'later-things', 'roadmap.md'), '# Later things\n\n- [ ] `one.md` The one thing\n');
    write(path.join(records, 'milestones', 'later-things', 'one.md'), `# The one thing\n\n${PLAN('The one thing')}`);
    // A folder no milestone of the roadmap names: a milestone of its own
    write(path.join(records, 'milestones', 'zz-extra', 'roadmap.md'), '---\nmilestone: zextra\ntitle: Extra one\n---\n\n- [ ] `x.md` Extra slice\n');
    write(path.join(records, 'milestones', 'zz-extra', 'x.md'), `---\ntitle: Extra slice\n---\n\n${PLAN('The extra')}`);
    // A list kept somewhere else, named by its milestone
    write(path.join(records, 'plans', 'm3.md'), '# Elsewhere\n\n- [ ] `m3-one.md` Elsewhere one\n');
    write(path.join(records, 'plans', 'm3-one.md'), PLAN('Elsewhere'));
  };

  const env = (root: string): PlanEnv => {
    const state = new Map<string, unknown>();
    return {
      root: () => root,
      watchRecords: () => () => undefined,
      state: { get: (key) => state.get(key) as never, set: (key, value) => void state.set(key, value) },
      settings: readSettings(() => undefined),
      leadAgent: () => 'Lead',
      openChat: () => undefined,
      openToRead: async () => undefined,
      ask: async () => undefined,
      confirm: async () => true,
      openExternal: async () => undefined,
      showText: async () => undefined,
      onDispose: (stop) => void stops.push(stop),
    };
  };

  /** The two projects: `files` keeps its plan as files, `moved` has it in the store. */
  let files: string;
  let moved: string;
  const recordsOf = (root: string) => path.join(tmp, `${path.basename(root)}-records`);
  /** Every markdown file of the plan under a project's records, by its path from there. */
  const pagesOnDisk = (root: string): Map<string, string> => {
    const records = recordsOf(root);
    const found = new Map<string, string>();
    const walk = (rel: string) => {
      for (const entry of fs.readdirSync(path.join(records, rel), { withFileTypes: true })) {
        if (entry.isDirectory() && rel === '' && (entry.name === KEPT || entry.name === KEPT_PAGES)) {
          continue;
        }
        if (entry.isDirectory()) {
          walk(path.join(rel, entry.name));
        } else if (entry.name.endsWith('.md')) {
          found.set(path.join(rel, entry.name), fs.readFileSync(path.join(records, rel, entry.name), 'utf8'));
        }
      }
    };
    walk('');
    return found;
  };
  /** A project's roadmap as every screen and tool reads it, with its own folders taken out of the paths. */
  const reading = (root: string): unknown => JSON.parse(JSON.stringify(loadWorkspaceRoadmap(root)).split(recordsOf(root)).join('<records>').split(root).join('<project>'));
  /** The two read the same, and the moved one's pages are the other's files under Relay's first line: no more, no fewer. */
  const same = (after: string): void => {
    assert.deepEqual(differences(reading(files), reading(moved)), [], `after ${after}: the store reads as the files do`);
    const theirs = pagesOnDisk(files);
    const ours = pagesOnDisk(moved);
    assert.deepEqual([...ours.keys()].sort(), [...theirs.keys()].sort(), `after ${after}: the same pages`);
    for (const [page, text] of theirs) {
      assert.equal(ours.get(page), `${PAGE_HEADER}\n${text}`, `after ${after}: ${page} is written from the store`);
    }
  };

  /** What is wrong in the fixture's first milestone, as reading its files says it (its list, then its slices' plans). */
  const M1_ERRORS = [
    '.relay/milestones/m1/roadmap.md: line 17: a slice line must start with its spec file (`name.md`)',
    '.relay/milestones/m1/roadmap.md: line 19: 04-d.md is listed twice',
    '.relay/milestones/m1/roadmap.md: 01-a.md: acceptance item 2: the id "sum" is used twice',
    '.relay/milestones/m1/roadmap.md: line 16: spec 03-c.md not found',
    '.relay/milestones/m1/roadmap.md: 04-d.md: front matter line 6: not "key: value"',
    '.relay/milestones/m1/roadmap.md: 04-d.md: front matter line 6: not "key: value"',
    '.relay/milestones/m1/roadmap.md: line 16: depends on 09-nope.md, which is not a slice of this milestone',
  ];
  /** Everything wrong in the fixture, in the order reading it says it: the store says the same. (Its first milestone is named twice, so is read twice.) */
  const ERRORS: string[] = ['roadmap.md: line 31: unknown status "wat" (shipped, active, scoped or horizon)', 'roadmap.md: line 36: milestone "m1" appears twice', ...M1_ERRORS, 'm5: sub-roadmap .relay/plans/gone.md not found', ...M1_ERRORS];

  setup(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-plan-store-')));
    files = path.join(tmp, 'files');
    moved = path.join(tmp, 'moved');
    for (const root of [files, moved]) {
      execFileSync('git', ['init', '-q', '-b', 'main', root]);
      fixture(recordsOf(root));
    }
    useRecordsRoot((project) => (project === files || project === moved ? recordsOf(project) : path.join(project, '.relay')));
    runtime = new Runtime({ storePath: path.join(tmp, 'relay.db') });
  });
  teardown(async () => {
    stops.splice(0).forEach((stop) => stop());
    useStoredPlans(undefined);
    useRecordsRoot((project) => path.join(project, '.relay'));
    await runtime.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('a project is brought over once: the store reads exactly as its files did, its files are kept as they were, and its pages are written from the store', () => {
    const before = JSON.stringify(roadmapFromFiles(moved));
    const kept = pagesOnDisk(moved);
    const store = planStore(runtime);
    assert.equal(store.moved(moved), false);
    const result = store.move(moved);
    assert.deepEqual(result, { state: 'moved', milestones: 7, slices: 13, checks: 20, pages: 11 });
    assert.equal(store.moved(moved), true);
    // The one reader now reads the store, and says what the files said, problems and all
    assert.equal(JSON.stringify(loadWorkspaceRoadmap(moved)), before);
    const read = loadWorkspaceRoadmap(moved);
    assert.deepEqual(read.milestones.map((milestone) => [milestone.id, milestone.roadmapPath ?? null, milestone.slices.length]), [
      ['m1', '.relay/milestones/m1/roadmap.md', 5],
      ['m2', '.relay/milestones/later-things/roadmap.md', 1],
      ['m3', '.relay/plans/m3.md', 1],
      ['m4', null, 0],
      ['m5', '.relay/plans/gone.md', 0],
      ['m1', '.relay/milestones/m1/roadmap.md', 5],
      ['zextra', '.relay/milestones/zz-extra/roadmap.md', 1],
    ]);
    assert.deepEqual(read.errors, ERRORS);
    // A slice's plan is read from the store too, by the path every record of it uses
    const spec = readSliceSpec(moved, '.relay/milestones/m1/01-a.md');
    assert.ok(typeof spec !== 'string');
    assert.deepEqual([spec.title, spec.reviewers, spec.lanes, spec.acceptance.map((check) => [check.id, check.kind, check.checked]), spec.tasks.map((task) => task.checked)], ['Add numbers', ['Security'], ['src/add/**'], [['sum', 'tests', true], ['c2', 'product', false], ['c3', 'hand', false], ['c4', null, false]], [true, false]]);
    assert.equal(readSliceSpec(moved, '.relay/milestones/m1/03-c.md'), '.relay/milestones/m1/03-c.md not found');
    // The files as they were are kept beside the records, to the letter
    for (const [page, text] of kept) {
      assert.equal(fs.readFileSync(path.join(recordsOf(moved), KEPT, page), 'utf8'), text);
    }
    // Every page is written again from the store: the file it was, under Relay's first line
    same('the move');
    // Asked again: nothing is done
    const pages = pagesOnDisk(moved);
    assert.deepEqual(store.move(moved), { state: 'already' });
    assert.deepEqual(pagesOnDisk(moved), pages);
    // The rows themselves: a slice has an id of its own, and a plan its revision
    const data = runtime.planRows.read(moved) as PlanData;
    assert.match(data.lists.find((list) => list.path === '.relay/milestones/m1/roadmap.md')?.slices[0].sliceId ?? '', /^[0-9a-f]{16}$/);
    assert.deepEqual(data.specs.map((plan) => plan.revision), data.specs.map(() => 1));
  });

  test('when the store would read differently, nothing is switched: the project keeps its files, every difference is logged, and a note says so in plain words', () => {
    const logged: string[] = [];
    const store = planStore(runtime, { info: () => undefined, warn: (event, fields) => void logged.push(`${event} ${String(fields?.difference ?? '')}`.trim()) }, () => 'Lead');
    // (a fault put into what reaches the rows, as a bug in the mover would: one slice's title, and one check's words)
    const write = runtime.planRows.write.bind(runtime.planRows);
    runtime.planRows.write = (project, data, specPathOf, options) => {
      (data.lists.find((list) => list.path === '.relay/milestones/m1/roadmap.md') as PlanData['lists'][number]).slices[1].title = 'Subtract';
      (data.specs.find((plan) => plan.path === '.relay/milestones/m1/01-a.md') as PlanData['specs'][number]).checks[0].text = '2 + 3 shows 6';
      write(project, data, specPathOf, options);
    };
    const before = pagesOnDisk(moved);
    const result = store.move(moved);
    assert.equal(result.state, 'refused');
    const refused = result as Extract<typeof result, { state: 'refused' }>;
    assert.equal(refused.said, "Relay could not move this project's plan into its store: 2 slices read differently (02-b.md, 01-a.md). It keeps using the plan files.");
    assert.ok(refused.differences.includes('milestones[0].slices[1].title: "Subtract numbers" in the files, "Subtract" in the store'));
    assert.ok(refused.differences.includes('milestones[0].slices[0].spec.acceptance[0].text: "2 + 3 shows 5" in the files, "2 + 3 shows 6" in the store'));
    assert.ok(logged.includes('plan.move_difference milestones[0].slices[1].title: "Subtract numbers" in the files, "Subtract" in the store'), 'every difference is in the log');
    // Nothing was switched: not moved, no rows, the files untouched, no kept copy made, and its plan still read from its files
    assert.equal(store.moved(moved), false);
    assert.equal(runtime.planRows.read(moved, { staged: true, fresh: true }), undefined);
    assert.deepEqual(pagesOnDisk(moved), before);
    assert.equal(fs.existsSync(path.join(recordsOf(moved), KEPT)), false);
    assert.deepEqual(differences(reading(files), reading(moved)), []);
    const notes = runtime.projectChats.notes(moved).filter((note) => note.id.startsWith('plan-not-moved:'));
    assert.deepEqual(notes.map((note) => [note.text, note.state, note.actions]), [[refused.said, 'done', []]]);
    // Tried again with the same fault: refused again, and said only once
    assert.equal(store.move(moved).state, 'refused');
    assert.equal(runtime.projectChats.notes(moved).filter((note) => note.id.startsWith('plan-not-moved:')).length, 1);
    // The fault gone: it moves
    runtime.planRows.write = write;
    assert.equal(store.move(moved).state, 'moved');
  });

  test('every way the plan is changed changes the rows and the page: milestones and slices added, changed, moved, ticked, agreed and deleted read the same as in a project that keeps files', async () => {
    const plans = { files: createPlan(env(files), runtime, () => undefined), moved: createPlan(env(moved), runtime, () => undefined) };
    assert.equal(planStore(runtime).move(moved).state, 'moved');
    same('the move');
    /** Does the same thing to both projects, and expects the same answer and the same plan. */
    const both = async <T>(what: string, act: (plan: ReturnType<typeof createPlan>, root: string) => T | Promise<T>): Promise<T> => {
      const theirs = await act(plans.files, files);
      const ours = await act(plans.moved, moved);
      assert.deepEqual(ours, theirs, `${what}: the same answer`);
      same(what);
      return ours;
    };
    // A milestone added (with its empty list), changed, and put first
    await both('a milestone added', (plan) => plan.saveMilestone({ title: 'New milestone', purpose: 'Do new things', status: 'scoped' }, 'Lead'));
    await both('a milestone changed and moved', (plan) => plan.saveMilestone({ id: 'm2', title: 'Later things, renamed', status: 'active', purpose: 'Sooner now', after: 'first' }, 'Lead'));
    await both('a milestone that is not there', (plan) => plan.saveMilestone({ id: 'nope', title: 'x' }, 'Lead'));
    // A slice added in the middle of a list, with what it needs and the files it changes
    const added = await both('a slice added', (plan) => plan.saveSlice({ milestone: 'm1', title: 'Multiply numbers', plan: PLAN('Multiplying'), depends: ['01-a.md'], lanes: ['src/mul/**'], after: '01-a.md' }, 'Lead'));
    assert.deepEqual(added, { problem: null, specPath: '.relay/milestones/m1/05-multiply-numbers.md', added: true });
    // Its plan written again, its title and place changed; a plan that says too little is refused, the same way
    await both('a plan changed', (plan) => plan.saveSlice({ milestone: 'm1', slice: '02-b.md', plan: PLAN('Subtracting'), title: 'Subtract, better' }, 'Lead'));
    await both('a slice moved', (plan) => plan.saveSlice({ milestone: 'm1', slice: '05-multiply-numbers.md', after: 'first', depends: [] }, 'Lead'));
    const refused = await both('a plan that is refused', async (plan) => ((await plan.saveSlice({ milestone: 'm1', title: 'Too little', plan: '## Outcome\n\nSomething.\n' }, 'Lead')).problem ?? '').split('\n')[0]);
    assert.equal(refused, 'the plan needs "## Acceptance" with at least one "- [ ] ..." check, and "## Tasks" with the work as "- [ ] ..." lines.');
    await both('a slice that needs one that is not there', (plan) => plan.saveSlice({ milestone: 'm1', slice: '02-b.md', depends: ['nope.md'] }, 'Lead'));
    // Side Requests is made the first time something goes into it; what Relay writes at the top of a plan is kept
    await both('a Side Request', (plan) => plan.saveSlice({ milestone: 'Side Requests', title: 'A side request', plan: PLAN('The request') }, 'Relay'));
    await both('a slice that follows another', (plan) => plan.saveSlice({ milestone: 'side-requests', title: 'Changes to Add numbers', plan: PLAN('The change'), meta: { follows: '.relay/milestones/m1/01-a.md' } }, 'Relay'));
    // Ticked and unticked by the owner; agreed as it is built
    await both('a slice ticked', (plan) => plan.tick('.relay/milestones/m1/02-b.md', true));
    await both('a slice unticked', (plan) => plan.tick('.relay/milestones/m1/01-a.md', false));
    await both('a plan agreed', (_plan, root) => agreeSpec(root, '.relay/milestones/m1/02-b.md') ?? null);
    await both('a plan agreed, read by a reviewer before it changed', (_plan, root) => agreeSpec(root, '.relay/milestones/m1/01-a.md', 'what it said before') ?? null);
    // Deleted: a slice (listed twice: both lines go), a milestone with its folder, and one that has only a folder
    await both('a slice deleted', (plan) => plan.deleteSlice('.relay/milestones/m1/04-d.md'));
    await both('a milestone deleted', (plan) => plan.deleteMilestone('m2'));
    await both('a milestone with only a folder deleted', (plan) => plan.deleteMilestone('zextra'));

    // In the rows: the slice kept its id through every change, and a plan's revision was raised only when its words changed
    const data = runtime.planRows.read(moved) as PlanData;
    const list = data.lists.find((candidate) => candidate.path === '.relay/milestones/m1/roadmap.md') as PlanData['lists'][number];
    assert.deepEqual(list.slices.map((slice) => [slice.specFile, slice.title, slice.checked]), [['05-multiply-numbers.md', 'Multiply numbers', false], ['01-a.md', 'Add numbers', false], ['02-b.md', 'Subtract, better', true], ['03-c.md', 'Missing spec', false]]);
    const b = data.specs.find((plan) => plan.path === '.relay/milestones/m1/02-b.md') as PlanData['specs'][number];
    assert.deepEqual([b.revision, b.outcome, b.checks.map((check) => check.id), b.tasks.length, b.front.replace(/: \S+/, ': <its fingerprint>')], [3, 'Subtracting works.', ['right-answer', 'c2'], 3, '---\nagreed-hash: <its fingerprint>\n---\n']);
    assert.equal(data.specs.find((plan) => plan.path === '.relay/milestones/m1/01-a.md')?.revision, 1, 'never rewritten: still its first revision');
    assert.equal(data.specs.some((plan) => plan.path === '.relay/milestones/m1/04-d.md'), false);
    assert.equal(data.milestones.some((milestone) => milestone.id === 'm2'), false);
    assert.equal(data.specs.find((plan) => plan.path.endsWith('changes-to-add-numbers.md'))?.follows, '.relay/milestones/m1/01-a.md');
  });

  test('a slice keeps the id it was first given, whatever is changed about it', async () => {
    const plan = createPlan(env(moved), runtime, () => undefined);
    planStore(runtime).move(moved);
    const idOf = (file: string) => (runtime.planRows.read(moved) as PlanData).lists.flatMap((list) => list.slices).find((slice) => slice.specFile === file)?.sliceId;
    const first = idOf('02-b.md');
    await plan.saveSlice({ milestone: 'm1', slice: '02-b.md', title: 'Another name', plan: PLAN('Another'), after: 'first' }, 'Lead');
    plan.tick('.relay/milestones/m1/02-b.md', true);
    await plan.saveMilestone({ id: 'm1', title: 'First things, renamed' }, 'Lead');
    assert.equal(idOf('02-b.md'), first);
    assert.notEqual(idOf('01-a.md'), first);
  });

  test('a page changed by hand is not read: it is written again from the store, and a note says so once', async () => {
    const plan = createPlan(env(moved), runtime, () => undefined);
    const store = planStore(runtime);
    store.move(moved);
    const page = path.join(recordsOf(moved), 'milestones', 'm1', '02-b.md');
    const written = fs.readFileSync(page, 'utf8');
    assert.ok(written.startsWith(`${PAGE_HEADER}\n# Subtract numbers\n`));
    const before = JSON.stringify(loadWorkspaceRoadmap(moved));
    // An agent (or anybody) edits the page as a file
    fs.writeFileSync(page, written.replace('5 - 3 shows 2', '5 - 3 shows 3'));
    assert.equal(JSON.stringify(loadWorkspaceRoadmap(moved)), before, 'the change is not read');
    plan.checkPlanPages();
    assert.equal(fs.readFileSync(page, 'utf8'), written, 'the page is written again from the store');
    const notes = () => runtime.projectChats.notes(moved).filter((note) => note.id.startsWith('plan-pages-written-over:'));
    assert.deepEqual(notes().map((note) => [note.text, note.state, note.actions]), [["milestones/m1/02-b.md was changed as a file. This project's plan is kept in Relay's store and its pages are written from it, so that change was not read, and the page was written again from the store. To change the plan, ask Lead: it changes it with its tools.", 'done', []]]);
    // Again the same day, and a page taken away: put back, and not said a second time
    fs.rmSync(page);
    fs.writeFileSync(path.join(recordsOf(moved), 'roadmap.md'), 'scribble\n');
    plan.checkPlanPages();
    assert.equal(fs.readFileSync(page, 'utf8'), written);
    assert.ok(fs.readFileSync(path.join(recordsOf(moved), 'roadmap.md'), 'utf8').startsWith(`${PAGE_HEADER}\n---\ntitle: Scratch plan\n`));
    assert.equal(notes().length, 1);
    // Looked at with nothing changed: nothing is written
    assert.deepEqual(store.writePages(moved), { written: [], writtenOver: [] });
    // Agents are told, wherever the plan's form is said to them, that it is changed only through the tools
    assert.match(slicePlanFormat(moved), /Change it only with the tools: milestone_save for a milestone, slice_save for a slice and its plan/);
    assert.match(slicePlanFormat(moved), /a change made in one of those files is not read, and is written over/);
    assert.equal(slicePlanFormat(files), SLICE_PLAN_FORMAT);
  });

  test('switching back uses the files kept at the move; what was planned since is kept beside them, and the project is not moved again by itself', async () => {
    const plan = createPlan(env(moved), runtime, () => undefined);
    const store = planStore(runtime);
    const asItWas = pagesOnDisk(moved);
    const before = JSON.stringify(roadmapFromFiles(moved));
    assert.equal(plan.movePlanBack(), "This project's plan is not in Relay's store.");
    // (a file beside the plan that is no page of it: a mock-up's notes)
    const notes = path.join(recordsOf(moved), 'milestones', 'm1', 'designs', 'notes.md');
    write(notes, 'as it was at the move\n');
    store.move(moved);
    await plan.saveSlice({ milestone: 'm1', title: 'Planned since', plan: PLAN('The new thing') }, 'Lead');
    fs.writeFileSync(notes, 'changed since the move\n');
    assert.equal(plan.planInStore(), true);
    assert.equal(plan.movePlanBack(), null);
    assert.equal(plan.planInStore(), false);
    // Its files are the files it had, to the letter, and its plan is read from them again; what is beside the plan is left as it is now
    assert.equal(fs.readFileSync(notes, 'utf8'), 'changed since the move\n');
    fs.rmSync(notes);
    assert.deepEqual(pagesOnDisk(moved), asItWas);
    assert.equal(JSON.stringify(loadWorkspaceRoadmap(moved)), before);
    assert.equal(runtime.planRows.read(moved, { staged: true, fresh: true }), undefined);
    // What was planned while it was in the store is kept beside them
    assert.ok(fs.readFileSync(path.join(recordsOf(moved), KEPT_PAGES, 'milestones', 'm1', '05-planned-since.md'), 'utf8').includes('The new thing works.'));
    // It stays with its files: not moved again by itself; moved again only when asked outright
    assert.equal(store.moveByItself(moved), undefined);
    assert.equal(store.moved(moved), false);
    assert.equal(store.move(moved).state, 'moved');
  });

  test('a project is moved by itself only while the new core is on for it; a project with no plan yet has its plan started in the store', async () => {
    await runtime.shutdown();
    runtime = new Runtime({ storePath: path.join(tmp, 'core.db'), worktreesHome: path.join(tmp, 'copies'), commands: { run: async () => ({ code: 0, timedOut: false, tail: '' }) } });
    const plan = createPlan(env(moved), runtime, () => undefined);
    assert.equal(plan.movePlan(), undefined, 'the old core: its plan stays files');
    assert.equal(plan.planInStore(), false);
    fs.writeFileSync(path.join(moved, 'a.txt'), 'a\n');
    execFileSync('git', ['add', '.'], { cwd: moved });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'one'], { cwd: moved });
    await runtime.newCore.set(moved, true);
    assert.equal(plan.movePlan()?.state, 'moved');
    assert.equal(plan.planInStore(), true);
    assert.equal(plan.movePlan(), undefined, 'asked again: nothing to do');
    // A project with no plan at all: moved as an empty plan, and what is planned from then on is rows
    const empty = path.join(tmp, 'empty');
    execFileSync('git', ['init', '-q', '-b', 'main', empty]);
    const store = planStore(runtime);
    assert.deepEqual(store.move(empty), { state: 'moved', milestones: 0, slices: 0, checks: 0, pages: 0 });
    const other = createPlan(env(empty), runtime, () => undefined);
    assert.deepEqual(await other.saveSlice({ milestone: 'Side Requests', title: 'The first thing', plan: PLAN('The first thing') }, 'Lead'), { problem: null, specPath: '.relay/milestones/side-requests/01-the-first-thing.md', added: true });
    assert.deepEqual(loadWorkspaceRoadmap(empty).milestones.map((milestone) => [milestone.id, milestone.slices.map((slice) => [slice.title, slice.spec?.acceptance.length])]), [['side-requests', [['The first thing', 2]]]]);
    assert.ok(fs.readFileSync(path.join(empty, '.relay', 'milestones', 'side-requests', '01-the-first-thing.md'), 'utf8').startsWith(`${PAGE_HEADER}\n# The first thing\n`));
    await runtime.newCore.settled();
  });

  test('every page comes back from the rows word for word, whatever its line endings and whatever stands between its lines', () => {
    const store = planStore(runtime);
    store.move(moved);
    const data = runtime.planRows.read(moved, { fresh: true }) as PlanData;
    const kept = path.join(recordsOf(moved), KEPT);
    for (const [page, text] of pagesOf(data)) {
      assert.equal(text, fs.readFileSync(path.join(kept, page.replace(/^\.relay\//, '')), 'utf8'), page);
    }
    assert.equal(pagesOf(data).size, 11);
  });
});
