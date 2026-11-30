import * as assert from 'node:assert/strict';
import type { Baseline, CoreView } from './contracts/core';
import { checkingSaid, filesSaid, heldToBuild, keptSaid, movingSaid, notReadyNote, outsideSaid, putRightSaid, readySaid, tookSaid, waitsForSwitch, waitsToBuild } from './core';

suite('The new core, as it is said to the owner (one sentence for each fact)', () => {
  const NOW = Date.UTC(2026, 10, 29, 22, 0);
  const HOUR = 60 * 60_000;
  const baseline = (more: Partial<Baseline>): Baseline => ({ state: 'passed', running: false, recipe: null, at: NOW - 2 * HOUR, tookMs: 23_000, commit: 'b194f10', tail: null, missing: [], hooks: [], ...more });
  const core = (given: Baseline | null, need: CoreView['need'] = null): CoreView => ({ on: true, main: 'main', baseline: given, need, outside: [] });
  const need = (working: boolean, missing: string[] = []): NonNullable<CoreView['need']> => ({ kind: 'set-up', text: 'Nothing is built in this project until it can be installed and tested in a fresh copy of it.', missing, output: null, working });
  const MISSING = 'Its tests do not pass in a fresh copy: `npm test` ended with exit code 1 on the project as it is, before any slice.';

  test('ready to build: when it was checked and how long installing and testing took; a project with no tests says so', () => {
    assert.deepEqual(readySaid(core(baseline({})), NOW), { state: 'ready', text: 'Ready to build · checked 2h ago · installs and its tests pass in 23 s', head: 'Ready to build', rest: 'Checked 2h ago · installs and its tests pass in 23 s', working: false });
    assert.equal(readySaid(core(baseline({ state: 'no_tests', tookMs: 14_000, at: NOW - 5 * 60_000 })), NOW)?.text, 'Ready to build · checked 5m ago · installs in 14 s; it has no tests');
    assert.equal(readySaid(core(baseline({ running: true })), NOW)?.working, true, 'being checked again: it is still ready, and says it is being checked');
  });

  test('being checked for the first time, and not ready with what is missing in plain words', () => {
    assert.deepEqual(readySaid(core(null, need(true)), NOW), { state: 'checking', text: 'Checking it can be built…', head: 'Checking it can be built…', rest: '', working: true });
    assert.equal(readySaid(core(baseline({ state: 'none', at: null, tookMs: null }), need(true)), NOW)?.state, 'checking');
    assert.deepEqual(readySaid(core(baseline({ state: 'failed', missing: [MISSING] }), need(false, [MISSING])), NOW), { state: 'not_ready', text: `Not ready: ${MISSING}`, head: 'Not ready', rest: MISSING, working: false });
    assert.equal(readySaid(core(baseline({ state: 'failed', missing: [MISSING] }), need(true, [MISSING])), NOW)?.working, true);
  });

  test('with the new core off nothing is said', () => {
    assert.equal(readySaid(undefined, NOW), undefined);
    assert.equal(notReadyNote(undefined), undefined);
    assert.equal(waitsToBuild(undefined), undefined);
  });

  test('the note is left only when a check has failed, and a waiting slice says which of the two it waits for', () => {
    const failed = core(baseline({ state: 'failed', missing: [MISSING] }), need(false, [MISSING]));
    assert.equal(notReadyNote(failed), `Relay cannot build in this project yet. ${MISSING} Nothing is built until that is put right; slices you start wait, and start by themselves once it is.`);
    assert.equal(waitsToBuild(failed), 'waiting until the project can be built: see Relay’s note');
    const checking = core(null, need(true));
    assert.equal(notReadyNote(checking), undefined, 'still being checked: there is nothing to say yet');
    assert.equal(waitsToBuild(checking), 'waiting until Relay has checked the project can be built');
    assert.equal(notReadyNote(core(baseline({}))), undefined);
    assert.equal(waitsToBuild(core(baseline({}))), undefined);
  });

  test('a check under way says what Relay is doing and for how long, in the one sentence the project\'s row and a waiting slice both use', () => {
    const at = (step: 'copy' | 'install' | 'test', ago: number) => core(baseline({ state: 'none', at: null, tookMs: null, running: true, doing: { step, since: NOW - ago } }), need(true));
    assert.equal(checkingSaid(at('copy', 5000), NOW), 'Checking the project can be built: making a fresh copy of it');
    assert.equal(checkingSaid(at('install', 40_000), NOW), 'Checking the project can be built: installing what it needs');
    assert.equal(checkingSaid(at('test', 130_000), NOW), 'Checking the project can be built: running its tests, 2 min so far');
    assert.equal(checkingSaid(core(baseline({})), NOW), undefined, 'nothing under way: nothing said');
    assert.deepEqual(readySaid(at('test', 130_000), NOW), { state: 'checking', text: 'Checking it can be built… running its tests, 2 min so far', head: 'Checking it can be built…', rest: 'Running its tests, 2 min so far', working: true });
    assert.equal(waitsToBuild(at('install', 5 * 60_000), NOW), 'waiting: checking the project can be built: installing what it needs, 5 min so far');
    // (a slice held while a failed baseline is run again says the same; when nothing runs, which of the two it waits for)
    assert.equal(heldToBuild(core(baseline({ state: 'failed', running: true, doing: { step: 'test', since: NOW - 60_000 } })), NOW), 'waiting: checking the project can be built: running its tests, 1 min so far');
    assert.equal(heldToBuild(core(baseline({ state: 'failed' })), NOW), 'waiting until the project can be built: see Relay’s note');
  });

  test('a project Relay is moving to its new core by itself: one sentence, with how far along its first check is, for the Project page, the row in Settings and a slice that waits', () => {
    const moving = (given: Baseline | null): CoreView => ({ on: false, switching: true, main: null, baseline: given, need: null, outside: [] });
    const testing = moving(baseline({ state: 'none', at: null, tookMs: null, running: true, doing: { step: 'test', since: NOW - 70_000 } }));
    assert.equal(movingSaid(testing, NOW), 'Relay is moving this project to its new core: checking it can be built: running its tests, 1 min so far');
    assert.equal(movingSaid(moving(null), NOW), 'Relay is moving this project to its new core', 'before its check has begun (it waits for a slice in flight)');
    assert.deepEqual(readySaid(testing, NOW), { state: 'checking', text: 'Relay is moving this project to its new core: checking it can be built: running its tests, 1 min so far', head: 'Moving to the new core…', rest: 'Checking it can be built: running its tests, 1 min so far', working: true });
    assert.equal(waitsForSwitch(testing, NOW), 'waiting: Relay is moving this project to its new core: checking it can be built: running its tests, 1 min so far');
    // Not being moved: nothing of it is said, on or off
    assert.equal(movingSaid(core(baseline({})), NOW), undefined);
    assert.equal(movingSaid(undefined, NOW), undefined);
    assert.equal(readySaid({ on: false, main: null, baseline: null, need: null, outside: [] }, NOW), undefined);
    assert.equal(notReadyNote(testing), undefined);
    assert.equal(waitsToBuild(testing, NOW), undefined);
  });

  test('the project\'s old .relay folder held files the records did not have: where they are kept is said', () => {
    assert.equal(keptSaid({ detail: 'notes/new.md' }), 'Relay removed its old .relay folder from the project. 1 file in it was not in Relay\'s records: it is kept there, under "kept from the project": notes/new.md.');
    assert.equal(keptSaid({ detail: 'notes/new.md\nnotes/other.md' }), 'Relay removed its old .relay folder from the project. 2 files in it were not in Relay\'s records: they are kept there, under "kept from the project": notes/new.md, other.md.');
  });

  test('what was changed outside Relay: how many files, the commit, the first five, a file beside the one before it by its name alone', () => {
    assert.equal(outsideSaid({ files: ['backend/app/x.py', 'backend/app/y.py'], commit: 'b194f10' }), '2 files were changed outside Relay and committed as b194f10: backend/app/x.py, y.py.');
    assert.equal(outsideSaid({ files: ['README.md'], commit: 'c0ffee1' }), '1 file was changed outside Relay and committed as c0ffee1: README.md.');
    assert.equal(filesSaid(['a/1', 'a/2', 'b/3', '4', 'a/5', 'a/6', 'a/7', 'a/8']), 'a/1, 2, b/3, 4, a/5 and 3 more');
    // (a file in a folder above the one before it is not said as if it were beside it)
    assert.equal(filesSaid(['backend/app/y.py', 'backend/x.py']), 'backend/app/y.py, backend/x.py');
  });

  test('the folder put right: what Relay did, and where what was there is kept', () => {
    assert.equal(
      putRightSaid({ text: 'Gave up a merge that was left half way in the folder. Returned the folder from the branch x to main; x is kept', detail: 'The files as they were found are kept as refs/relay/kept/1-abc1234' }),
      'Relay put the project folder right before merging. Gave up a merge that was left half way in the folder. Returned the folder from the branch x to main; x is kept. The files as they were found are kept as refs/relay/kept/1-abc1234.',
    );
  });

  test('how long something took', () => {
    assert.deepEqual([tookSaid(400), tookSaid(9_000), tookSaid(89_000), tookSaid(140_000), tookSaid(65 * 60_000)], ['1 s', '9 s', '89 s', '2 min', '1 h 05 min']);
  });
});
