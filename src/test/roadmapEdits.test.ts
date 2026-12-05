import * as assert from 'assert';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';

import { findSlice, loadWorkspaceRoadmap, parseMilestoneRoadmap, parseProjectRoadmap, parseSliceSpec } from '../roadmap/Roadmap';
import { stampAgreed } from '../roadmap/SpecAgree';
import { newMilestoneList, newSliceFile, saveMilestoneFiles, saveSliceFiles, withMilestone, withPlan, withSliceLine } from '../roadmap/RoadmapEdit';
import { tmp } from './roadmapFixture';

suite('Roadmap edits', () => {
  const text = <T extends object>(made: ({ text: string } & T) | { problem: string }): { text: string } & T => {
    assert.ok('text' in made, 'problem' in made ? made.problem : '');
    return made as { text: string } & T;
  };
  const problem = (made: { text: string } | { problem: string }): string => ('problem' in made ? made.problem : '');
  const ROADMAP = '# Calc roadmap\n\n## M1: Scientific\n\n- Status: active\n- Purpose: a full scientific calculator.\n\n## M2: Graphs\n\n- Status: scoped\n- Purpose: plotting.\n';

  test('a milestone is added after the others, named after them, and reads back as written', () => {
    const made = text(withMilestone(ROADMAP, undefined, { title: 'History tape', purpose: 'A tape of past sums.' }));
    assert.deepStrictEqual([made.id, made.added], ['M3', true]);
    assert.strictEqual(made.text, `${ROADMAP}\n## M3: History tape\n\n- Status: scoped\n- Purpose: A tape of past sums.\n`);
    const read = parseProjectRoadmap(made.text, 'roadmap.md');
    assert.deepStrictEqual(read.milestones.map((m) => [m.id, m.title, m.status, m.summary.join(' ')]).at(-1), ['M3', 'History tape', 'scoped', 'A tape of past sums.']);
    assert.deepStrictEqual(read.errors, []);
    // (a project with no roadmap yet gets one; ids that are words stay words)
    assert.strictEqual(text(withMilestone(undefined, undefined, { title: 'First steps' }, 'calc')).text, '# calc roadmap\n\n## M1: First steps\n\n- Status: scoped\n');
    assert.strictEqual(text(withMilestone('# R\n\n## Parser basics\n\n- status: active\n', undefined, { title: 'Type checks' })).id, 'type-checks');
    assert.strictEqual(problem(withMilestone(ROADMAP, undefined, { purpose: 'no title' })), 'a new milestone needs a title');
  });

  test('a milestone is changed in place: its title, status and purpose, and its place in the order', () => {
    const made = text(withMilestone(ROADMAP, 'M2', { title: 'Graph plotting', status: 'active', purpose: 'Plot functions.' }));
    assert.deepStrictEqual([made.id, made.added], ['M2', false]);
    assert.strictEqual(made.text, '# Calc roadmap\n\n## M1: Scientific\n\n- Status: active\n- Purpose: a full scientific calculator.\n\n## M2: Graph plotting\n\n- Status: active\n- Purpose: Plot functions.\n');
    // (a heading known only by its words keeps its id when its title changes; what an agent wrote in bold is found)
    const loose = '# R\n\n## Parser basics\n\n- **Status:** Active\n- Goal: parse.\n';
    const changed = text(withMilestone(loose, 'parser-basics', { title: 'Parser', status: 'shipped' }));
    assert.strictEqual(changed.text, '# R\n\n## parser-basics: Parser\n\n- Status: shipped\n- Goal: parse.\n');
    assert.strictEqual(parseProjectRoadmap(changed.text, 'r.md').milestones[0].id, 'parser-basics');
    // Moved: first, or after another
    assert.deepStrictEqual(parseProjectRoadmap(text(withMilestone(ROADMAP, 'M2', { after: 'first' })).text, 'r.md').milestones.map((m) => m.id), ['M2', 'M1']);
    assert.deepStrictEqual(parseProjectRoadmap(text(withMilestone(ROADMAP, 'M1', { after: 'M2' })).text, 'r.md').milestones.map((m) => m.id), ['M2', 'M1']);
    assert.strictEqual(problem(withMilestone(ROADMAP, 'M9', { title: 'x' })), 'there is no milestone "M9". Milestones: M1, M2');
    assert.strictEqual(problem(withMilestone(ROADMAP, 'M1', { after: 'M1' })), 'a milestone cannot come after itself');
  });

  const LIST = '# M1: Scientific\n\nScope: everything.\n\n## Slices\n\n- [x] `01-engine.md` Precedence engine\n- [ ] `02-digits.md` Guard digits depends: `01-engine.md`\n\nNotes stay.\n';

  test('a slice is added to its milestone\'s list with a file named after the others, and reads back as written', () => {
    assert.strictEqual(newSliceFile(LIST, 'Dark theme (calculator)!'), '03-dark-theme-calculator.md');
    assert.strictEqual(newSliceFile(newMilestoneList('M3', 'Tape'), 'First'), '01-first.md');
    assert.strictEqual(newSliceFile('- [ ] `parser.md` Parser\n', 'Type checks'), 'type-checks.md');
    const made = text(withSliceLine(LIST, '03-dark.md', { title: 'Dark theme (EE)', depends: ['02-digits.md'], lanes: ['calc/styles.css', 'calc/**/*.test.js'] }));
    assert.strictEqual(made.added, true);
    assert.strictEqual(made.text, LIST.replace('\n\nNotes stay.', '\n- [ ] `03-dark.md` Dark theme (EE) (depends: 02-digits.md | lanes: calc/styles.css, calc/**/*.test.js)\n\nNotes stay.'));
    const read = parseMilestoneRoadmap(made.text, 'roadmap.md');
    assert.deepStrictEqual(read.slices.map((slice) => [slice.specFile, slice.title, slice.checked, slice.depends, slice.lanes]).at(-1), ['03-dark.md', 'Dark theme (EE)', false, ['02-digits.md'], ['calc/styles.css', 'calc/**/*.test.js']]);
    assert.deepStrictEqual(read.errors, []);
    // (into a list with no slices yet: under its "Slices" heading)
    assert.strictEqual(text(withSliceLine(newMilestoneList('M3', 'Tape'), '01-first.md', { title: 'First' })).text, '# M3: Tape\n\n## Slices\n\n- [ ] `01-first.md` First\n');
    assert.strictEqual(problem(withSliceLine(LIST, '03-dark.md', {})), 'a new slice needs a title');
    assert.match(problem(withSliceLine(LIST, '03-dark.md', { title: 'Dark', depends: ['09-none.md'] })), /^it cannot need 09-none\.md: that is not in this milestone's list\. Slices here: 01-engine\.md, 02-digits\.md$/);
  });

  test('a slice\'s line is changed in place, keeping its tick and what was not named, or moved', () => {
    const retitled = text(withSliceLine(LIST, '02-digits.md', { title: 'Guard-digit accuracy' }));
    assert.deepStrictEqual([retitled.added, retitled.text], [false, LIST.replace('- [ ] `02-digits.md` Guard digits depends: `01-engine.md`', '- [ ] `02-digits.md` Guard-digit accuracy (depends: 01-engine.md)')]);
    assert.strictEqual(text(withSliceLine(LIST, '01-engine.md', { lanes: ['calc/engine.js'] })).text, LIST.replace('- [x] `01-engine.md` Precedence engine', '- [x] `01-engine.md` Precedence engine (lanes: calc/engine.js)'));
    assert.strictEqual(text(withSliceLine(LIST, '02-digits.md', { depends: [] })).text, LIST.replace(' depends: `01-engine.md`', ''));
    const moved = parseMilestoneRoadmap(text(withSliceLine(`${LIST}- [ ] \`03-c.md\` C\n`, '03-c.md', { after: 'first' })).text, 'r.md');
    assert.deepStrictEqual(moved.slices.map((slice) => slice.specFile), ['03-c.md', '01-engine.md', '02-digits.md']);
    const after = parseMilestoneRoadmap(text(withSliceLine(`${LIST}- [ ] \`03-c.md\` C\n`, '03-c.md', { after: '01-engine.md' })).text, 'r.md');
    assert.deepStrictEqual(after.slices.map((slice) => slice.specFile), ['01-engine.md', '03-c.md', '02-digits.md']);
    assert.strictEqual(problem(withSliceLine(LIST, '02-digits.md', { after: '09-none.md' })), 'there is no slice 09-none.md in this milestone\'s list to put it after');
  });

  test('a plan is written with its title, keeps that it was agreed (so a change reads as changed), and is refused when it does not say what done means', () => {
    const PLAN = '## Outcome\n\nI can switch to dark.\n\n## Acceptance\n\n- [ ] Dark colours show (proof: tests | id: dark)\n\n## Tasks\n\n- [ ] Add the tokens\n';
    const made = text(withPlan(undefined, 'Dark theme', PLAN));
    assert.strictEqual(made.text, `# Dark theme\n\n${PLAN}`);
    const agreed = stampAgreed(made.text);
    const changed = text(withPlan(agreed, 'Dark theme', `# Dark theme\n\n${PLAN.replace('Add the tokens', 'Add the tokens and a test')}`));
    assert.strictEqual(changed.text.startsWith(agreed.slice(0, agreed.indexOf('# Dark theme'))), true);
    const spec = parseSliceSpec(changed.text, 'p.md');
    assert.strictEqual(!!spec.agreedHash && spec.agreedHash !== spec.bodyHash, true);
    assert.strictEqual(parseSliceSpec(text(withPlan(agreed, 'Dark theme', `# Dark theme\n\n${PLAN}`)).text, 'p.md').agreedHash, spec.agreedHash);
    assert.strictEqual(problem(withPlan(undefined, 'Dark theme', 'Make it dark.')), 'the plan needs "## Acceptance" with at least one "- [ ] ..." check, and "## Tasks" with the work as "- [ ] ..." lines');
  });

  test('saved to a project\'s files: a milestone, then slices in it, show on its roadmap; a plan is not changed under a slice at work or one that is done', () => {
    const root = tmp();
    const PLAN = '## Outcome\n\nI can switch to dark.\n\n## Acceptance\n\n- [ ] Dark colours show (proof: tests | id: dark)\n\n## Tasks\n\n- [ ] Add the tokens\n';
    const saved = <T extends object>(made: T | { problem: string }): T => {
      assert.ok(!('problem' in made), 'problem' in made ? made.problem : '');
      return made as T;
    };
    const load = () => loadWorkspaceRoadmap(root);
    const none = () => undefined;
    // A project with no roadmap: the first milestone makes it, with a list of its own to add slices to
    const first = saved(saveMilestoneFiles(root, { title: 'Scientific', purpose: 'A full scientific calculator.', status: 'active' }));
    assert.deepStrictEqual([first.id, first.added, first.touched], ['M1', true, ['.relay/roadmap.md', '.relay/milestones/M1/roadmap.md']]);
    assert.deepStrictEqual(saved(saveMilestoneFiles(root, { id: 'M1', title: 'Scientific calculator' })).touched, ['.relay/roadmap.md']);
    assert.deepStrictEqual(load().milestones.map((m) => [m.id, m.title, m.status, m.totalSlices]), [['M1', 'Scientific calculator', 'active', 0]]);

    // Slices: each gets a file named after the others, its line and its plan
    const a = saved(saveSliceFiles(root, load(), { milestone: 'M1', title: 'Precedence engine', plan: PLAN, lanes: ['calc/engine.js'] }, none));
    assert.deepStrictEqual([a.specPath, a.added, a.touched], ['.relay/milestones/M1/01-precedence-engine.md', true, ['.relay/milestones/M1/roadmap.md', '.relay/milestones/M1/01-precedence-engine.md']]);
    const b = saved(saveSliceFiles(root, load(), { milestone: 'M1', title: 'Dark theme', plan: PLAN, depends: ['01-precedence-engine.md'] }, none));
    assert.strictEqual(b.specPath, '.relay/milestones/M1/02-dark-theme.md');
    assert.deepStrictEqual(load().milestones[0].slices.map((slice) => [slice.specFile, slice.title, slice.status, slice.depends, slice.lanes, slice.unblocked]), [
      ['01-precedence-engine.md', 'Precedence engine', 'draft', [], ['calc/engine.js'], true],
      ['02-dark-theme.md', 'Dark theme', 'draft', ['01-precedence-engine.md'], [], false],
    ]);
    assert.deepStrictEqual(load().errors, []);
    assert.strictEqual(fs.readFileSync(nodePath.join(root, b.specPath), 'utf8'), `# Dark theme\n\n${PLAN}`);

    // Changed: by its path or its file's name; only its line when no plan is given
    const renamed = saved(saveSliceFiles(root, load(), { milestone: 'M1', slice: '02-dark-theme.md', title: 'Dark theme for the calculator', after: 'first' }, none));
    assert.deepStrictEqual([renamed.added, renamed.touched], [false, ['.relay/milestones/M1/roadmap.md']]);
    assert.deepStrictEqual(load().milestones[0].slices.map((slice) => [slice.specFile, slice.title, slice.status]), [['02-dark-theme.md', 'Dark theme for the calculator', 'draft'], ['01-precedence-engine.md', 'Precedence engine', 'draft']]);
    saved(saveSliceFiles(root, load(), { milestone: 'M1', slice: b.specPath, plan: PLAN.replace('Add the tokens', 'Add the tokens and a test') }, none));
    assert.match(fs.readFileSync(nodePath.join(root, b.specPath), 'utf8'), /Add the tokens and a test/);

    // Refused, in words an agent can act on
    const problemOf = (made: object) => ('problem' in made ? String(made.problem) : '');
    assert.strictEqual(problemOf(saveSliceFiles(root, load(), { milestone: 'M9', title: 'x', plan: PLAN }, none)), 'there is no milestone "M9". Milestones: M1');
    assert.strictEqual(problemOf(saveSliceFiles(root, load(), { milestone: 'M1', slice: '09-none.md', title: 'x' }, none)), 'there is no slice 09-none.md in M1. Its slices: 02-dark-theme.md, 01-precedence-engine.md. To add a new one, leave "slice" out.');
    assert.strictEqual(problemOf(saveSliceFiles(root, load(), { milestone: 'M1', title: 'No plan' }, none)), 'a new slice needs a title and its plan');
    assert.match(problemOf(saveSliceFiles(root, load(), { milestone: 'M1', title: 'Thin', plan: 'Just do it, with some more words to pass.' }, none)), /^the plan needs "## Acceptance"[\s\S]*## How to write a slice's plan/);
    assert.match(problemOf(saveSliceFiles(root, load(), { milestone: 'M1', slice: a.specPath, plan: PLAN }, () => 'reviewing')), /^this slice is being worked on, so its plan cannot be changed/);
    assert.match(problemOf(saveSliceFiles(root, load(), { milestone: 'M1', slice: a.specPath, plan: PLAN }, () => 'done')), /^this slice is done, so its plan stays/);
    // (its title can still change while it is at work, and its plan once it has failed)
    saved(saveSliceFiles(root, load(), { milestone: 'M1', slice: a.specPath, title: 'Operator precedence' }, () => 'reviewing'));
    saved(saveSliceFiles(root, load(), { milestone: 'M1', slice: a.specPath, plan: PLAN }, () => 'failed'));
    assert.strictEqual(findSlice(load(), a.specPath)?.slice.title, 'Operator precedence');
    fs.rmSync(root, { recursive: true, force: true });
  });
});
