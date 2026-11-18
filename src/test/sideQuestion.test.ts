import * as assert from 'assert';
import * as vscode from 'vscode';

import { SideQuestions, latestActiveChat, type SideQuestionDeps } from '../chat/SideQuestion';
import type { StoredChat } from '../chat/RelayChatStore';

const chat = (id: string, extra: Partial<StoredChat> = {}): StoredChat =>
  ({ id, label: id, turns: [], createdAt: 0, updatedAt: 0, ...extra } as unknown as StoredChat);

/** A SideQuestions on fake deps, recording which chat each open resolved to. */
function harness(chats: StoredChat[]) {
  const asked: string[] = [];
  const deps = {
    sessionManager: {} as SideQuestionDeps['sessionManager'],
    updates: { addListener: () => undefined, removeListener: () => undefined } as unknown as SideQuestionDeps['updates'],
    chat: (id: string) => { asked.push(id); return chats.find(c => c.id === id); },
    latestChat: () => latestActiveChat(chats),
    lanes: () => [],
    scheme: 'relay',
  } satisfies SideQuestionDeps;
  const side = new SideQuestions(vscode.Uri.file(__dirname), deps);
  const picked = () => (side as unknown as { chatId?: string }).chatId;
  return { side, asked, picked };
}

suite('Side questions', () => {
  teardown(() => vscode.commands.executeCommand('workbench.action.closeAllEditors'));

  test('latestActiveChat counts a chat in its first turn (pendingPrompt, no turns yet)', () => {
    const first = chat('first', { pendingPrompt: 'build it', updatedAt: 5 });
    const old = chat('old', { turns: [{ prompt: 'p', response: 'r' }] as StoredChat['turns'], updatedAt: 1 });
    const empty = chat('empty', { updatedAt: 9 });
    const archived = chat('archived', { pendingPrompt: 'x', archived: true, updatedAt: 10 } as Partial<StoredChat>);
    assert.strictEqual(latestActiveChat([old, first, empty, archived])?.id, 'first');
    assert.strictEqual(latestActiveChat([empty]), undefined);
  });

  test('open accepts a relay: Uri, { sessionResource }, a chat id, and nothing', async () => {
    const a = chat('a', { turns: [{ prompt: 'p', response: 'r' }] as StoredChat['turns'], updatedAt: 1 });
    const running = chat('running', { pendingPrompt: 'first turn', agentSessionId: 's1', updatedAt: 2 });
    const { side, asked, picked } = harness([a, running]);
    try {
      await side.open(vscode.Uri.from({ scheme: 'relay', path: '/a' }));
      assert.strictEqual(picked(), 'a');
      await side.open('running');
      assert.strictEqual(picked(), 'running');
      await side.open({ sessionResource: vscode.Uri.from({ scheme: 'relay', path: '/a' }) });
      assert.strictEqual(picked(), 'a');
      // An untitled chat (not stored yet) and no argument both fall back to the latest chat, mid first turn
      await side.open(vscode.Uri.from({ scheme: 'relay', path: '/untitled-1' }));
      assert.strictEqual(picked(), 'running');
      await side.open(undefined);
      assert.strictEqual(picked(), 'running');
      assert.ok(asked.includes('untitled-1'), 'an untitled chat id is looked up before falling back');
    } finally { side.dispose(); }
  });

  test('a side question without a fork carries the running request and the no-plan-mode line', () => {
    const running = chat('running', { pendingPrompt: 'refactor the parser', turns: [{ prompt: 'earlier', response: 'done' }] as StoredChat['turns'] });
    const { side } = harness([running]);
    try {
      const prompt = (side as unknown as { prompt(q: string, c: StoredChat, t: boolean, e: unknown[]): string }).prompt('where are you?', running, true, []);
      assert.match(prompt, /call ExitPlanMode: answer directly in plain text/);
      assert.match(prompt, /User: earlier/);
      assert.match(prompt, /current in-progress request:\nUser: refactor the parser/);
      const forked = (side as unknown as { prompt(q: string, c: StoredChat, t: boolean, e: unknown[]): string }).prompt('where are you?', running, false, []);
      assert.doesNotMatch(forked, /in-progress request/);
    } finally { side.dispose(); }
  });
});
