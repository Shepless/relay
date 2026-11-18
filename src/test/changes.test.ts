import * as assert from 'assert';
import { execFileSync } from 'node:child_process';
import * as nodeFs from 'node:fs';
import * as nodeOs from 'node:os';
import * as nodePath from 'node:path';
import * as vscode from 'vscode';

import { ChangeTracker, isHousekeepingPath } from '../changes/ChangeTracker';
import { relayDir } from '../utils/RelayHome';
import { WorkspaceSnapshots } from '../changes/WorkspaceSnapshot';
import { reconcilePendingChanges } from '../changes/ChangeReconciler';
import { ChangesPanel, type ChangeGroup } from '../changes/ChangesView';
import { contentBeforeDiffs, countLineChanges, FileDiff } from '../changes/diffUtil';
import { fingerprint } from '../utils/Logger';
import { isApproval, PERMISSION_APPROVED, PermissionTool } from '../chat/PermissionTool';
import { TurnRouter } from '../chat/TurnRouter';
import { offersModel, runOnRoutes } from '../chat/TeamTurn';
import type { SessionManager } from '../core/SessionManager';
import { markEdited } from '../chat/proposed';
import { exitPlanText, isExitPlanRequest, PermissionHandler } from '../handlers/PermissionHandler';
import { isClaudePlanFile, rescuedPlan } from '../chat/RelayChatParticipant';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';

/** ChangeTracker over in-memory files and storage, as the extension drives it turn after turn. */
function memoryTracker(initial: Record<string, string> = {}, options: ConstructorParameters<typeof ChangeTracker>[3] = {}) {
  const files = new Map(Object.entries(initial));
  const values = new Map<string, unknown>();
  const io = {
    read: async (p: string) => files.get(p) ?? null,
    readDisk: async (p: string) => files.get(p) ?? null,
    write: async (p: string, c: string) => { files.set(p, c); },
    remove: async (p: string) => { files.delete(p); },
  };
  const store = {
    get: <T>(key: string) => values.get(key) as T | undefined,
    update: async (key: string, value: unknown) => { values.set(key, value); },
  };
  return { files, values, tracker: new ChangeTracker(io, store, undefined, options), reopen: () => new ChangeTracker(io, store, undefined, options) };
}

const update = (oldText: string, newText: string): FileDiff => ({ oldText, newText, _meta: { kind: 'update' } });

suite('Pending changes across turns (ChangeTracker)', () => {
  test('a permission snapshot left by an edit VS Code showed natively is dropped, so the next turn starts fresh', async () => {
    const { files, tracker } = memoryTracker({ a: 'v1' });
    await tracker.captureBaseline('a'); // permission request, turn 1
    files.set('a', 'v2'); // the agent writes; VS Code shows it natively
    await tracker.keep('a'); // what the end of the turn does for natively shown files
    assert.strictEqual(tracker.get('a'), undefined);

    await tracker.captureBaseline('a'); // turn 2
    files.set('a', 'v3');
    assert.ok(await tracker.noteAgentResult('a'));
    assert.strictEqual(tracker.get('a')?.baseline, 'v2', 'diff of turn 2 starts from what turn 1 left');
  });

  test('prune drops unchanged snapshots of the given files only', async () => {
    const { files, tracker } = memoryTracker({ rejected: 'r', mine: 'm', other: 'o' });
    await tracker.captureBaseline('rejected'); // permission denied: never written
    await tracker.captureBaseline('mine');
    files.set('mine', 'm2'); // written: a real pending change
    await tracker.captureBaseline('other'); // another session, about to write
    await tracker.prune(p => p === 'rejected' || p === 'mine');
    assert.strictEqual(tracker.get('rejected'), undefined);
    assert.ok(tracker.get('mine'), 'changed files stay pending');
    assert.ok(tracker.get('other'), 'files of other turns are left alone');
  });

  test('prune skips entries removed meanwhile', async () => {
    const { tracker } = memoryTracker({ a: 'x' });
    await tracker.captureBaseline('a');
    const pruning = tracker.prune();
    await tracker.keep('a');
    await pruning;
    assert.strictEqual(tracker.size, 0);
  });

  test('two turns without Keep: the card keeps the first baseline and Undo restores the pre-agent content', async () => {
    const { files, tracker } = memoryTracker({ a: 'v1' });
    await tracker.noteTurnChange('a', 'v1');
    files.set('a', 'v2');
    assert.ok(await tracker.noteAgentResult('a'));
    await tracker.noteTurnChange('a', 'v2'); // turn 2 found by the workspace snapshot
    files.set('a', 'v3');
    assert.ok(await tracker.noteAgentResult('a'));
    assert.strictEqual(tracker.get('a')?.baseline, 'v1');
    assert.deepStrictEqual(await tracker.undo('a'), { undone: true, userEdited: false });
    assert.strictEqual(files.get('a'), 'v1');
  });

  test('Keep between turns: the next card starts from the kept content', async () => {
    const { files, tracker } = memoryTracker({ a: 'v1' });
    await tracker.captureBaseline('a');
    files.set('a', 'v2');
    await tracker.noteAgentResult('a');
    await tracker.keep('a');
    await tracker.captureBaseline('a');
    files.set('a', 'v3');
    await tracker.noteAgentResult('a');
    assert.strictEqual(tracker.get('a')?.baseline, 'v2');
    await tracker.undo('a');
    assert.strictEqual(files.get('a'), 'v2', 'Undo goes back to the kept content only');
  });

  test('the user edits between turns: Undo refuses until forced', async () => {
    const { files, tracker } = memoryTracker({ a: 'v1' });
    await tracker.captureBaseline('a');
    files.set('a', 'v2');
    await tracker.noteAgentResult('a');
    files.set('a', 'v2 + user');
    assert.deepStrictEqual(await tracker.undo('a'), { undone: false, userEdited: true });
    assert.strictEqual(files.get('a'), 'v2 + user');
  });

  test('an unchanged result drops the entry; a changed one records what the agent left', async () => {
    const { files, tracker } = memoryTracker({ same: 's', changed: 'c' });
    await tracker.captureBaseline('same');
    await tracker.captureBaseline('changed');
    files.set('changed', 'c2');
    assert.strictEqual(await tracker.noteAgentResult('same'), false);
    assert.strictEqual(await tracker.noteAgentResult('changed'), true);
    assert.strictEqual(tracker.get('same'), undefined);
    assert.strictEqual(tracker.get('changed')?.agentText, 'c2');
  });

  test('a new file: Undo deletes it; a deleted file: Undo restores it', async () => {
    const { files, tracker } = memoryTracker({ gone: 'old' });
    await tracker.captureBaseline('new');
    files.set('new', 'created');
    await tracker.noteAgentResult('new');
    await tracker.captureBaseline('gone');
    files.delete('gone');
    assert.ok(await tracker.noteAgentResult('gone'));
    await tracker.undoAll();
    assert.strictEqual(files.has('new'), false);
    assert.strictEqual(files.get('gone'), 'old');
    assert.strictEqual(tracker.size, 0);
  });

  test('captureBaseline keeps an existing baseline; versions grow so diff URIs are not cached', async () => {
    const { files, tracker } = memoryTracker({ a: 'v1' });
    await tracker.captureBaseline('a');
    const first = tracker.get('a')!.version;
    files.set('a', 'v2');
    await tracker.captureBaseline('a');
    assert.strictEqual(tracker.get('a')?.baseline, 'v1');
    await tracker.keep('a');
    await tracker.captureBaseline('a');
    assert.ok(tracker.get('a')!.version > first);
  });

  test('large texts are kept as blobs, saves are batched, and a flushed tracker restores them', async () => {
    const os = await import('node:os'); const fs = await import('node:fs'); const path = await import('node:path');
    const blobDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-blobs-'));
    const big = 'x'.repeat(5000);
    const { files, values, tracker, reopen } = memoryTracker({ a: big }, { blobDir, saveDelayMs: 50 });
    await tracker.captureBaseline('a'); files.set('a', big + 'y'); await tracker.noteAgentResult('a');
    assert.strictEqual(values.get('relay.pendingChanges'), undefined, 'not saved yet (batched)');
    await tracker.flush();
    assert.ok(!JSON.stringify(values.get('relay.pendingChanges')).includes(big), 'the index holds no full text');
    const again = reopen();
    assert.strictEqual(again.get('a')?.baseline, big);
    assert.strictEqual(again.get('a')?.agentText, big + 'y');
    fs.rmSync(blobDir, { recursive: true, force: true });
  });

  test('pending changes survive a restart; keepAll can be limited to some files', async () => {
    const { files, tracker, reopen } = memoryTracker({ a: 'a1', b: 'b1' });
    for (const p of ['a', 'b']) { await tracker.captureBaseline(p); files.set(p, p + '2'); await tracker.noteAgentResult(p); }
    const again = reopen();
    assert.deepStrictEqual(again.list().map(([p]) => p), ['a', 'b']);
    await again.keepAll(p => p === 'a');
    assert.deepStrictEqual(again.list().map(([p]) => p), ['b']);
  });

  test('concurrent calls on one file run in order', async () => {
    const { files, tracker } = memoryTracker({ a: 'v1' });
    const capture = tracker.captureBaseline('a');
    files.set('a', 'v2'); // written before the capture ran: the baseline is what it read
    const result = tracker.noteAgentResult('a');
    await Promise.all([capture, result]);
    assert.strictEqual(tracker.get('a'), undefined, 'captured after the write: nothing to show');
  });

  test('external diffs are adopted only when the disk holds their new text', async () => {
    const { files, tracker } = memoryTracker({ a: 'new' });
    await tracker.noteExternalDiff('a', 'fragment', 'other');
    assert.strictEqual(tracker.get('a'), undefined);
    await tracker.noteExternalDiff('a', 'old', 'new');
    assert.strictEqual(tracker.get('a')?.baseline, 'old');
    files.set('a', 'newer');
    await tracker.noteExternalDiff('a', 'new', 'newer');
    assert.strictEqual(tracker.get('a')?.baseline, 'old', 'later diffs keep the first baseline');
    assert.strictEqual(tracker.get('a')?.agentText, 'newer');
  });
});

suite('Files never tracked', () => {
  test("a runner's own files (setIgnore) are never listed; others are", async () => {
    const { tracker } = memoryTracker({ '/home/u/.claude/plans/x.md': 'plan', '/ws/a.ts': 'a' });
    tracker.setIgnore(p => p.startsWith('/home/u/.claude/'));
    await tracker.captureBaseline('/home/u/.claude/plans/x.md');
    await tracker.beforeAgentWrite('/home/u/.claude/plans/x.md', 'plan 2');
    await tracker.noteTurnChange('/home/u/.claude/plans/x.md', 'plan');
    await tracker.captureBaseline('/ws/a.ts');
    await tracker.beforeAgentWrite('/ws/a.ts', 'b');
    assert.deepStrictEqual(tracker.list().map(([p]) => p), ['/ws/a.ts']);
  });

  test('housekeeping: runner state folders and hand-off worktrees, never the workspace', () => {
    const home = '/home/u';
    assert.ok(isHousekeepingPath('/home/u/.claude/plans/x.md', home));
    assert.ok(isHousekeepingPath('/home/u/.codex/sessions/a.jsonl', home));
    assert.ok(isHousekeepingPath('/home/u/.gemini/settings.json', home));
    assert.ok(isHousekeepingPath('/home/u/.relay/worktrees/r-1/a.ts', home));
    assert.ok(!isHousekeepingPath('/home/u/.claudette/a.md', home), 'a folder that only starts like one');
    assert.ok(!isHousekeepingPath('/home/u/.relay/agents/a.agent.md', home));
    assert.ok(!isHousekeepingPath('/home/u/project/a.ts', home));
    // (this window's own relay folder: $RELAY_HOME in tests and the dev window)
    assert.ok(isHousekeepingPath(nodePath.join(relayDir(), 'worktrees', 'x', 'a.ts')));
    assert.ok(!isHousekeepingPath(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '/ws/a.ts'));
  });

  test('housekeeping files are never tracked, whatever setIgnore says', async () => {
    const worktreeFile = nodePath.join(relayDir(), 'worktrees', 'r-1', 'a.ts');
    const { tracker } = memoryTracker({ [worktreeFile]: 'a', '/ws/a.ts': 'a' });
    tracker.setIgnore(() => false);
    assert.strictEqual(await tracker.captureBaseline(worktreeFile), false);
    await tracker.noteTurnChange(worktreeFile, 'a');
    assert.strictEqual(await tracker.captureBaseline('/ws/a.ts'), true, 'created: a provisional entry');
    assert.strictEqual(await tracker.captureBaseline('/ws/a.ts'), false, 'already there: not this call\'s');
    await tracker.discard('/ws/a.ts');
    assert.deepStrictEqual(tracker.list(), []);
  });
});

suite('Pre-edit content from reported diffs (contentBeforeDiffs)', () => {
  test('hunks of one update, in file order', () => {
    assert.strictEqual(contentBeforeDiffs([update('a\nb\n', 'a\nB\n'), update('d\ne\n', 'd\nE\n')], 'a\nB\nc\nd\nE\n'), 'a\nb\nc\nd\ne\n');
  });

  test('a hunk whose new text repeats earlier in the file is matched after the previous hunk', () => {
    assert.strictEqual(contentBeforeDiffs([update('x\n', 'y\n'), update('z\n', 'y\n')], 'y\ny\n'), 'x\nz\n');
  });

  test('an append hunk with the last line as context', () => {
    assert.strictEqual(contentBeforeDiffs([update('last\n', 'last\n# more\n')], 'first\nlast\n# more\n'), 'first\nlast\n');
  });

  test('add, delete and rewrite', () => {
    assert.strictEqual(contentBeforeDiffs([{ oldText: null, newText: 'n\n', _meta: { kind: 'add' } }], 'n\n'), null);
    assert.strictEqual(contentBeforeDiffs([{ oldText: 'o\n', newText: '', _meta: { kind: 'delete' } }], null), 'o\n');
    assert.strictEqual(contentBeforeDiffs(
      [{ oldText: 'o\n', newText: '', _meta: { kind: 'delete' } }, { oldText: null, newText: 'n\n', _meta: { kind: 'add' } }], 'n\n'), 'o\n');
  });

  test('without _meta.kind: a missing oldText means a new file', () => {
    assert.strictEqual(contentBeforeDiffs([{ newText: 'n\n' }], 'n\n'), null);
    assert.strictEqual(contentBeforeDiffs([{ oldText: 'a', newText: 'b' }], 'xbx'), 'xax');
  });

  test('an add, then updates of the same file in a later call of the turn', () => {
    // Undone last call first: the update, then the add
    const afterUpdate = contentBeforeDiffs([update('1\n', '2\n')], '2\n');
    assert.strictEqual(afterUpdate, '1\n');
    assert.strictEqual(contentBeforeDiffs([{ oldText: null, newText: '1\n', _meta: { kind: 'add' } }], afterUpdate!), null);
  });

  test('diffs that no longer match what is on disk give up', () => {
    assert.strictEqual(contentBeforeDiffs([update('a', 'b')], 'c'), undefined, 'changed again since');
    assert.strictEqual(contentBeforeDiffs([update('a', 'b')], null), undefined, 'deleted since');
    assert.strictEqual(contentBeforeDiffs([{ oldText: null, newText: 'n', _meta: { kind: 'add' } }], 'other'), undefined);
    assert.strictEqual(contentBeforeDiffs([{ oldText: 'o', newText: '', _meta: { kind: 'delete' } }], 'still here'), undefined);
    assert.strictEqual(contentBeforeDiffs([update('a', '')], 'abc'), undefined, 'an empty new text cannot be located');
  });

  test('no diffs: the content as it is', () => {
    assert.strictEqual(contentBeforeDiffs([], 'x'), 'x');
  });
});

suite('Line counts and log fingerprints', () => {
  test('countLineChanges counts added and removed lines', () => {
    assert.deepStrictEqual(countLineChanges('a\nb\n', 'a\nB\nc\n'), { added: 2, removed: 1 });
    assert.deepStrictEqual(countLineChanges('', 'x\n'), { added: 1, removed: 0 });
    assert.deepStrictEqual(countLineChanges('same\n', 'same\n'), { added: 0, removed: 0 });
  });

  test('fingerprint tells contents apart without showing them', () => {
    assert.strictEqual(fingerprint('secret code'), fingerprint('secret code'));
    assert.notStrictEqual(fingerprint('secret code'), fingerprint('secret cods'));
    assert.ok(!fingerprint('secret code').includes('secret'));
    assert.match(fingerprint('abc'), /^3c#[0-9a-f]{8}$/);
    assert.strictEqual(fingerprint(null), 'missing');
    assert.strictEqual(fingerprint(undefined), 'unknown');
  });
});

suite('Permission answers from the Chat view', () => {
  const result = (text: string) => new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(text)]);

  test('only the tool\'s own result is an approval: "Skip" resolves too, with VS Code\'s text', () => {
    assert.strictEqual(isApproval(result(PERMISSION_APPROVED)), true);
    assert.strictEqual(isApproval(result('The user chose to skip the tool call, they want to proceed without running it')), false);
    assert.strictEqual(isApproval(result('approved')), false);
    assert.strictEqual(isApproval(new vscode.LanguageModelToolResult([])), false);
  });
});

suite('Answering permission requests after VS Code snapshotted the files', () => {
  const request = (sessionId: string, path: string): RequestPermissionRequest => ({
    sessionId,
    toolCall: { toolCallId: 't1', title: 'Edit', kind: 'edit', status: 'pending', locations: [{ path }] },
    options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }],
  });
  const newRouter = () => {
    const { tracker } = memoryTracker({ '/w/a.py': 'v1' });
    const router = new TurnRouter(tracker, new PermissionTool());
    const turn = router.begin('s1', {} as vscode.ChatResponseStream, new vscode.CancellationTokenSource().token);
    return { router, turn, tracker };
  };

  test('waits until the externalEdit of the file has started', async () => {
    const { router, turn } = newRouter();
    let start = () => {};
    turn.editStarts.set('/w/a.py', new Promise<void>(r => { start = r; }));
    let answered = false;
    const prepared = router.prepareAnswer(request('s1', '/w/a.py')).then(() => { answered = true; });
    await new Promise(r => setTimeout(r, 50));
    assert.strictEqual(answered, false, 'no answer before VS Code snapshotted the file');
    start();
    await prepared;
    assert.strictEqual(answered, true);
    assert.ok(turn.permissionPaths.has('/w/a.py'));
  });

  test('gives up waiting after the timeout', async () => {
    const { router, turn } = newRouter();
    turn.editStarts.set('/w/a.py', new Promise<void>(() => {}));
    const t0 = Date.now();
    await router.prepareAnswer(request('s1', '/w/a.py'), 100);
    assert.ok(Date.now() - t0 < 2000);
  });

  test('files without an externalEdit and requests outside a turn answer at once; the file is snapshotted', async () => {
    const { router, tracker } = newRouter();
    await router.prepareAnswer(request('s1', '/w/a.py'));
    await router.prepareAnswer(request('other-session', '/w/a.py'));
    await new Promise(r => setTimeout(r, 0));
    assert.strictEqual(tracker.get('/w/a.py')?.baseline, 'v1');
  });

  test('auto-approved requests wait for the preparation too', async () => {
    const config = vscode.workspace.getConfiguration('relay');
    const before = config.inspect('autoApprovePermissions')?.globalValue;
    await config.update('autoApprovePermissions', 'allowAll', vscode.ConfigurationTarget.Global);
    try {
      const order: string[] = [];
      const handler = new PermissionHandler(async () => { order.push('prompt'); return 'no'; }, async () => { order.push('prepare'); });
      const res = await handler.requestPermission(request('s1', '/w/a.py'));
      assert.deepStrictEqual(res, { outcome: { outcome: 'selected', optionId: 'yes' } });
      assert.deepStrictEqual(order, ['prepare']);
    } finally {
      await config.update('autoApprovePermissions', before, vscode.ConfigurationTarget.Global);
    }
  });
});

suite('Files shown by an externalEdit go back to "modified"', () => {
  test('markEdited ends a text edit of each file (VS Code resets a kept file only for text edits)', () => {
    const calls: Array<[string, unknown]> = [];
    const stream = { textEdit: (uri: vscode.Uri, edits: unknown) => { calls.push([uri.fsPath, edits]); } } as unknown as vscode.ChatResponseStream;
    markEdited(stream, [vscode.Uri.file('/w/a.py'), vscode.Uri.file('/w/b.py')]);
    assert.deepStrictEqual(calls, [[vscode.Uri.file('/w/a.py').fsPath, true], [vscode.Uri.file('/w/b.py').fsPath, true]]);
  });

  test('without the proposed API it does nothing', () => {
    assert.doesNotThrow(() => markEdited({} as vscode.ChatResponseStream, [vscode.Uri.file('/w/a.py')]));
  });
});

suite('Read-only exit-plan requests', () => {
  const request = (toolCall: Record<string, unknown>) => ({
    sessionId: 's1', toolCall: { toolCallId: 't1', title: 'Approve Plan', status: 'pending', ...toolCall },
    options: [
      { optionId: 'auto', name: 'Yes, auto', kind: 'allow_always' },
      { optionId: 'yes', name: 'Yes', kind: 'allow_once' },
      { optionId: 'no', name: 'No', kind: 'reject_once' },
    ],
  }) as unknown as RequestPermissionRequest;

  test('the plan is kept, and the request is still refused (never an allow option)', async () => {
    const kept: string[] = [];
    let prompted = false;
    const handler = new PermissionHandler(async () => { prompted = true; return 'yes'; }, undefined, () => true, (_s, t) => kept.push(t));
    const res = await handler.requestPermission(request({ kind: 'switch_mode', _meta: { claudeCode: { toolName: 'ExitPlanMode' } }, rawInput: { plan: 'PLAN: x' } }));
    assert.deepStrictEqual(res, { outcome: { outcome: 'selected', optionId: 'no' } });
    assert.deepStrictEqual(kept, ['PLAN: x']);
    assert.strictEqual(prompted, false);
  });

  test('only the tool name with switch_mode counts (not the title); an empty plan is not kept', async () => {
    const kept: string[] = [];
    const handler = new PermissionHandler(undefined, undefined, () => true, (_s, t) => kept.push(t));
    await handler.requestPermission(request({ kind: 'edit', _meta: { claudeCode: { toolName: 'ExitPlanMode' } }, rawInput: { plan: 'a' } }));
    await handler.requestPermission(request({ kind: 'switch_mode', rawInput: { plan: 'b' } }));
    await handler.requestPermission(request({ kind: 'switch_mode', _meta: { claudeCode: { toolName: 'ExitPlanMode' } }, rawInput: { plan: '  ' } }));
    assert.deepStrictEqual(kept, []);
    assert.strictEqual(exitPlanText(request({ kind: 'switch_mode', _meta: { claudeCode: { toolName: 'ExitPlanMode' } }, rawInput: { plan: 'c' } })), 'c');
  });

  const EXIT = { kind: 'switch_mode', _meta: { claudeCode: { toolName: 'ExitPlanMode' } } };

  test('Claude Code 2.1+: an exit-plan request with rawInput {} is still known, refused and reported', async () => {
    const kept: string[] = [];
    const refused: string[] = [];
    const handler = new PermissionHandler(undefined, undefined, () => true, (_s, t) => kept.push(t), id => refused.push(id));
    const req = request({ ...EXIT, rawInput: {} });
    assert.strictEqual(isExitPlanRequest(req), true);
    assert.strictEqual(isExitPlanRequest(request({ kind: 'edit', rawInput: {} })), false);
    const res = await handler.requestPermission(req);
    assert.deepStrictEqual(res, { outcome: { outcome: 'selected', optionId: 'no' } });
    assert.deepStrictEqual(kept, []);
    assert.deepStrictEqual(refused, ['s1']);
    await handler.requestPermission(request({ kind: 'edit', rawInput: {} }));
    assert.deepStrictEqual(refused, ['s1'], 'only exit-plan requests are reported');
  });

  test('the plan is read from the request content when rawInput has no plan; a blank rawInput.plan is still none', () => {
    const content = [{ type: 'content', content: { type: 'text', text: '# Findings\n\nAll good.' } }];
    assert.strictEqual(exitPlanText(request({ ...EXIT, rawInput: {}, content })), '# Findings\n\nAll good.');
    assert.strictEqual(exitPlanText(request({ ...EXIT, rawInput: { plan: '  ' }, content })), undefined);
    assert.strictEqual(exitPlanText(request({ ...EXIT, rawInput: {}, content: [{ type: 'content', content: { type: 'text', text: ' ' } }] })), undefined);
  });

  test("a refused exit plan whose answer is in Claude Code's plan file becomes the turn's answer", async () => {
    const home = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'relay-plan-home-'));
    const planFile = nodePath.join(home, '.claude', 'plans', 'quiet-otter.md');
    nodeFs.mkdirSync(nodePath.dirname(planFile), { recursive: true });
    nodeFs.writeFileSync(planFile, '\n# Knowledge refresh\n\nEverything checked.\n');
    assert.strictEqual(isClaudePlanFile(planFile, home), true);
    assert.strictEqual(isClaudePlanFile(nodePath.join(home, '.claude', 'plans', 'x', 'y.md'), home), false);
    assert.strictEqual(isClaudePlanFile(nodePath.join(home, 'src', 'a.md'), home), false);
    const { tracker } = memoryTracker({});
    const router = new TurnRouter(tracker, new PermissionTool());
    const turn = router.begin('s1', {} as vscode.ChatResponseStream, new vscode.CancellationTokenSource().token);
    // the runner writes the plan file, then its empty exit-plan request is refused
    router.notePlanFile('s1', planFile);
    assert.strictEqual(await rescuedPlan(turn, ''), undefined, 'not before the exit plan was refused');
    const handler = new PermissionHandler(undefined, undefined, () => true, (id, t) => router.planResult(id, t), id => router.noteExitPlanRefused(id));
    await handler.requestPermission(request({ ...EXIT, rawInput: {} }));
    assert.strictEqual(await rescuedPlan(turn, ''), '# Knowledge refresh\n\nEverything checked.');
    assert.strictEqual(await rescuedPlan(turn, 'Done.\n\n# Knowledge refresh\n\nEverything checked.'), undefined, 'already shown');
    router.end('s1');
  });
});

suite('Workspace snapshots: commits and ignored files during a turn', function () {
  // (a real git repository per test: each git command is a process of its own, and a test runs
  // several plus the snapshot's own; Mocha's 2 s default is too tight on a loaded machine)
  this.timeout(20_000);
  let repo: string;
  let snapshots: WorkspaceSnapshots;
  const temps: string[] = [];
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Relay Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd: repo, stdio: 'pipe', env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined } });
  const write = (rel: string, text: string) => {
    nodeFs.mkdirSync(nodePath.dirname(nodePath.join(repo, rel)), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(repo, rel), text);
  };
  /** Changes as `rel: before -> after`, by path relative to the repository. */
  const changes = async (snap: Awaited<ReturnType<WorkspaceSnapshots['take']>>) => {
    assert.ok(snap, 'snapshot taken');
    return (await snap.changes()).map(c => `${nodePath.relative(repo, c.path).split(nodePath.sep).join('/')}: ${JSON.stringify(c.before)} -> ${JSON.stringify(c.after)}`);
  };

  setup(() => {
    // (real path: outside a repository the snapshot keeps the folder as given)
    repo = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'relay-snap-repo-')));
    const storage = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'relay-snap-store-'));
    temps.push(repo, storage);
    snapshots = new WorkspaceSnapshots(storage);
    git('init', '-q');
    write('a.txt', 'one\n');
    write('b.txt', 'keep\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
  });

  suiteTeardown(() => { for (const dir of temps) { nodeFs.rmSync(dir, { recursive: true, force: true }); } });

  test('a file edited and committed during the turn is not a pending change', async () => {
    const snap = await snapshots.take(repo);
    write('a.txt', 'two\n');
    git('commit', '-q', '-am', 'agent');
    assert.deepStrictEqual(await changes(snap), []);
  });

  test('a file edited, committed and edited again counts from the committed content', async () => {
    const snap = await snapshots.take(repo);
    write('a.txt', 'two\n');
    git('commit', '-q', '-am', 'agent');
    write('a.txt', 'three\n');
    assert.deepStrictEqual(await changes(snap), ['a.txt: "two\\n" -> "three\\n"']);
  });

  test('a file edited without a commit is reported from the pre-turn content', async () => {
    const snap = await snapshots.take(repo);
    write('a.txt', 'two\n');
    assert.deepStrictEqual(await changes(snap), ['a.txt: "one\\n" -> "two\\n"']);
  });

  test('a commit does not hide other files changed but not committed', async () => {
    const snap = await snapshots.take(repo);
    write('a.txt', 'two\n');
    git('commit', '-q', '-am', 'agent');
    write('b.txt', 'changed\n');
    write('new.txt', 'fresh\n');
    assert.deepStrictEqual(await changes(snap), ['b.txt: "keep\\n" -> "changed\\n"', 'new.txt: null -> "fresh\\n"']);
  });

  test('a file deleted and committed during the turn is not a pending deletion', async () => {
    const snap = await snapshots.take(repo);
    git('rm', '-q', 'b.txt');
    git('commit', '-q', '-m', 'agent');
    assert.deepStrictEqual(await changes(snap), []);
  });

  test('a file deleted without a commit is a pending deletion', async () => {
    const snap = await snapshots.take(repo);
    nodeFs.rmSync(nodePath.join(repo, 'b.txt'));
    assert.deepStrictEqual(await changes(snap), ['b.txt: "keep\\n" -> null']);
  });

  test('outside a git repository, snapshots work as before', async () => {
    nodeFs.rmSync(nodePath.join(repo, '.git'), { recursive: true, force: true });
    const snap = await snapshots.take(repo);
    write('a.txt', 'two\n');
    assert.deepStrictEqual(await changes(snap), ['a.txt: "one\\n" -> "two\\n"']);
  });

  test('a file snapshotted before .gitignore covered it is not reported when deleted later', async () => {
    write('scratch/agents/x.json', '{}\n');
    // An earlier turn snapshots it (not ignored yet)
    assert.deepStrictEqual(await changes(await snapshots.take(repo)), []);
    write('.gitignore', 'scratch/agents/\n');
    git('add', '.gitignore');
    git('commit', '-q', '-m', 'ignore scratch');
    // Next turn: deleted (a test run cleaning up its fixtures)
    const snap = await snapshots.take(repo);
    nodeFs.rmSync(nodePath.join(repo, 'scratch'), { recursive: true });
    assert.deepStrictEqual(await changes(snap), []);
  });

  test('a file that becomes ignored and is deleted during the same turn is not reported', async () => {
    write('scratch/y.txt', 'tmp\n');
    const snap = await snapshots.take(repo);
    write('.gitignore', 'scratch/\n');
    nodeFs.rmSync(nodePath.join(repo, 'scratch'), { recursive: true });
    assert.deepStrictEqual(await changes(snap), ['.gitignore: null -> "scratch/\\n"']);
  });

  test('a file that becomes ignored and is modified during the same turn is not reported', async () => {
    write('logs/run.log', 'start\n');
    const snap = await snapshots.take(repo);
    write('.gitignore', 'logs/\n');
    write('logs/run.log', 'start\nmore\n');
    assert.deepStrictEqual(await changes(snap), ['.gitignore: null -> "logs/\\n"']);
  });

  test('a file snapshotted before .gitignore covered it is not reported when modified later', async () => {
    write('scratch/agents/x.json', '{}\n');
    // An earlier turn snapshots it (not ignored yet)
    assert.deepStrictEqual(await changes(await snapshots.take(repo)), []);
    write('.gitignore', 'scratch/agents/\n');
    git('add', '.gitignore');
    git('commit', '-q', '-m', 'ignore scratch');
    const snap = await snapshots.take(repo);
    write('scratch/agents/x.json', '{"n":1}\n');
    assert.deepStrictEqual(await changes(snap), []);
  });

  test('an ignored file the repository itself tracks stays snapshotted', async () => {
    write('forced/kept.txt', 'v1\n');
    // (snapshotted while not ignored yet)
    assert.deepStrictEqual(await changes(await snapshots.take(repo)), []);
    write('.gitignore', 'forced/\n');
    git('add', '.gitignore');
    git('add', '-f', 'forced/kept.txt');
    git('commit', '-q', '-m', 'forced');
    const snap = await snapshots.take(repo);
    write('forced/kept.txt', 'v2\n');
    assert.deepStrictEqual(await changes(snap), ['forced/kept.txt: "v1\\n" -> "v2\\n"']);
  });
});

suite('Model routes across runners (runOnRoutes)', () => {
  /** A session on a runner that offers `models` (config option), recording setModel calls. */
  const fakeSessions = (models: string[], current: string) => {
    const set: string[] = [];
    const session = { configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: current, options: models.map(value => ({ value, name: value })) }] };
    const sm = { getSession: () => session, setModel: async (_id: string, m: string) => { set.push(m); } } as unknown as SessionManager;
    return { sm, set };
  };
  const run = (sm: SessionManager, model: string, runner: string) => runOnRoutes({
    agentName: 'Lead', ownRunner: 'Claude Code', routes: [{ runner, model }], choice: undefined, sessionManager: sm,
    stream: recordingStreamStub(), token: new vscode.CancellationTokenSource().token,
    sessionOn: async () => ({ sessionId: 's1', fresh: false }),
    run: async () => ({}),
    current: { sessionId: 's1', fresh: false },
  });

  test("another runner's model is never set on this session", async () => {
    const { sm, set } = fakeSessions(['opus', 'sonnet'], 'opus');
    await run(sm, 'gemini-4-carbon', 'Antigravity');
    assert.deepStrictEqual(set, []);
    assert.strictEqual(offersModel(sm, 's1', 'gemini-4-carbon'), false);
  });

  test("the session's own runner's model is set", async () => {
    const { sm, set } = fakeSessions(['opus', 'sonnet'], 'opus');
    await run(sm, 'Sonnet', 'Claude Code');
    assert.deepStrictEqual(set, ['Sonnet']);
  });

  /** A session offering `efforts` (thought_level), recording the efforts set on it. */
  const effortSessions = (efforts: string[] | undefined, current: string) => {
    const set: string[] = [];
    const session = { configOptions: efforts ? [{ id: 'effort', category: 'thought_level', type: 'select', currentValue: current, options: efforts.map(value => ({ value, name: value })) }] : [] };
    const sm = {
      getSession: () => session,
      setModel: async () => undefined,
      setOptionByCategory: async (_id: string, _c: string, v: string) => { set.push(v); session.configOptions[0]!.currentValue = v; return true; },
    } as unknown as SessionManager;
    return { sm, set };
  };
  const runWithEffort = (sm: SessionManager, effort: string | undefined, routes: Array<{ runner: string; model?: string }> = []) => runOnRoutes({
    agentName: 'Lead', ownRunner: 'Claude Code', routes, choice: undefined, sessionManager: sm, effort,
    stream: recordingStreamStub(), token: new vscode.CancellationTokenSource().token,
    sessionOn: async () => ({ sessionId: 's1', fresh: false }),
    run: async () => ({}),
    current: { sessionId: 's1', fresh: false },
  });

  test("a pack's effort floor raises the session's effort, snapped to one its runner offers", async () => {
    const { sm, set } = effortSessions(['low', 'medium', 'xhigh'], 'low');
    await runWithEffort(sm, 'high', [{ runner: 'Claude Code' }]);
    assert.deepStrictEqual(set, ['xhigh']);
  });

  test('an effort floor never lowers the effort, and applies without routes too', async () => {
    const high = effortSessions(['low', 'medium', 'high'], 'high');
    await runWithEffort(high.sm, 'medium');
    assert.deepStrictEqual(high.set, []);
    const low = effortSessions(['low', 'medium', 'high'], 'low');
    await runWithEffort(low.sm, 'medium');
    assert.deepStrictEqual(low.set, ['medium']);
  });

  test('no effort floor, or a runner without an effort option: the session is left alone', async () => {
    const none = effortSessions(['low', 'high'], 'low');
    await runWithEffort(none.sm, undefined);
    assert.deepStrictEqual(none.set, []);
    const noOption = effortSessions(undefined, 'low');
    await runWithEffort(noOption.sm, 'high');
    assert.deepStrictEqual(noOption.set, []);
  });
});

suite('Retry order on a usage limit (runOnRoutes)', () => {
  const opus = { runner: 'Claude Code', model: 'opus' };
  const sonnet = { runner: 'Claude Code', model: 'sonnet' };
  const gemini = { runner: 'Antigravity', model: 'gemini-4-carbon' };
  const limited = { text: '', changedFiles: [], error: '429 Too Many Requests: rate limit reached' };

  /** Runs a turn planned on gemini (index 2, picked on purpose); `fails`: the models that hit a limit. */
  const runPlanned = async (fails: string[]) => {
    const notes: string[] = [];
    const stream = { markdown: (t: string) => { notes.push(t); } } as unknown as vscode.ChatResponseStream;
    const sm = { getSession: () => undefined, setModel: async () => undefined } as unknown as SessionManager;
    const ran: string[] = [];
    const reached: number[] = [];
    await runOnRoutes({
      agentName: 'Reviewer', ownRunner: 'Claude Code', routes: [opus, sonnet, gemini],
      choice: { index: 2, route: gemini, skipped: [], reason: 'cross-checking gpt-6 (OpenAI)' } as never,
      sessionManager: sm, stream, token: new vscode.CancellationTokenSource().token,
      sessionOn: async (_route, i) => { reached.push(i); return { sessionId: `s${i}`, fresh: true }; },
      run: async (_s, route) => {
        ran.push(route!.model!);
        return { metadata: { outcome: fails.includes(route!.model!) ? limited : { text: 'ok', changedFiles: [] } } };
      },
      current: { sessionId: 's0', fresh: false },
    });
    return { notes: notes.join(''), ran, reached };
  };

  test('a route picked at index 2 falls back to the earlier routes on a live rate limit, with no "used up" banner first', async () => {
    const one = await runPlanned(['gemini-4-carbon']);
    assert.deepStrictEqual(one.ran, ['gemini-4-carbon', 'opus']);
    assert.deepStrictEqual(one.reached, [1]);
    assert.doesNotMatch(one.notes, /used up/);
    assert.match(one.notes, /Reviewer: running on \*\*gemini-4-carbon on Antigravity\*\* \(cross-checking gpt-6 \(OpenAI\)\)/);
    assert.match(one.notes, /Reviewer hit a usage limit; retrying on \*\*opus\*\*/);
    const two = await runPlanned(['gemini-4-carbon', 'opus']);
    assert.deepStrictEqual(two.ran, ['gemini-4-carbon', 'opus', 'sonnet']);
    assert.match(two.notes, /retrying on \*\*sonnet\*\*/);
  });

  test('inside a subagent block a pure re-ordering says nothing', async () => {
    const notes: string[] = [];
    await runOnRoutes({
      agentName: 'Reviewer', ownRunner: 'Claude Code', routes: [opus, gemini], suppressReorderNotice: true,
      choice: { index: 1, route: gemini, skipped: [], reason: 'cross-checking opus (Anthropic)' } as never,
      sessionManager: { getSession: () => undefined, setModel: async () => undefined } as unknown as SessionManager,
      stream: { markdown: (t: string) => { notes.push(t); } } as unknown as vscode.ChatResponseStream,
      token: new vscode.CancellationTokenSource().token,
      sessionOn: async () => ({ sessionId: 's1', fresh: true }),
      run: async () => ({}),
      current: { sessionId: 's0', fresh: false },
    });
    assert.deepStrictEqual(notes, []);
  });
});

function recordingStreamStub(): vscode.ChatResponseStream {
  return { markdown: () => undefined } as unknown as vscode.ChatResponseStream;
}

suite('Pending changes stay in sync: Changes tab, Dashboard, badge', () => {
  const temps: string[] = [];
  suiteTeardown(() => { for (const dir of temps) { nodeFs.rmSync(dir, { recursive: true, force: true }); } });
  /** Absolute paths outside any repository (the panel's startup check finds none). */
  const dir = () => { const d = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'relay-groups-'))); temps.push(d); return d; };
  const rows = (groups: ChangeGroup[]) => Object.fromEntries(groups.flatMap(g => g.files).map(f => [nodePath.basename(f.path), `${f.isNew ? 'new ' : ''}${f.isDeleted ? 'deleted ' : ''}+${f.added} -${f.removed}`]));

  test('an empty new file is listed; a deleted new file and a reverted file leave the tracker at once', async () => {
    const d = dir();
    const p = (n: string) => nodePath.join(d, n);
    const { files, tracker } = memoryTracker({ [p('reverted')]: 'v1', [p('gone')]: 'old\n' });
    await tracker.beforeAgentWrite(p('empty'), ''); files.set(p('empty'), '');
    await tracker.beforeAgentWrite(p('created-then-deleted'), 'x'); // never on disk
    await tracker.beforeAgentWrite(p('reverted'), 'v2'); // back to v1 on disk
    await tracker.beforeAgentWrite(p('gone'), ''); files.delete(p('gone'));
    const io = { read: async (f: string) => files.get(f) ?? null, readDisk: async (f: string) => files.get(f) ?? null };
    const panel = new ChangesPanel(vscode.Uri.file(d), tracker, io);
    try {
      assert.deepStrictEqual(rows(await panel.buildGroups()), { empty: 'new +0 -0', gone: 'deleted +0 -1' });
      assert.deepStrictEqual(tracker.list().map(([f]) => nodePath.basename(f)), ['empty', 'gone'], 'what the Dashboard counts is what the tab lists');
      assert.strictEqual(tracker.pending().length, 2);
    } finally { panel.dispose(); }
  });

  test('counts come from the disk, as ChangeTracker reads it, not from an editor buffer', async () => {
    const d = dir();
    const f = nodePath.join(d, 'a.txt');
    const { files, tracker } = memoryTracker({ [f]: 'v1' });
    await tracker.beforeAgentWrite(f, 'v2'); files.set(f, 'v2');
    const panel = new ChangesPanel(vscode.Uri.file(d), tracker, { read: async () => 'v1', readDisk: async p => files.get(p) ?? null });
    try {
      assert.deepStrictEqual(rows(await panel.buildGroups()), { 'a.txt': '+1 -1' }, 'a stale buffer showing the baseline does not hide it');
      assert.strictEqual(tracker.size, 1);
    } finally { panel.dispose(); }
  });

  test('a provisional entry (a turn still deciding how to show the edit) is counted nowhere; a confirmed one everywhere', async () => {
    const d = dir();
    const f = nodePath.join(d, 'a.txt');
    const { files, tracker } = memoryTracker({ [f]: 'v1' });
    assert.ok(await tracker.captureBaseline(f));
    assert.strictEqual(tracker.get(f)?.provisional, true);
    files.set(f, 'v2');
    const panel = new ChangesPanel(vscode.Uri.file(d), tracker, { read: async p => files.get(p) ?? null }, () => true);
    try {
      assert.deepStrictEqual(rows(await panel.buildGroups()), {});
      assert.strictEqual(tracker.pending().length, 0);
      assert.ok(await tracker.noteAgentResult(f), 'shown on a card');
      assert.strictEqual(tracker.get(f)?.provisional, undefined);
      assert.deepStrictEqual(rows(await panel.buildGroups()), { 'a.txt': '+1 -1' });
      assert.strictEqual(tracker.pending().length, 1);
    } finally { panel.dispose(); }
  });

  test('while a turn runs, an entry equal to its baseline is not dropped (the agent may be about to write)', async () => {
    const d = dir();
    const f = nodePath.join(d, 'a.txt');
    const { tracker } = memoryTracker({ [f]: 'v1' });
    await tracker.beforeAgentWrite(f, 'v2'); // not written yet
    const panel = new ChangesPanel(vscode.Uri.file(d), tracker, { read: async () => 'v1' }, () => true);
    try {
      await panel.buildGroups();
      assert.strictEqual(tracker.size, 1);
      assert.deepStrictEqual(await panel.reconcile(), []);
      assert.strictEqual(tracker.size, 1);
    } finally { panel.dispose(); }
  });

  test('Keep all and Undo all through the listed files leave a running turn\'s provisional entry alone', async () => {
    const { files, tracker } = memoryTracker({ shown: 'v1', running: 'r1' });
    await tracker.beforeAgentWrite('shown', 'v2'); files.set('shown', 'v2');
    await tracker.captureBaseline('running');
    files.set('running', 'r2'); // being written by a turn that has not decided how to show it
    const listed = () => { const paths = new Set(tracker.pending().map(([p]) => p)); return (p: string) => paths.has(p); };
    assert.deepStrictEqual(await tracker.undoAll(false, listed()), []);
    assert.strictEqual(files.get('shown'), 'v1', 'undone');
    assert.strictEqual(files.get('running'), 'r2', 'the running turn\'s write is untouched');
    assert.strictEqual(tracker.get('running')?.provisional, true);
    await tracker.beforeAgentWrite('shown', 'v3'); files.set('shown', 'v3');
    await tracker.keepAll(listed());
    assert.deepStrictEqual(tracker.list().map(([p]) => p), ['running']);
  });

  test('noteTurnChange and noteExternalDiff confirm a provisional entry', async () => {
    const { files, tracker } = memoryTracker({ a: 'v1', b: 'v1' });
    await tracker.captureBaseline('a');
    await tracker.captureBaseline('b');
    files.set('a', 'v2'); files.set('b', 'v3');
    await tracker.noteTurnChange('a', 'v1');
    await tracker.noteExternalDiff('b', 'v1', 'v3');
    assert.deepStrictEqual(tracker.pending().map(([p, e]) => [p, e.baseline]), [['a', 'v1'], ['b', 'v1']]);
  });
});

suite('Pending changes after commits and reverts (reconcilePendingChanges)', function () {
  // (a real git repository per test: each git command is a process of its own, and a test runs
  // several plus the snapshot's own; Mocha's 2 s default is too tight on a loaded machine)
  this.timeout(20_000);
  let repo: string;
  const temps: string[] = [];
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Relay Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd: repo, stdio: 'pipe', env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined } });
  const p = (rel: string) => nodePath.join(repo, rel);
  const write = (rel: string, text: string) => nodeFs.writeFileSync(p(rel), text);
  const read = async (f: string) => { try { return nodeFs.readFileSync(f, 'utf8'); } catch { return null; } };
  const io = { read, readDisk: read };
  const diskTracker = () => {
    const values = new Map<string, unknown>();
    const store = { get: <T>(key: string) => values.get(key) as T | undefined, update: async (key: string, value: unknown) => { values.set(key, value); } };
    const fileIO = { ...io, write: async (f: string, c: string) => write(nodePath.relative(repo, f), c), remove: async (f: string) => nodeFs.rmSync(f, { force: true }) };
    return { tracker: new ChangeTracker(fileIO, store), reopen: () => new ChangeTracker(fileIO, store) };
  };
  /** An agent's change, shown on a card (as reportEdits leaves it). */
  const agentWrites = async (tracker: ChangeTracker, rel: string, text: string | null) => {
    await tracker.captureBaseline(p(rel));
    if (text === null) { nodeFs.rmSync(p(rel)); } else { write(rel, text); }
    assert.ok(await tracker.noteAgentResult(p(rel)));
  };
  const names = (tracker: ChangeTracker) => tracker.list().map(([f]) => nodePath.basename(f));

  setup(() => {
    repo = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'relay-reconcile-')));
    temps.push(repo);
    git('init', '-q');
    write('mod.txt', 'one\n');
    write('del.txt', 'bye\n');
    write('other.txt', 'x\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
  });
  suiteTeardown(() => { for (const dir of temps) { nodeFs.rmSync(dir, { recursive: true, force: true }); } });

  test('uncommitted changes stay (and remember HEAD); once committed they go, an uncommitted one stays', async () => {
    const { tracker } = diskTracker();
    await agentWrites(tracker, 'mod.txt', 'two\n');
    await agentWrites(tracker, 'new.txt', 'fresh\n');
    await agentWrites(tracker, 'del.txt', null);
    assert.deepStrictEqual(await reconcilePendingChanges(tracker, io), []);
    const head = git('rev-parse', 'HEAD').toString().trim();
    assert.deepStrictEqual(tracker.list().map(([, e]) => e.headAtCapture), [head, head, head]);

    git('add', '-A');
    git('commit', '-q', '-m', 'agent work');
    await agentWrites(tracker, 'other.txt', 'y\n'); // after the commit: still pending
    assert.deepStrictEqual((await reconcilePendingChanges(tracker, io)).map(f => nodePath.basename(f)).sort(), ['del.txt', 'mod.txt', 'new.txt']);
    assert.deepStrictEqual(names(tracker), ['other.txt']);
  });

  test('a file put back by hand, and a new file deleted again, leave without a commit', async () => {
    const { tracker } = diskTracker();
    await agentWrites(tracker, 'mod.txt', 'two\n');
    await agentWrites(tracker, 'new.txt', 'fresh\n');
    write('mod.txt', 'one\n');
    nodeFs.rmSync(p('new.txt'));
    assert.strictEqual((await reconcilePendingChanges(tracker, io)).length, 2);
    assert.strictEqual(tracker.size, 0);
  });

  test('startup: entries saved without a remembered commit whose file matches HEAD were committed; provisional leftovers go', async () => {
    const { tracker, reopen } = diskTracker();
    await agentWrites(tracker, 'mod.txt', 'two\n');
    await agentWrites(tracker, 'new.txt', 'fresh\n');
    await tracker.captureBaseline(p('other.txt')); // a turn cut off before it decided
    write('other.txt', 'y\n');
    git('add', 'mod.txt');
    git('commit', '-q', '-m', 'only mod');
    const legacy = reopen(); // (as saved by a window before commits were remembered)
    assert.ok(legacy.list().every(([, e]) => e.headAtCapture === undefined));
    assert.deepStrictEqual((await reconcilePendingChanges(legacy, io, { startup: true })).map(f => nodePath.basename(f)).sort(), ['mod.txt', 'other.txt']);
    assert.deepStrictEqual(names(legacy), ['new.txt'], 'uncommitted: still pending');
  });

  test('a change made and committed in the same turn goes at the turn end (the commit the turn started on)', async () => {
    const { tracker } = diskTracker();
    const start = { root: repo, head: git('rev-parse', 'HEAD').toString().trim() };
    await agentWrites(tracker, 'mod.txt', 'two\n');
    git('commit', '-q', '-am', 'agent');
    assert.deepStrictEqual((await reconcilePendingChanges(tracker, io, { turnStart: start })).map(f => nodePath.basename(f)), ['mod.txt']);
  });

  test('a deleted untracked or ignored file stays pending across an unrelated commit; a committed deletion goes', async () => {
    write('.gitignore', 'secret.env\n');
    write('scratch.txt', 'mine\n'); // untracked
    write('secret.env', 'KEY=1\n'); // ignored
    git('add', '.gitignore');
    git('commit', '-q', '-m', 'ignore');
    const { tracker } = diskTracker();
    await agentWrites(tracker, 'scratch.txt', null);
    await agentWrites(tracker, 'secret.env', null);
    await agentWrites(tracker, 'del.txt', null);
    assert.deepStrictEqual(await reconcilePendingChanges(tracker, io), [], 'uncommitted: all pending');
    git('rm', '-q', 'del.txt');
    write('other.txt', 'unrelated\n');
    git('commit', '-q', '-am', 'unrelated, plus the deletion of del.txt');
    assert.deepStrictEqual((await reconcilePendingChanges(tracker, io)).map(f => nodePath.basename(f)), ['del.txt']);
    assert.deepStrictEqual(names(tracker), ['scratch.txt', 'secret.env'], 'still undoable');
    assert.ok(await tracker.undo(p('scratch.txt')).then(r => r.undone));
    assert.strictEqual(nodeFs.readFileSync(p('scratch.txt'), 'utf8'), 'mine\n');
  });

  test('HEAD "v1", a dirty baseline, the agent writes "v1" back without a commit: kept until a commit moves HEAD', async () => {
    write('mod.txt', 'one dirty\n');
    const { tracker } = diskTracker();
    await agentWrites(tracker, 'mod.txt', 'one\n');
    assert.deepStrictEqual(await reconcilePendingChanges(tracker, io), [], 'HEAD has not moved: still pending');
    assert.deepStrictEqual(await reconcilePendingChanges(tracker, io, { startup: true }), [], 'a remembered commit is not a legacy entry');
    assert.deepStrictEqual(names(tracker), ['mod.txt']);
    write('other.txt', 'z\n');
    git('commit', '-q', '-am', 'other');
    assert.deepStrictEqual((await reconcilePendingChanges(tracker, io)).map(f => nodePath.basename(f)), ['mod.txt'], 'the file is as committed now');
  });
});
