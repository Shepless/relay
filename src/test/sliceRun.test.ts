import * as assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';

import { listRunReceipts, receiptInputFrom, reportsDirOf, writeRunReceipt, type ReceiptLedgerItem } from '../roadmap/Receipts';
import { gitHead, loadWorkspaceRoadmap, readSliceSpec } from '../roadmap/Roadmap';
import { acceptanceLine, autoVerifyOn, checkRunsUnasked, finishSliceRun, type SliceRunInput, type SliceVerification } from '../roadmap/SliceRun';
import { acceptanceItems, checkAcceptance, type AcceptanceClaim } from '../roadmap/Verification';

const SPEC = '.relay/milestones/m1/01-thing.md';
const MARKER = `SLICE-RUN-MARKER-${Date.now()}`;
const SLICE_LINE = '- [ ] 01-thing.md — Thing (depends: none)';

/** A git repository (or, with `git: false`, a plain folder) with a project roadmap, a milestone roadmap and a slice spec of three acceptance items (one holding MARKER). */
function makeProject(opts: { git?: boolean } = {}): string {
  const root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-slicerun-')));
  const w = (rel: string, text: string) => { fs.mkdirSync(nodePath.dirname(nodePath.join(root, rel)), { recursive: true }); fs.writeFileSync(nodePath.join(root, rel), text); };
  w('.relay/roadmap.md', '---\ntitle: Demo\n---\n\n## m1: Now\n\n- status: active\n- sub-roadmap: .relay/milestones/m1/roadmap.md\n- The work.\n');
  w('.relay/milestones/m1/roadmap.md', `---\ntitle: M1\nmilestone: m1\n---\n\n${SLICE_LINE}\n`);
  w(SPEC, [
    '---', 'title: Thing', 'milestone: m1', 'slice: 01', '---', '', '## Summary', '', 'Build the thing.', '',
    '## Acceptance', '',
    `- [ ] The thing works (${MARKER}).`,
    '- [ ] It has a test.',
    '- [ ] It is documented.', '',
  ].join('\n'));
  w('src/thing.ts', 'export const thing = 1;\n');
  w('test/thing.test.ts', 'import { thing } from "../src/thing";\n');
  if (opts.git === false) { return root; }
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], { cwd: root });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'init');
  return root;
}

const PASSED_AND_APPROVED: ReceiptLedgerItem[] = [
  { kind: 'diff', author: 'Coder', round: 1, files: ['src/thing.ts'] },
  { kind: 'check', author: 'ProjectCheck', round: 1, passed: true },
  { kind: 'review', author: 'Reviewer', round: 1, verdict: 'approved' },
];

/** A stub verifier: judges the spec's items with `checkAcceptance` from the claims given, as the engine does. */
function stubVerifier(root: string, claims: () => AcceptanceClaim[], check: SliceVerification['check'] = 'passed') {
  const calls: Array<{ spec: string; changedFiles: string[] }> = [];
  const verify = async (req: { spec: string; wsRoot: string; changedFiles: string[] }): Promise<SliceVerification> => {
    calls.push({ spec: req.spec, changedFiles: req.changedFiles });
    const spec = readSliceSpec(req.wsRoot, req.spec);
    assert.ok(typeof spec !== 'string', String(spec));
    const results = checkAcceptance({ items: acceptanceItems(spec), claims: claims(), checkPassed: check === 'passed', pathExists: p => fs.existsSync(nodePath.join(root, p)) });
    return { ok: true, stopped: false, specHash: spec.bodyHash, results, met: results.filter(r => r.status === 'met').length, total: results.length, check, verifier: 'Reviewer' };
  };
  return { calls, verify };
}

const allMet = (): AcceptanceClaim[] => [1, 2, 3].map(n => ({ n, claim: 'met', evidence: ['src/thing.ts', 'test/thing.test.ts'] }));
const secondNotMet = (): AcceptanceClaim[] => allMet().map(c => (c.n === 2 ? { ...c, claim: 'not-met' as const } : c));

function input(root: string, over: Partial<SliceRunInput> & Pick<SliceRunInput, 'verify'>): SliceRunInput {
  return {
    wsRoot: root, spec: SPEC, runId: 'run-1',
    items: () => PASSED_AND_APPROVED,
    changedFiles: ['src/thing.ts'],
    baseSha: undefined,
    headSha: () => gitHead(root),
    stalePacks: [],
    cancelled: () => false,
    thoroughness: 'balanced',
    autoVerify: true,
    ...over,
  };
}

const receiptFiles = (root: string) => { try { return fs.readdirSync(reportsDirOf(root)).filter(n => n.endsWith('.md')); } catch { return []; } };
const statusOf = (root: string) => loadWorkspaceRoadmap(root, { receipts: listRunReceipts(root) }).milestones[0].slices[0].status;
const frontMatter = (file: string) => fs.readFileSync(file, 'utf8').split('\n---\n')[0];

suite('Slice run end (finishSliceRun)', function () {
  // (each project is a real git repository: `git init`, `add` and `commit` are three processes,
  // and a test makes up to five of them; Mocha's 2 s default is too tight under a loaded suite)
  this.timeout(20_000);
  const roots: string[] = [];
  const project = (opts: { git?: boolean } = {}) => { const r = makeProject(opts); roots.push(r); return r; };
  suiteTeardown(() => roots.forEach(r => fs.rmSync(r, { recursive: true, force: true })));

  test('a turn with changed files is verified: one receipt with acceptance-met, -total and -spec; verified only with approval, a passed check and every item met', async () => {
    const root = project();
    const said: string[] = [];
    const v = stubVerifier(root, allMet);
    const done = await finishSliceRun(input(root, { verify: v.verify, say: t => said.push(t) }));
    assert.strictEqual(done.error, undefined);
    assert.strictEqual(v.calls.length, 1);
    assert.deepStrictEqual(v.calls[0], { spec: SPEC, changedFiles: ['src/thing.ts'] });
    assert.deepStrictEqual(receiptFiles(root).length, 1, 'one receipt');
    const head = frontMatter(done.receipt!);
    const hash = (readSliceSpec(root, SPEC) as { bodyHash: string }).bodyHash;
    assert.match(head, /^acceptance-met: 3$/m);
    assert.match(head, /^acceptance-total: 3$/m);
    assert.ok(head.includes(`acceptance-spec: ${hash}`), head);
    assert.strictEqual(statusOf(root), 'verified');
    // (a progress line, then one result line: Markdown text only)
    assert.strictEqual(said.length, 2);
    assert.match(said[1], /Acceptance: 3 of 3 met, check passed/);
    assert.strictEqual(acceptanceLine({ ok: true, stopped: false, results: [], met: 4, total: 5, check: 'passed' }), 'Acceptance: 4 of 5 met, check passed.');

    // One item not met: not verified, whatever the critics and the check said
    const notMet = project();
    await finishSliceRun(input(notMet, { verify: stubVerifier(notMet, secondNotMet).verify }));
    assert.match(frontMatter(receiptFiles(notMet).map(n => nodePath.join(reportsDirOf(notMet), n))[0]), /^acceptance-met: 2$/m);
    assert.notStrictEqual(statusOf(notMet), 'verified');

    // Every item met, but the critics asked for changes: not verified
    const rejected = project();
    await finishSliceRun(input(rejected, {
      verify: stubVerifier(rejected, allMet).verify,
      items: () => [...PASSED_AND_APPROVED.slice(0, 2), { kind: 'review', author: 'Reviewer', round: 1, verdict: 'changes-needed' }],
    }));
    assert.notStrictEqual(statusOf(rejected), 'verified');

    // Every item claimed met and approved, but the check failed: nothing is met, not verified
    const failed = project();
    await finishSliceRun(input(failed, {
      verify: stubVerifier(failed, allMet, 'failed').verify,
      items: () => [PASSED_AND_APPROVED[0], { kind: 'check', author: 'ProjectCheck', round: 1, passed: false }, PASSED_AND_APPROVED[2]],
    }));
    assert.notStrictEqual(statusOf(failed), 'verified');
  });

  test('no verifier turn with no changed files, when stopped, at fast, or with autoVerify off: the receipt is the v0.5 one', async () => {
    const cases: Array<[string, Partial<SliceRunInput>]> = [
      ['no changed files', { changedFiles: [] }],
      ['cancelled', { cancelled: () => true }],
      ['fast', { thoroughness: 'fast' }],
      ['autoVerify off', { autoVerify: false }],
    ];
    for (const [name, over] of cases) {
      const root = project();
      const v = stubVerifier(root, allMet);
      const said: string[] = [];
      const done = await finishSliceRun(input(root, { ...over, verify: v.verify, say: t => said.push(t) }));
      assert.strictEqual(v.calls.length, 0, `${name}: the verifier is not called`);
      assert.strictEqual(done.verified, false, name);
      assert.deepStrictEqual(said, [], `${name}: nothing said in the chat`);
      assert.strictEqual(receiptFiles(root).length, 1, `${name}: one receipt`);
      // The same receipt v0.5 wrote, from the same input (only written there: no git needed)
      const v05 = project({ git: false });
      const full = input(root, { ...over, verify: v.verify });
      const expected = writeRunReceipt(v05, receiptInputFrom({
        spec: SPEC, runId: full.runId, items: full.items(), changedFiles: full.changedFiles, baseSha: full.baseSha, headSha: await gitHead(root), stalePacks: [],
      }));
      assert.strictEqual(fs.readFileSync(done.receipt!, 'utf8'), fs.readFileSync(expected, 'utf8'), `${name}: written as in v0.5`);
      assert.ok(!/acceptance-/.test(fs.readFileSync(done.receipt!, 'utf8')), `${name}: no acceptance results`);
    }
    // Nothing changed and nothing on the ledger: no receipt at all, as before
    const quiet = project();
    const v = stubVerifier(quiet, allMet);
    const done = await finishSliceRun(input(quiet, { changedFiles: [], items: () => [], verify: v.verify }));
    assert.strictEqual(done.receipt, undefined);
    assert.strictEqual(receiptFiles(quiet).length, 0);
    assert.strictEqual(v.calls.length, 0);
  });

  test('a follow-up turn that changes a file after a verified run is verified again, and its receipt decides the status', async () => {
    const root = project();
    let claims = allMet;
    const v = stubVerifier(root, () => claims());
    const first = await finishSliceRun(input(root, { verify: v.verify, runId: 'run-1' }));
    assert.strictEqual(statusOf(root), 'verified');
    // (the follow-up comes later than the first turn's end)
    const past = new Date(Date.now() - 10_000);
    fs.utimesSync(first.receipt!, past, past);
    fs.writeFileSync(nodePath.join(root, 'src/thing.ts'), 'export const thing = 2;\n');
    claims = secondNotMet;
    const second = await finishSliceRun(input(root, { verify: v.verify, runId: 'run-2', items: () => [], changedFiles: ['src/thing.ts'] }));
    assert.strictEqual(v.calls.length, 2, 'verified again on its own');
    assert.strictEqual(receiptFiles(root).length, 2, 'one more receipt for the one more turn');
    const latest = loadWorkspaceRoadmap(root, { receipts: listRunReceipts(root) }).milestones[0].slices[0];
    assert.strictEqual(latest.receipt?.file, second.receipt, 'the newer receipt is the one read');
    assert.deepStrictEqual(latest.receipt?.acceptance && [latest.receipt.acceptance.met, latest.receipt.acceptance.total], [2, 3]);
    assert.notStrictEqual(latest.status, 'verified', 'its receipt, not the older verified one, decides');
  });

  test('one receipt per turn, no acceptance item text in it; a failed or stopped verifier leaves every item unknown; the slice line is untouched', async () => {
    const root = project();
    const roadmapFile = nodePath.join(root, '.relay/milestones/m1/roadmap.md');
    const roadmapBefore = fs.readFileSync(roadmapFile);
    const specBefore = fs.readFileSync(nodePath.join(root, SPEC));
    const done = await finishSliceRun(input(root, { verify: stubVerifier(root, allMet).verify }));
    assert.deepStrictEqual(receiptFiles(root), [nodePath.basename(done.receipt!)], 'verification adds no second file');
    const text = fs.readFileSync(done.receipt!, 'utf8');
    assert.ok(text.includes('## Acceptance'), 'the acceptance table is there');
    assert.ok(!text.includes(MARKER), 'no acceptance item text in the receipt');
    for (const words of ['The thing works', 'It has a test', 'It is documented']) { assert.ok(!text.includes(words), words); }
    assert.ok(fs.readFileSync(roadmapFile).equals(roadmapBefore), 'the milestone roadmap is byte for byte unchanged');
    assert.ok(fs.readFileSync(roadmapFile, 'utf8').includes(SLICE_LINE));
    assert.ok(fs.readFileSync(nodePath.join(root, SPEC)).equals(specBefore), 'the spec is unchanged (no item ticked)');

    for (const verify of [
      async (): Promise<SliceVerification> => { throw new Error('boom'); },
      async (): Promise<SliceVerification> => ({ ok: false, stopped: true, results: [], met: 0, total: 0, check: 'none' }),
    ]) {
      const other = project();
      const said: string[] = [];
      const res = await finishSliceRun(input(other, { verify, say: t => said.push(t) }));
      assert.strictEqual(receiptFiles(other).length, 1, 'still the turn\'s one receipt');
      // (every item unknown: due but unfinished, so the critics' word alone cannot verify the slice)
      const head = frontMatter(res.receipt!);
      assert.match(head, /^acceptance-met: 0$/m);
      assert.match(head, /^acceptance-total: 3$/m);
      assert.match(said.at(-1)!, /Acceptance not verified/);
      assert.notStrictEqual(statusOf(other), 'verified');
    }
  });
});

suite('Slice run end: who may start the project check and the verifier', () => {
  test('the check runs unasked only in Relay\'s Auto-approve as it applies to the connected session', () => {
    // Before the runner connected the toolbar offered Relay's Permissions (default `auto`);
    // once connected the runner has modes of its own, so that pick never applied: ask
    assert.strictEqual(checkRunsUnasked({ pick: 'auto', runnerHasModes: false, readOnly: false, background: false }), true, 'unconnected view alone would skip the ask');
    assert.strictEqual(checkRunsUnasked({ pick: 'auto', runnerHasModes: true, readOnly: false, background: false }), false, 'connected runner with modes, default pick: asks');
    assert.strictEqual(checkRunsUnasked({ pick: 'auto', runnerHasModes: false, readOnly: false, background: false }), true, 'no modes, auto: does not ask');
    assert.strictEqual(checkRunsUnasked({ pick: 'ask', runnerHasModes: false, readOnly: false, background: false }), false, 'no modes, ask: asks');
    assert.strictEqual(checkRunsUnasked({ pick: undefined, runnerHasModes: false, readOnly: false, background: false }), false, 'no pick: asks');
    assert.strictEqual(checkRunsUnasked({ pick: 'auto', runnerHasModes: false, readOnly: true, background: false }), false, 'read-only agent: asks');
    assert.strictEqual(checkRunsUnasked({ pick: undefined, runnerHasModes: true, readOnly: false, background: true }), true, 'background task: does not ask');
  });

  test('autoVerify: any level set to false turns it off; a workspace never turns it on against the user', () => {
    assert.strictEqual(autoVerifyOn({ defaultValue: true }), true, 'default');
    assert.strictEqual(autoVerifyOn(undefined), true, 'nothing inspected');
    assert.strictEqual(autoVerifyOn({ defaultValue: true, globalValue: false, workspaceValue: true }), false, 'user false + workspace true');
    assert.strictEqual(autoVerifyOn({ defaultValue: true, globalValue: true, workspaceValue: false }), false, 'user true + workspace false');
    assert.strictEqual(autoVerifyOn({ defaultValue: true, workspaceValue: false }), false, 'user unset + workspace false');
    assert.strictEqual(autoVerifyOn({ defaultValue: true, globalValue: false, workspaceFolderValue: true }), false, 'user false + folder true');
    assert.strictEqual(autoVerifyOn({ defaultValue: true, globalValue: undefined, workspaceValue: undefined, workspaceFolderValue: undefined }), true, 'all unset');
  });
});
