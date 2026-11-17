import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import * as vscode from 'vscode';

import type { RelayExtensionApi } from '../extension';
import { FakeEditSession, Part, assertAgentResultKept, assertEditsShown, permissionChoices, readOrNull, recordingStream, resultFile } from './editSession';
import { connectFakeAgent, fixtureTarget, waitFor } from './helpers';

interface Edit { file: string; kind: string }
interface Call { edits: Array<string | Edit>; approval?: string; shell?: boolean }
interface Scenario { calls: Call[]; outside?: boolean }

const fixtures: { base: Record<string, string>; edits: Record<string, Edit>; scenarios: Record<string, Scenario> } = JSON.parse(
  fs.readFileSync(nodePath.resolve(__dirname, '..', '..', 'test-fixtures', 'codex-scenarios.json'), 'utf8'),
);

/**
 * Edit turns in codex-acp's message shapes and timing (test-fixtures/fake-codex.mjs),
 * each run with native edits (VS Code's "files changed") and with diff cards, and
 * with and without the workspace snapshot (unavailable for gitignored files and
 * very large workspaces). Every file the turn changed must be shown, with a diff
 * from its pre-turn content.
 */
suite('Codex edits (replayed codex-acp turns)', function () {
  this.timeout(60_000);

  let api: RelayExtensionApi;

  suiteSetup(async () => {
    api = await connectFakeAgent({ autoApprovePermissions: 'ask' }, 'Fake Codex', 'fake-codex.mjs');
  });

  setup(() => api.changeTracker.keepAll());

  const modes = [
    { native: true, snapshot: true }, { native: false, snapshot: true },
    { native: true, snapshot: false }, { native: false, snapshot: false },
  ];
  for (const [name, scenario] of Object.entries(fixtures.scenarios)) {
    for (const { native, snapshot } of modes) {
      // Shell edits carry no diffs: only the workspace snapshot can find them
      if (!snapshot && (scenario.outside || scenario.calls.some(c => c.shell))) { continue; }
      test(`${name} (${native ? 'native edits' : 'diff cards'}${snapshot ? '' : ', no workspace snapshot'})`, () =>
        runScenario(api, name, scenario, native ? new FakeEditSession() : undefined, snapshot));
    }
  }

  test('a deletion VS Code does not apply: deleted anyway, with a diff card from its pre-turn content', async () => {
    // (as when the chat refuses the workspace edit: the file is put back, then never deleted by VS Code)
    const session = new FakeEditSession();
    const refusing: FakeEditSession = Object.assign(Object.create(session) as FakeEditSession, {
      stream: (parts: Part[]) => Object.assign(session.stream(parts), { workspaceEdit: () => undefined }),
    });
    await runScenario(api, 'add, delete and rewrite', fixtures.scenarios['add, delete and rewrite'], refusing, true, (dir, parts) => {
      const gone = vscode.Uri.file(nodePath.join(dir, 'gone.py')).fsPath;
      assert.ok(!session.files.has(gone), 'not in the native session');
      assert.strictEqual(api.changeTracker.get(gone)?.baseline, fixtures.base['gone.py'], 'diff card from the pre-turn content');
      assert.ok(parts.length, 'parts recorded');
    });
  });

  test('a native deletion: tracked by the chat, not in the Changes tab', async () => {
    const session = new FakeEditSession();
    await runScenario(api, 'add, delete and rewrite', fixtures.scenarios['add, delete and rewrite'], session, true, dir => {
      const gone = vscode.Uri.file(nodePath.join(dir, 'gone.py')).fsPath;
      assert.deepStrictEqual(session.files.get(gone), { original: fixtures.base['gone.py'], modified: null }, 'a native deletion from the pre-turn content');
      assert.strictEqual(api.changeTracker.size, 0, 'nothing in the Changes tab');
    });
  });
});

/**
 * Run one scenario turn and check every changed file is shown from its pre-turn content.
 * `session`: native edits through this fake chat editing session (else diff cards).
 */
async function runScenario(
  api: RelayExtensionApi, name: string, scenario: Scenario, session: FakeEditSession | undefined, snapshot: boolean,
  more?: (dir: string, parts: Part[]) => void,
): Promise<void> {
  const dir = scenario.outside
    ? fs.mkdtempSync(nodePath.join(fs.realpathSync(os.tmpdir()), 'relay-codex-'))
    : nodePath.join(nodePath.dirname(fixtureTarget()), 'codex-scenario');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  try {
    for (const [file, text] of Object.entries(fixtures.base)) { fs.writeFileSync(nodePath.join(dir, file), text); }
    if (!snapshot) { fs.writeFileSync(nodePath.join(dir, '.gitignore'), '*\n'); }
    const files = scenario.calls.flatMap(c => c.edits.map(e => typeof e === 'string' ? fixtures.edits[e].file : e.file));
    const before = new Map(files.map(f => {
      const p = vscode.Uri.file(nodePath.join(dir, f)).fsPath;
      return [p, readOrNull(p)] as const;
    }));

    const parts: Part[] = [];
    const turn = Promise.resolve(api.chatHandler(
      { prompt: `codex-scenario ${name} ${dir} ${resultFile()}` } as unknown as vscode.ChatRequest,
      { history: [] } as unknown as vscode.ChatContext,
      session ? session.stream(parts) : recordingStream(parts),
      new vscode.CancellationTokenSource().token,
    ));
    await answerPermissions(parts, scenario.calls.flatMap(c => c.approval ? [c.approval] : []));
    await turn;

    assertAgentResultKept(resultFile());
    assertEditsShown(before, api, parts, session);
    more?.(dir, parts);
  } finally {
    await api.changeTracker.keepAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Click the permission buttons for `optionIds`, in order, as the prompts come in. */
async function answerPermissions(parts: Part[], optionIds: string[]): Promise<void> {
  const answered = new Set<unknown>();
  for (const optionId of optionIds) {
    const choice = await waitFor(() => permissionChoices(parts).find(a => a[1] === optionId && !answered.has(a[0])),
      20_000, `permission prompt (${optionId})`);
    answered.add(choice[0]);
    await vscode.commands.executeCommand('relay.permission.answer', ...choice);
  }
}
