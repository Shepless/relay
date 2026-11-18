import * as assert from 'assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import type { AgentForm } from '../team/AgentEditor';
import * as vscode from 'vscode';

import type { RelayExtensionApi } from '../extension';
import { commandLinks, Part, permissionChoices, recordingStream } from './editSession';
import { ORIGINAL, addFakeAgent, connectFakeAgent, fixtureTarget, resetFixture, waitFor } from './helpers';

/** Send a prompt in an agent protocol chat session with the given agent picked (auto-approve). */
function askChat(api: RelayExtensionApi, chat: string, prompt: string, agent: string, command?: string) {
  return api.relaySessionHandler(
    { prompt, command } as unknown as vscode.ChatRequest,
    {
      history: [],
      chatSessionContext: {
        chatSessionItem: { resource: vscode.Uri.parse(`relay:/${chat}`), label: chat },
        inputState: { groups: [{ id: 'agent', name: 'Agent', items: [], selected: { id: agent, name: agent } },
          // (an agent with modes of its own, as the fake agent has, takes its approval policy from its mode)
          { id: 'mode', name: 'Mode', items: [], selected: { id: 'auto', name: 'Auto' } }] },
      },
    } as unknown as vscode.ChatContext,
    recordingStream([]), new vscode.CancellationTokenSource().token,
  );
}

/** Run one @relay turn against the fake agent, answering its permission prompt with `optionId`. */
async function runTurn(api: RelayExtensionApi, target: string, optionId: string): Promise<Part[]> {
  const parts: Part[] = [];
  const stream = recordingStream(parts);

  const cts = new vscode.CancellationTokenSource();
  const turn = Promise.resolve(api.chatHandler(
    { prompt: `edit ${target}` } as unknown as vscode.ChatRequest,
    { history: [] } as unknown as vscode.ChatContext,
    stream, cts.token,
  ));

  const choice = await waitFor(() => permissionChoices(parts).find(a => a[1] === optionId), 30_000, 'permission choices');
  await vscode.commands.executeCommand('relay.permission.answer', ...choice);
  await turn;
  console.log(`[e2e] ${optionId}:`, parts.map(p => p.kind + (p.kind === 'button' ? `(${p.value.title})` : '')).join(' | '));
  return parts;
}

suite('Chat participant e2e (fake agent)', function () {
  this.timeout(120_000);

  let api: RelayExtensionApi;
  let target: string;

  suiteSetup(async () => {
    target = fixtureTarget();
    api = await connectFakeAgent({ autoApprovePermissions: 'none' });
  });

  setup(async () => {
    await api.changeTracker.keepAll();
    resetFixture();
    // Keep the file open so its buffer can lag behind the agent's disk write
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(target));
  });

  suiteTeardown(() => {
    resetFixture();
    // (a backstop for the Knowledge Pack test: its own finally removes it)
    fs.rmSync(nodePath.join(nodePath.dirname(target), '.relay', 'knowledge'), { recursive: true, force: true });
  });

  test('approved agent-side edit: diff card, Keep/Undo, undo restores', async () => {
    const parts = await runTurn(api, target, 'allow-once');
    assert.ok(fs.readFileSync(target, 'utf8').includes('sleep(10)'), 'agent wrote the file');

    assert.ok(parts.some(p => p.kind === 'multiDiff'), 'diff card pushed');
    assert.ok(commandLinks(parts, 'relay.changes.keep').length, 'Keep offered');
    assert.ok(commandLinks(parts, 'relay.changes.undo').length, 'Undo offered');

    const entry = api.changeTracker.get(target);
    assert.ok(entry, 'pending change entry exists');
    assert.ok(entry.baseline?.includes('sleep(2)'), 'baseline is the pre-edit content');
    assert.ok(entry.agentText.includes('sleep(10)'), 'agentText is the agent result');

    await vscode.commands.executeCommand('relay.changes.undo', { path: target });
    await waitFor(() => fs.readFileSync(target, 'utf8') === ORIGINAL, 10_000, 'undo to restore file');
    assert.strictEqual(api.changeTracker.size, 0);
  });

  test('edit made by a shell command: diff card from the workspace snapshot', async () => {
    const parts: Part[] = [];
    await api.chatHandler(
      { prompt: `shell-edit ${target}` } as unknown as vscode.ChatRequest,
      { history: [] } as unknown as vscode.ChatContext,
      recordingStream(parts), new vscode.CancellationTokenSource().token,
    );
    assert.ok(fs.readFileSync(target, 'utf8').includes('sleep(10)'), 'agent changed the file');
    // Found after the agent's reply: a markdown card, so VS Code keeps the reply (and the team
    // summary written next to it) in view instead of folding it into "Completed N steps"
    const text = (p: Part) => typeof p.value === 'string' ? p.value : String(p.value?.value ?? '');
    const reply = parts.findIndex(p => p.kind === 'markdown' && text(p).includes('Edited with sed.'));
    const card = parts.findIndex(p => p.kind === 'markdown' && text(p).includes('Agent changes'));
    assert.ok(reply >= 0 && card > reply, `card after the reply (reply ${reply}, card ${card})`);
    assert.deepStrictEqual(parts.slice(reply).filter(p => p.kind !== 'markdown').map(p => p.kind), [], 'nothing but markdown after the reply');
    assert.ok(text(parts[card]).includes(vscode.Uri.file(target).toString()), 'the card names the file');
    assert.ok(commandLinks(parts.slice(card), 'relay.changes.keep').length, 'Keep offered');
    assert.ok(commandLinks(parts.slice(card), 'relay.changes.undo').length, 'Undo offered');
    assert.ok(api.changeTracker.get(target)?.baseline?.includes('sleep(2)'), 'baseline is the pre-turn content');

    await vscode.commands.executeCommand('relay.changes.undo', { path: target });
    await waitFor(() => fs.readFileSync(target, 'utf8') === ORIGINAL, 10_000, 'undo to restore file');
  });

  test('edit made by a shell command: native external edit when the session supports it', async () => {
    const parts: Part[] = [];
    const seen: Array<{ before: string; after: string }> = [];
    // What VS Code does for externalEdit: snapshot the files, run the callback, read them back
    const stream = Object.assign(recordingStream(parts), {
      textEdit: () => undefined,
      workspaceEdit: () => undefined,
      externalEdit: async (uris: vscode.Uri[], callback: () => Thenable<unknown>) => {
        const before = fs.readFileSync(uris[0].fsPath, 'utf8');
        await callback();
        seen.push({ before, after: fs.readFileSync(uris[0].fsPath, 'utf8') });
      },
    });
    await api.chatHandler(
      { prompt: `shell-edit ${target}` } as unknown as vscode.ChatRequest,
      { history: [] } as unknown as vscode.ChatContext,
      stream, new vscode.CancellationTokenSource().token,
    );
    assert.strictEqual(seen.length, 1, 'replayed through externalEdit');
    assert.strictEqual(seen[0].before, ORIGINAL, 'VS Code snapshots the pre-turn content');
    assert.ok(seen[0].after.includes('sleep(10)'), 'and reads back the agent result');
    assert.ok(fs.readFileSync(target, 'utf8').includes('sleep(10)'), 'agent result stays on disk');
    assert.ok(!parts.some(p => p.kind === 'multiDiff'), 'no fallback card');
    // (one Keep/Undo per edit: VS Code's, not Relay's Changes tab too)
    assert.strictEqual(api.changeTracker.get(target), undefined, 'not in the Changes tab');
  });

  test('edit reported after it was written (Codex): native diff from the pre-turn content', async () => {
    const parts: Part[] = [];
    const seen: Array<{ before: string; after: string }> = [];
    const stream = Object.assign(recordingStream(parts), {
      textEdit: () => undefined,
      workspaceEdit: () => undefined,
      externalEdit: async (uris: vscode.Uri[], callback: () => Thenable<unknown>) => {
        const before = fs.readFileSync(uris[0].fsPath, 'utf8');
        await callback();
        seen.push({ before, after: fs.readFileSync(uris[0].fsPath, 'utf8') });
      },
    });
    await api.chatHandler(
      { prompt: `late-edit ${target}` } as unknown as vscode.ChatRequest,
      { history: [] } as unknown as vscode.ChatContext,
      stream, new vscode.CancellationTokenSource().token,
    );
    // The tool call's own externalEdit comes too late to see a change; the replay does
    assert.ok(seen.some(s => s.before === ORIGINAL && s.after.includes('sleep(10)')), `native edit with a real diff: ${JSON.stringify(seen)}`);
    assert.ok(fs.readFileSync(target, 'utf8').includes('sleep(10)'), 'agent result stays on disk');
    assert.strictEqual(api.changeTracker.get(target), undefined, 'not in the Changes tab');
  });

  test('rejected edit: file untouched, no diff card, nothing pending', async () => {
    const parts = await runTurn(api, target, 'reject');
    assert.strictEqual(fs.readFileSync(target, 'utf8'), ORIGINAL);
    assert.ok(!parts.some(p => p.kind === 'multiDiff'), 'no diff card');
    assert.strictEqual(api.changeTracker.size, 0);
  });

  test('agent session pickers: model, effort and auto-approve are applied', async () => {
    const parts: Part[] = [];
    const selected = (id: string, value: string) => ({ id, name: id, items: [], selected: { id: value, name: value } });
    const ctx = {
      history: [],
      chatSessionContext: {
        inputState: {
          groups: [
            selected('agent', 'Fake Agent'), selected('model', 'fake-fast'),
            selected('effort', 'high'), selected('mode', 'auto'),
          ],
        },
      },
    } as unknown as vscode.ChatContext;
    await api.relaySessionHandler(
      { prompt: `edit ${target}` } as unknown as vscode.ChatRequest, ctx,
      recordingStream(parts), new vscode.CancellationTokenSource().token,
    );

    const config = api.activeConfigOptions() as Array<{ id: string; currentValue: string }>;
    assert.strictEqual(config.find(o => o.id === 'model')?.currentValue, 'fake-fast');
    assert.strictEqual(config.find(o => o.id === 'effort')?.currentValue, 'high');
    assert.ok(fs.readFileSync(target, 'utf8').includes('sleep(10)'), 'edit applied without a prompt');
    assert.ok(!permissionChoices(parts).length, 'no permission prompt');
  });

  test('agent protocol chats: own agent session per chat, saved transcript', async () => {
    const ask = (chat: string, prompt: string) => askChat(api, chat, prompt, 'Fake Agent');
    // Chats persist across runs, so use fresh ids
    const [idA, idB] = [`chat-a-${Date.now()}`, `chat-b-${Date.now()}`];
    await ask(idA, 'hello from a');
    await ask(idB, 'hello from b');
    await ask(idA, `edit ${target}`);

    const a = api.relayChats().find(c => c.id === idA)!;
    const b = api.relayChats().find(c => c.id === idB)!;
    assert.ok(a.agentSessionId && b.agentSessionId, 'both chats are bound to agent sessions');
    assert.notStrictEqual(a.agentSessionId, b.agentSessionId, 'each chat has its own agent session');
    assert.deepStrictEqual(a.turns.map(t => t.prompt), ['hello from a', `edit ${target}`]);
    assert.ok(a.turns[1].response.includes('Edited the file'), 'agent reply recorded');
    assert.ok(a.turns[1].tools.some(t => t.includes('hello.py')), 'tool calls recorded');
    await api.changeTracker.keepAll();
  });

  test('agent protocol chats: switching agents keeps each chat\'s agent connected', async () => {
    await addFakeAgent('Fake Agent 2');
    const [idA, idB] = [`chat-agent1-${Date.now()}`, `chat-agent2-${Date.now()}`];
    await askChat(api, idA, 'hello from agent 1', 'Fake Agent');
    await askChat(api, idB, 'hello from agent 2', 'Fake Agent 2');
    const sessionOf = (id: string) => api.relayChats().find(c => c.id === id)!.agentSessionId;
    const [sessionA, sessionB] = [sessionOf(idA), sessionOf(idB)];
    assert.deepStrictEqual([...api.connectedAgents()].sort(), ['Fake Agent', 'Fake Agent 2'], 'both agents stay connected');

    // Back and forth, also concurrently: each chat keeps its own agent session
    await Promise.all([askChat(api, idA, 'again 1', 'Fake Agent'), askChat(api, idB, 'again 2', 'Fake Agent 2')]);
    assert.strictEqual(sessionOf(idA), sessionA, 'chat A kept its session');
    assert.strictEqual(sessionOf(idB), sessionB, 'chat B kept its session');
    const a = api.relayChats().find(c => c.id === idA)!;
    const b = api.relayChats().find(c => c.id === idB)!;
    assert.deepStrictEqual([a.agentName, b.agentName], ['Fake Agent', 'Fake Agent 2']);
    assert.ok(a.turns.every(t => t.response) && b.turns.every(t => t.response), 'every turn got its agent\'s reply');
  });

  test('agent protocol chats: idle agents disconnect and the chat resumes its session', async () => {
    const id = `chat-idle-${Date.now()}`;
    await askChat(api, id, 'hello before idle', 'Fake Agent');
    const before = api.relayChats().find(c => c.id === id)!.agentSessionId;

    const disconnected = await api.disconnectIdleAgents(0);
    assert.ok(disconnected.includes('Fake Agent'), 'idle agent (supports resume) is disconnected');
    assert.ok(!api.connectedAgents().includes('Fake Agent'));

    await askChat(api, id, 'hello after idle', 'Fake Agent');
    const chat = api.relayChats().find(c => c.id === id)!;
    assert.ok(api.connectedAgents().includes('Fake Agent'), 'next message reconnects');
    assert.strictEqual(chat.agentSessionId, before, 'the chat resumed its own agent session');
    assert.ok(chat.turns.at(-1)?.response, 'resumed session answered');
  });

  test('agent protocol chats: slash commands reach the agent as typed', async () => {
    const id = `chat-command-${Date.now()}`;
    await askChat(api, id, 'now please', 'Fake Agent', 'compact');
    const chat = api.relayChats().find(c => c.id === id)!;
    assert.strictEqual(chat.turns[0].response, 'Command: /compact now please');
  });

  test('agent protocol chats: agent sessions outside agent protocol chats are listed and their history loads', async () => {
    // An @relay turn on a freshly connected agent: a session that no agent protocol chat owns
    await addFakeAgent('Fake Agent 3');
    await vscode.commands.executeCommand('relay.connectAgent', 'Fake Agent 3');
    const parts: Part[] = [];
    await api.chatHandler(
      { prompt: 'hello from @relay' } as unknown as vscode.ChatRequest,
      { history: [] } as unknown as vscode.ChatContext,
      recordingStream(parts), new vscode.CancellationTokenSource().token,
    );
    const listed = (await api.listRelayChats()).find(c => c.imported && c.label === 'hello from @relay');
    assert.ok(listed, 'the session is listed');
    assert.strictEqual(listed.agentName, 'Fake Agent 3');

    await api.disconnectIdleAgents(0); // as after a restart: the session must be loaded again
    const opened = await api.openRelayChat(listed.id);
    assert.deepStrictEqual(opened?.turns.map(t => [t.prompt, t.response]), [['earlier question', 'earlier answer with code:\n\n```ts\nexport const x = 1;\n```']]);
    assert.strictEqual(opened?.imported, false, 'now a regular saved chat');
  });

  test('agent status: account, context, cost and tokens the agent reported', async () => {
    const id = `chat-status-${Date.now()}`;
    await askChat(api, id, 'status please', 'Fake Agent', 'status');
    const s = api.agentStatus('Fake Agent');
    assert.deepStrictEqual(s?.account, { label: 'Fake Pro', email: 'dev@example.com', plan: 'pro' });
    assert.deepStrictEqual(s?.context, { used: 12000, size: 200000 });
    assert.ok(s?.cost && s.cost.amount >= 0.25 && s.cost.currency === 'USD', 'cost summed over sessions');
    assert.ok(s && s.tokens >= 1500 && s.turns >= 1, 'tokens of prompt responses');
    const fiveHour = s?.limits?.['5-hour limit'];
    assert.ok(fiveHour, 'rate limit event forwarded because the session asked for it (_meta)');
    assert.strictEqual(Math.round(fiveHour.usedPercent), 42);
    assert.ok(fiveHour.resetsAt && fiveHour.resetsAt > Date.now(), 'reset time in epoch ms');
  });

  test('agent status: Claude plan limits from /usage in a hidden side session', async () => {
    await addFakeAgent('Claude Fake');
    await vscode.commands.executeCommand('relay.connectAgent', 'Claude Fake');
    const limits = await waitFor(() => {
      const l = api.agentStatus('Claude Fake')?.limits;
      return l?.['5-hour limit'] && l['Weekly limit'] ? l : undefined;
    }, 20_000, 'Claude usage limits');
    assert.strictEqual(limits['5-hour limit'].usedPercent, 62);
    assert.strictEqual(limits['Weekly limit'].usedPercent, 2);
    assert.ok(limits['5-hour limit'].resetsAt, 'reset time parsed');
    // The side session is not a chat or a listed session, and its turn is not counted
    assert.ok(!(await api.listRelayChats()).some(c => c.agentName === 'Claude Fake'));
    assert.strictEqual(api.agentStatus('Claude Fake')?.turns, 0);
  });

  test('Keep all keeps every change the Changes tab lists, inside the workspace or not (hand-off worktrees)', async () => {
    const outside = '/tmp/relay-outside-workspace.txt';
    await api.changeTracker.noteTurnChange(outside, 'before');
    await api.changeTracker.noteTurnChange(target, ORIGINAL);
    await vscode.commands.executeCommand('relay.changes.keepAll');
    assert.ok(!api.changeTracker.get(target), 'workspace file kept');
    assert.ok(!api.changeTracker.get(outside), 'file outside the workspace kept too');
  });

  test('keep clears the pending entry and leaves the agent result', async () => {
    await runTurn(api, target, 'allow-once');
    await vscode.commands.executeCommand('relay.changes.keep', { path: target });
    assert.strictEqual(api.changeTracker.size, 0);
    assert.ok(fs.readFileSync(target, 'utf8').includes('sleep(10)'));
  });

  test('a writable hand-off that changes a file outside any edit tool reports it (#6)', async () => {
    const chatId = `handoff-files-${Date.now()}`;
    const blank = { description: '', icon: '', agent: 'Fake Agent', model: '', effort: '', mode: '', fallbacks: [], knowledge: [],
      maxRounds: '', readOnly: '', isDefault: '', nativeSubagents: '' };
    const files: string[] = [];
    try {
      for (const form of [
        { ...blank, name: 'Fixer', handoffs: [], instructions: 'You fix things.' },
        { ...blank, name: 'Boss', handoffs: ['Fixer'], instructions: 'You lead.' },
      ] as AgentForm[]) {
        const saved = await api.agentEditor.save({ scope: 'project' }, form, 'project');
        assert.ok(typeof saved !== 'string', String(saved));
        files.push(saved.file!);
      }
      const parts: Part[] = [];
      // Fixer appends to hello.py itself (no edit tool call), after a hand-off of its own that is refused
      const result = await api.relaySessionHandler(
        { prompt: 'hand off to Fixer: hand off to Nobody: anything, then touch hello.py yourself' } as unknown as vscode.ChatRequest,
        { history: [], chatSessionContext: {
          chatSessionItem: { resource: vscode.Uri.parse(`relay:/${chatId}`), label: chatId },
          inputState: { groups: [{ id: 'agent', name: 'Agent', items: [], selected: { id: 'Boss', name: 'Boss' } },
            { id: 'mode', name: 'Mode', items: [], selected: { id: 'auto', name: 'Auto' } }] },
        } } as unknown as vscode.ChatContext,
        recordingStream(parts), new vscode.CancellationTokenSource().token,
      );
      assert.ok(!(result as { errorDetails?: unknown })?.errorDetails, 'the turn ran');
      assert.ok(fs.readFileSync(target, 'utf8').includes('# touched by the lead'), 'the file was changed');
      const text = parts.filter(p => p.kind === 'markdown').map(p => typeof p.value === 'string' ? p.value : String(p.value?.value ?? '')).join('');
      assert.ok(!text.includes('**Team summary**'), 'no end-of-turn team summary table in chat');
      // Shown once, at the end of the lead's turn (here a diff card: the stub has no native edits)
      assert.strictEqual(commandLinks(parts, 'relay.changes.keep').filter(a => (a[0] as { path: string }).path === target).length, 1, 'shown once');
    } finally {
      files.forEach(f => fs.rmSync(f, { force: true }));
    }
  });

  test('a hand-off\'s edit written before VS Code snapshotted it is shown by the caller, and leaves no Changes entry', async () => {
    const chatId = `handoff-unshown-${Date.now()}`;
    const blank = { description: '', icon: '', agent: 'Fake Agent', model: '', effort: '', mode: '', fallbacks: [], knowledge: [],
      maxRounds: '', readOnly: '', isDefault: '', nativeSubagents: '' };
    const files: string[] = [];
    const parts: Part[] = [];
    const seen: Array<{ before: string; after: string }> = [];
    let calls = 0;
    // VS Code's externalEdit, but the first one (the hand-off's edit tool) snapshots late: after
    // the agent wrote (it stops waiting for the snapshot after 3 s), so it sees no change
    const stream = Object.assign(recordingStream(parts), {
      textEdit: () => undefined,
      workspaceEdit: () => undefined,
      externalEdit: async (uris: vscode.Uri[], callback: () => Thenable<unknown>) => {
        if (calls++ === 0) { await new Promise(r => setTimeout(r, 3500)); }
        const before = fs.readFileSync(uris[0].fsPath, 'utf8');
        await callback();
        seen.push({ before, after: fs.readFileSync(uris[0].fsPath, 'utf8') });
      },
    });
    try {
      for (const form of [
        { ...blank, name: 'LateFixer', handoffs: [], instructions: 'You fix things.' },
        { ...blank, name: 'LateBoss', handoffs: ['LateFixer'], instructions: 'You lead.' },
      ] as AgentForm[]) {
        const saved = await api.agentEditor.save({ scope: 'project' }, form, 'project');
        assert.ok(typeof saved !== 'string', String(saved));
        files.push(saved.file!);
      }
      const result = await api.relaySessionHandler(
        { prompt: 'hand off to LateFixer: edit hello.py' } as unknown as vscode.ChatRequest,
        { history: [], chatSessionContext: {
          chatSessionItem: { resource: vscode.Uri.parse(`relay:/${chatId}`), label: chatId },
          inputState: { groups: [{ id: 'agent', name: 'Agent', items: [], selected: { id: 'LateBoss', name: 'LateBoss' } },
            { id: 'mode', name: 'Mode', items: [], selected: { id: 'auto', name: 'Auto' } }] },
        } } as unknown as vscode.ChatContext,
        stream, new vscode.CancellationTokenSource().token,
      );
      assert.ok(!(result as { errorDetails?: unknown })?.errorDetails, 'the turn ran');
      assert.ok(fs.readFileSync(target, 'utf8').includes('sleep(10)'), 'the hand-off changed the file');
      assert.ok(seen.some(s => s.before === ORIGINAL && s.after.includes('sleep(10)')), `shown in the chat with a real diff: ${JSON.stringify(seen.map(s => [s.before.length, s.after.length]))}`);
      assert.strictEqual(api.changeTracker.size, 0, `no ghost entry: ${api.changeTracker.list().map(([p, e]) => `${p} provisional=${e.provisional}`).join(', ')}`);
    } finally {
      files.forEach(f => fs.rmSync(f, { force: true }));
    }
  });

  test('a hand-off\'s edit no snapshot sees (an ignored file) and nothing showed gets a card and a visible pending change', async () => {
    const chatId = `handoff-blind-${Date.now()}`;
    const blank = { description: '', icon: '', agent: 'Fake Agent', model: '', effort: '', mode: '', fallbacks: [], knowledge: [],
      maxRounds: '', readOnly: '', isDefault: '', nativeSubagents: '' };
    // (node_modules: in the workspace, but never in a workspace snapshot)
    const ignoredDir = nodePath.join(nodePath.dirname(target), 'node_modules');
    const file = nodePath.join(ignoredDir, 'relay-blind.txt');
    const files: string[] = [];
    const parts: Part[] = [];
    let calls = 0;
    // The hand-off's edit tool: VS Code snapshots it only after the agent wrote, so it sees no change
    const stream = Object.assign(recordingStream(parts), {
      textEdit: () => undefined,
      workspaceEdit: () => undefined,
      externalEdit: async (_uris: vscode.Uri[], callback: () => Thenable<unknown>) => {
        if (calls++ === 0) { await new Promise(r => setTimeout(r, 1500)); }
        await callback();
      },
    });
    try {
      fs.mkdirSync(ignoredDir, { recursive: true });
      fs.writeFileSync(file, 'before\n');
      for (const form of [
        { ...blank, name: 'BlindFixer', handoffs: [], instructions: 'You fix things.' },
        { ...blank, name: 'BlindBoss', handoffs: ['BlindFixer'], instructions: 'You lead.' },
      ] as AgentForm[]) {
        const saved = await api.agentEditor.save({ scope: 'project' }, form, 'project');
        assert.ok(typeof saved !== 'string', String(saved));
        files.push(saved.file!);
      }
      const result = await api.relaySessionHandler(
        { prompt: `hand off to BlindFixer: blind-edit ${file}` } as unknown as vscode.ChatRequest,
        { history: [], chatSessionContext: {
          chatSessionItem: { resource: vscode.Uri.parse(`relay:/${chatId}`), label: chatId },
          inputState: { groups: [{ id: 'agent', name: 'Agent', items: [], selected: { id: 'BlindBoss', name: 'BlindBoss' } },
            { id: 'mode', name: 'Mode', items: [], selected: { id: 'auto', name: 'Auto' } }] },
        } } as unknown as vscode.ChatContext,
        stream, new vscode.CancellationTokenSource().token,
      );
      assert.ok(!(result as { errorDetails?: unknown })?.errorDetails, 'the turn ran');
      assert.strictEqual(fs.readFileSync(file, 'utf8'), 'before\n# blind edit\n', 'the hand-off changed the file');
      assert.strictEqual(calls, 1, 'nothing replayed it natively (no snapshot sees the file)');
      assert.strictEqual(commandLinks(parts, 'relay.changes.keep').filter(a => (a[0] as { path: string }).path === file).length, 1, 'a card in the chat');
      const entry = api.changeTracker.get(file);
      assert.ok(entry && !entry.provisional, 'a confirmed entry');
      assert.strictEqual(entry.baseline, 'before\n');
      assert.ok(api.changeTracker.pending().some(([p]) => p === file), 'listed in the Changes tab and counted by the Dashboard');
    } finally {
      files.forEach(f => fs.rmSync(f, { force: true }));
      fs.rmSync(ignoredDir, { recursive: true, force: true });
      await api.changeTracker.keepAll();
    }
  });

  test('Keep all keeps what the Changes tab lists, never a running turn\'s provisional entry', async () => {
    const shown = '/tmp/relay-keepall-shown.txt';
    const running = '/tmp/relay-keepall-running.txt';
    await api.changeTracker.noteTurnChange(shown, 'before');
    await api.changeTracker.captureBaseline(running);
    await vscode.commands.executeCommand('relay.changes.keepAll');
    assert.ok(!api.changeTracker.get(shown), 'listed: kept');
    assert.strictEqual(api.changeTracker.get(running)?.provisional, true, 'a running turn\'s snapshot stays');
    await api.changeTracker.keepAll();
  });

  test('a pending change committed after its turn leaves the Changes tab at the end of the next turn', async () => {
    const repo = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-e2e-commit-')));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Relay Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
      { cwd: repo, stdio: 'pipe', env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined } });
    const file = nodePath.join(repo, 'a.txt');
    try {
      git('init', '-q');
      fs.writeFileSync(file, 'one\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'base');
      fs.writeFileSync(file, 'two\n');
      await api.changeTracker.noteTurnChange(file, 'one\n'); // an earlier turn's diff card
      const chatId = `commit-reconcile-${Date.now()}`;
      await askRecorded(chatId, 'what do you know?');
      assert.ok(api.changeTracker.get(file)?.headAtCapture, 'uncommitted: still pending, its commit remembered');
      git('commit', '-q', '-am', 'ship it');
      await askRecorded(chatId, 'what do you know?');
      assert.strictEqual(api.changeTracker.get(file), undefined, 'committed: no longer pending');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  /** One Relay chat turn with Fake Agent, its response parts recorded. */
  async function askRecorded(chatId: string, prompt: string): Promise<{ parts: Part[]; text: string }> {
    const parts: Part[] = [];
    await api.relaySessionHandler(
      { prompt } as unknown as vscode.ChatRequest,
      { history: [], chatSessionContext: {
        chatSessionItem: { resource: vscode.Uri.parse(`relay:/${chatId}`), label: chatId },
        inputState: { groups: [{ id: 'agent', name: 'Agent', items: [], selected: { id: 'Fake Agent', name: 'Fake Agent' } },
          { id: 'mode', name: 'Mode', items: [], selected: { id: 'auto', name: 'Auto' } }] },
      } } as unknown as vscode.ChatContext,
      recordingStream(parts), new vscode.CancellationTokenSource().token,
    );
    const text = parts.filter(p => p.kind === 'markdown').map(p => typeof p.value === 'string' ? p.value : String(p.value?.value ?? '')).join('');
    return { parts, text };
  }

  test('a chat turn that ends on a progress note waits for late work, then is asked once for its answer', async () => {
    const chatId = `progress-${Date.now()}`;
    const { text } = await askRecorded(chatId, 'progress first');
    assert.ok(text.includes('Waiting briefly'), 'the progress note is shown');
    assert.ok(text.trimEnd().endsWith('Final report: 3 findings (cross-check included).'), `the answer ends the turn, after the late result: ${text.slice(-200)}`);
    assert.strictEqual(text.split('Final report').length - 1, 1, 'asked once');
    const chat = api.relayChats().find(c => c.id === chatId)!;
    assert.strictEqual(chat.turns.length, 1, 'one turn in the transcript');
    assert.ok(chat.turns[0].response.includes('Final report: 3 findings'), 'the answer is saved with the turn');
  });

  test('a chat turn with nothing after its last tool step is asked at once for a visible summary', async () => {
    const chatId = `folded-${Date.now()}`;
    const t0 = Date.now();
    const { parts, text } = await askRecorded(chatId, 'folded summary');
    assert.ok(Date.now() - t0 < 2000, `no settle wait for a folded summary (${Date.now() - t0} ms)`);
    const lastTool = parts.reduce((at, p, i) => (['toolInvocation', 'push', 'progress'].includes(p.kind) ? i : at), -1);
    assert.ok(lastTool >= 0, 'the tool step is drawn');
    const summaryAt = parts.findIndex(p => p.kind === 'markdown' && String(typeof p.value === 'string' ? p.value : p.value?.value ?? '').includes('Requested: check status'));
    assert.ok(summaryAt >= 0, `the summary is shown: ${text}`);
    assert.ok(summaryAt > lastTool, 'the summary comes after the last tool row (not folded)');
    assert.ok(text.trimEnd().endsWith('Requested: check status. Done: status verified.'));
    assert.strictEqual(text.split('Requested: check status').length - 1, 1, 'asked once');
  });

  test('a caller that hands off after a note and then says nothing is asked once for a visible summary', async () => {
    const chatId = `handoff-silent-${Date.now()}`;
    const blank = { description: '', icon: '', agent: 'Fake Agent', model: '', effort: '', mode: '', fallbacks: [], knowledge: [],
      maxRounds: '', readOnly: '', isDefault: '', nativeSubagents: '' };
    const files: string[] = [];
    try {
      for (const form of [
        { ...blank, name: 'Quiet', handoffs: [], instructions: 'You answer.' },
        { ...blank, name: 'QuietLead', handoffs: ['Quiet'], instructions: 'You lead.' },
      ] as AgentForm[]) {
        const saved = await api.agentEditor.save({ scope: 'project' }, form, 'project');
        assert.ok(typeof saved !== 'string', String(saved));
        files.push(saved.file!);
      }
      const parts: Part[] = [];
      await api.relaySessionHandler(
        { prompt: 'hand off and go silent: Quiet: say hello' } as unknown as vscode.ChatRequest,
        { history: [], chatSessionContext: {
          chatSessionItem: { resource: vscode.Uri.parse(`relay:/${chatId}`), label: chatId },
          inputState: { groups: [{ id: 'agent', name: 'Agent', items: [], selected: { id: 'QuietLead', name: 'QuietLead' } },
            { id: 'mode', name: 'Mode', items: [], selected: { id: 'auto', name: 'Auto' } }] },
        } } as unknown as vscode.ChatContext,
        recordingStream(parts), new vscode.CancellationTokenSource().token,
      );
      const md = (p: Part) => p.kind === 'markdown' ? (typeof p.value === 'string' ? p.value : String(p.value?.value ?? '')) : '';
      const text = parts.map(md).join('');
      assert.ok(text.includes('Handing off now.'), 'the note before the hand-off is written');
      const summary = 'Summary: Quiet finished the hand-off; nothing else is open.';
      assert.strictEqual(text.split(summary).length - 1, 1, `the caller is asked once and its summary is shown: ${text.slice(-300)}`);
      const summaryAt = parts.findIndex(p => md(p).includes(summary));
      const lastBlock = parts.reduce((at, p, i) => (['toolInvocation', 'push'].includes(p.kind) ? i : at), -1);
      assert.ok(lastBlock >= 0, 'the hand-off block is drawn');
      assert.ok(summaryAt > lastBlock, 'the summary comes after the hand-off block (not folded)');
      assert.ok(text.trimEnd().endsWith(summary), `the summary ends the turn: ${text.slice(-200)}`);
    } finally {
      files.forEach(f => fs.rmSync(f, { force: true }));
    }
  });

  test('run journal: a hand-off is recorded in order with matching ids, and its task text never reaches disk', async () => {
    const chatId = `trace-handoff-${Date.now()}`;
    const marker = `TRACE-MARKER-${Date.now()}`;
    const blank = { description: '', icon: '', agent: 'Fake Agent', model: '', effort: '', mode: '', fallbacks: [], knowledge: [],
      maxRounds: '', readOnly: '', isDefault: '', nativeSubagents: '' };
    const files: string[] = [];
    const seen: Array<Record<string, unknown>> = [];
    const sub = api.trace.onEvent(ev => seen.push(ev));
    try {
      for (const form of [
        { ...blank, name: 'Tracer', handoffs: [], instructions: 'You answer.' },
        { ...blank, name: 'TraceLead', handoffs: ['Tracer'], instructions: 'You lead.' },
      ] as AgentForm[]) {
        const saved = await api.agentEditor.save({ scope: 'project' }, form, 'project');
        assert.ok(typeof saved !== 'string', String(saved));
        files.push(saved.file!);
      }
      await askChat(api, chatId, `hand off to Tracer: say ${marker} back`, 'TraceLead');
      const mine = seen.filter(e => e.chatId === chatId);
      const types = mine.map(e => `${e.type}${e.kind ? `(${e.kind})` : ''}`);
      const order = ['turn.start(chat)', 'handoff.request(chat)', 'handoff.session(chat)', 'turn.start(handoff)', 'turn.end(handoff)', 'handoff.result(chat)', 'turn.end(chat)'];
      let at = -1;
      for (const step of order) {
        const next = types.indexOf(step, at + 1);
        assert.ok(next > at, `${step} after ${order[order.indexOf(step) - 1] ?? 'start'}: ${types.join(' → ')}`);
        at = next;
      }
      const request = mine.find(e => e.type === 'handoff.request')!;
      const child = mine.find(e => e.type === 'turn.start' && e.kind === 'handoff')!;
      const lead = mine.find(e => e.type === 'turn.start' && e.kind === 'chat')!;
      assert.strictEqual(child.handoff, request.handoff, 'the child turn names its hand-off');
      assert.strictEqual(child.parentSession, lead.sessionId, 'and its caller');
      assert.strictEqual(child.parentTurn, lead.turn);
      assert.strictEqual(mine.find(e => e.type === 'handoff.result')!.handoff, request.handoff);
      api.trace.flushSync();
      const raw = fs.readdirSync(api.trace.dir).filter(f => f.includes(api.trace.runId))
        .map(f => fs.readFileSync(nodePath.join(api.trace.dir, f), 'utf8')).join('');
      assert.ok(raw.includes(String(request.handoff)), 'the events are on disk');
      assert.ok(!raw.includes(marker), 'the task text is not');
    } finally {
      sub.dispose();
      files.forEach(f => fs.rmSync(f, { force: true }));
    }
  });

  test('consult: a writable agent consulted mid-turn answers read-only (its edit is refused) in a turn of kind consult', async () => {
    const chatId = `consult-${Date.now()}`;
    const blank = { description: '', icon: '', agent: 'Fake Agent', model: '', effort: '', mode: '', fallbacks: [], knowledge: [],
      maxRounds: '', readOnly: '', isDefault: '', nativeSubagents: '' };
    const files: string[] = [];
    const seen: Array<Record<string, unknown>> = [];
    const sub = api.trace.onEvent(ev => seen.push(ev));
    try {
      for (const form of [
        // (writable: only the consult session's lock keeps it from editing)
        { ...blank, name: 'Consultee', handoffs: [], instructions: 'You fix things.' },
        { ...blank, name: 'Asker', handoffs: [], instructions: 'You lead.' },
      ] as AgentForm[]) {
        const saved = await api.agentEditor.save({ scope: 'project' }, form, 'project');
        assert.ok(typeof saved !== 'string', String(saved));
        files.push(saved.file!);
      }
      const parts: Part[] = [];
      const cts = new vscode.CancellationTokenSource();
      const guard = setTimeout(() => cts.cancel(), 60_000); // (a permission prompt left waiting would hang the suite)
      await api.relaySessionHandler(
        { prompt: 'consult Consultee: edit hello.py' } as unknown as vscode.ChatRequest,
        { history: [], chatSessionContext: {
          chatSessionItem: { resource: vscode.Uri.parse(`relay:/${chatId}`), label: chatId },
          inputState: { groups: [{ id: 'agent', name: 'Agent', items: [], selected: { id: 'Asker', name: 'Asker' } },
            { id: 'mode', name: 'Mode', items: [], selected: { id: 'auto', name: 'Auto' } },
            { id: 'permissions', name: 'Permissions', items: [], selected: { id: 'auto', name: 'Auto-approve' } }] },
        } } as unknown as vscode.ChatContext,
        recordingStream(parts), cts.token,
      );
      clearTimeout(guard);
      assert.strictEqual(fs.readFileSync(target, 'utf8'), ORIGINAL, 'the consulted agent changed nothing');
      assert.ok(!permissionChoices(parts).length, 'its edit was refused, not asked or auto-approved');
      const chat = await waitFor(() => api.relayChats().find(c => c.id === chatId && c.turns.length === 1), 10_000, 'chat saved');
      assert.match(chat.turns[0].response, /Consult ok: Edit rejected\./, `the answer came back: ${chat.turns[0].response}`);
      const lead = seen.find(e => e.type === 'turn.start' && e.chatId === chatId && e.kind === 'chat')!;
      const consult = seen.find(e => e.type === 'turn.start' && e.chatId === chatId && e.kind === 'consult');
      assert.ok(consult, `a consult turn: ${seen.filter(e => e.chatId === chatId).map(e => `${e.type}(${e.kind ?? ''})`).join(' → ')}`);
      assert.strictEqual(consult.parentSession, lead.sessionId, 'under the asker');
      assert.ok(seen.some(e => e.type === 'consult.result' && e.ok === true));
    } finally {
      sub.dispose();
      files.forEach(f => fs.rmSync(f, { force: true }));
    }
  });

  test('steering: a message sent to a busy chat is queued as a nudge, then delivered in a follow-up turn', async () => {
    const chatId = `steer-${Date.now()}`;
    const seen: Array<Record<string, unknown>> = [];
    const sub = api.trace.onEvent(ev => seen.push(ev));
    try {
      // A slow first turn (about 9 s of quiet, like a model thinking)
      const first = askChat(api, chatId, 'think slowly', 'Fake Agent');
      const chat = await waitFor(() => api.relayChats().find(c => c.id === chatId && c.agentSessionId), 15_000, 'chat bound to its session');
      await waitFor(() => seen.some(e => e.type === 'prompt.start' && e.sessionId === chat.agentSessionId), 15_000, 'first prompt running');
      const parts: Part[] = [];
      await api.relaySessionHandler(
        { prompt: 'Use ten seconds' } as unknown as vscode.ChatRequest,
        { history: [], chatSessionContext: {
          chatSessionItem: { resource: vscode.Uri.parse(`relay:/${chatId}`), label: chatId },
          inputState: { groups: [{ id: 'agent', name: 'Agent', items: [], selected: { id: 'Fake Agent', name: 'Fake Agent' } },
            { id: 'mode', name: 'Mode', items: [], selected: { id: 'auto', name: 'Auto' } }] },
        } } as unknown as vscode.ChatContext,
        recordingStream(parts), new vscode.CancellationTokenSource().token,
      );
      const text = parts.filter(p => p.kind === 'markdown').map(p => typeof p.value === 'string' ? p.value : String(p.value?.value ?? '')).join('');
      assert.match(text, /Queued steering note for Fake Agent's next turn/);
      assert.ok(commandLinks(parts, 'relay.steer.interrupt').length === 1, 'an Interrupt now link');
      assert.ok(seen.some(e => e.type === 'steer' && e.mode === 'nudge' && e.chatId === chatId && e.chars === 'Use ten seconds'.length), 'journalled');
      await first;
      const saved = await waitFor(() => api.relayChats().find(c => c.id === chatId && c.turns.length === 1 && c.pendingPrompt === undefined), 15_000, 'turn saved');
      assert.match(saved.turns[0].response, /Steered: Use ten seconds/, `delivered in a follow-up turn: ${saved.turns[0].response}`);
      assert.ok(seen.some(e => e.type === 'turn.start' && e.chatId === chatId && e.kind === 'nudge'), 'a nudge turn');
      assert.ok(!JSON.stringify(seen.filter(e => e.type === 'steer')).includes('Use ten seconds'), 'the note text is not in the journal');
    } finally {
      sub.dispose();
    }
  });

  test('a read-only agent never inherits auto mode or auto-approve from the toolbar', async () => {
    const chatId = `ro-chat-${Date.now()}`;
    const form: AgentForm = { name: 'Guard', description: '', icon: '', agent: 'Fake Agent', model: '', effort: '', mode: '', fallbacks: [], handoffs: [], knowledge: [],
      maxRounds: '', readOnly: 'true', isDefault: '', nativeSubagents: '', instructions: 'You only read.' };
    const saved = await api.agentEditor.save({ scope: 'project' }, form, 'project');
    assert.ok(typeof saved !== 'string', String(saved));
    const file = saved.file!;
    const groups = (agent: string) => [
      { id: 'agent', name: 'Agent', items: [], selected: { id: agent, name: agent } },
      { id: 'mode', name: 'Mode', items: [], selected: { id: 'auto', name: 'Auto' } },
      { id: 'permissions', name: 'Permissions', items: [], selected: { id: 'auto', name: 'Auto-approve' } },
    ];
    const ask = (agent: string, prompt: string, parts: Part[], token: vscode.CancellationToken) => api.relaySessionHandler(
      { prompt } as unknown as vscode.ChatRequest,
      { history: [], chatSessionContext: {
        chatSessionItem: { resource: vscode.Uri.parse(`relay:/${chatId}`), label: chatId },
        inputState: { groups: groups(agent) },
      } } as unknown as vscode.ChatContext,
      recordingStream(parts), token,
    );
    try {
      // The chat first runs a writable agent in auto mode, with auto-approve picked
      await ask('Fake Agent', 'hello', [], new vscode.CancellationTokenSource().token);
      // then switches to the read-only agent with the same toolbar, twice: once connected, the
      // read-only agent has modes the toolbar could set
      await ask('Guard', 'hello', [], new vscode.CancellationTokenSource().token);
      const parts: Part[] = [];
      // (a turn that waits for a permission answer would hang the suite: stopped after 30 s)
      const cts = new vscode.CancellationTokenSource();
      const guard = setTimeout(() => cts.cancel(), 30_000);
      await ask('Guard', `edit ${target}`, parts, cts.token);
      clearTimeout(guard);
      assert.strictEqual(fs.readFileSync(target, 'utf8'), ORIGINAL, 'the read-only agent changed nothing');
      assert.ok(!permissionChoices(parts).length, 'no permission prompt: refused, not asked or auto-approved');
      const chat = await waitFor(() => api.relayChats().find(c => c.id === chatId && c.turns.length === 3), 10_000, 'chat saved');
      assert.ok(chat.turns[2].response.includes('Edit rejected'), `the edit was refused: ${chat.turns[2].response}`);
      const mode = (api.activeConfigOptions() as Array<{ id: string; currentValue: string }> | null)?.find(o => o.id === 'mode')?.currentValue;
      assert.strictEqual(mode, 'readonly', 'the read-only agent stays in its cautious mode');
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  test('a read-only agent that answers with a plan: the plan is the turn\'s answer, plan mode is never left', async () => {
    const chatId = `plan-chat-${Date.now()}`;
    // (saved through the agent editor: the extension's own agent list is refreshed at once)
    const form: AgentForm = { name: 'Planner', description: '', icon: '', agent: 'Fake Agent', model: '', effort: '', mode: '', fallbacks: [], handoffs: [], knowledge: [],
      maxRounds: '', readOnly: 'true', isDefault: '', nativeSubagents: '', instructions: 'You plan.' };
    const saved = await api.agentEditor.save({ scope: 'project' }, form, 'project');
    assert.ok(typeof saved !== 'string', String(saved));
    const file = saved.file!;
    try {
      const parts: Part[] = [];
      // (a turn that waits for a permission answer instead would hang the suite: stopped after 30 s)
      const cts = new vscode.CancellationTokenSource();
      const guard = setTimeout(() => cts.cancel(), 30_000);
      const result = await api.relaySessionHandler(
        { prompt: 'plan and exit' } as unknown as vscode.ChatRequest,
        { history: [], chatSessionContext: {
          chatSessionItem: { resource: vscode.Uri.parse(`relay:/${chatId}`), label: chatId },
          inputState: { groups: [{ id: 'agent', name: 'Agent', items: [], selected: { id: 'Planner', name: 'Planner' } }] },
        } } as unknown as vscode.ChatContext,
        recordingStream(parts), cts.token,
      );
      clearTimeout(guard);
      const outcome = (result as { metadata?: { outcome?: { text: string; stopReason?: string } } } | undefined)?.metadata?.outcome;
      const shown = JSON.stringify(parts);
      assert.ok(shown.includes('PLAN: marker-7731'), 'the plan is shown in the chat');
      assert.ok(!shown.includes('LEFT PLAN MODE'), 'plan mode was never left');
      assert.strictEqual(outcome?.text, 'PLAN: marker-7731');
      assert.strictEqual(outcome?.stopReason, 'end_turn');
      const chat = await waitFor(() => api.relayChats().find(c => c.id === chatId && c.turns.length), 10_000, 'chat saved');
      assert.ok(chat.turns.at(-1)!.response.includes('PLAN: marker-7731'), 'the saved turn holds the plan');
      assert.ok(!chat.turns.at(-1)!.response.includes('LEFT PLAN MODE'));
      assert.strictEqual(chat.pendingPrompt, undefined, 'the saved turn is not cut off');
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  test('a Relay chat gets the Knowledge Pack its task matches without a #tag, once per session', async () => {
    const chatId = `knowledge-chat-${Date.now()}`;
    const knowledgeRoot = nodePath.join(nodePath.dirname(target), '.relay', 'knowledge');
    const packDir = nodePath.join(knowledgeRoot, 'hello-domain');
    const ask = async (prompt: string) => {
      const parts: Part[] = [];
      const result = await api.relaySessionHandler(
        { prompt } as unknown as vscode.ChatRequest,
        { history: [], chatSessionContext: {
          chatSessionItem: { resource: vscode.Uri.parse(`relay:/${chatId}`), label: chatId },
          inputState: { groups: [{ id: 'agent', name: 'Agent', items: [], selected: { id: 'Fake Agent', name: 'Fake Agent' } },
            { id: 'mode', name: 'Mode', items: [], selected: { id: 'auto', name: 'Auto' } },
            { id: 'thoroughness', name: 'Thoroughness', items: [], selected: { id: 'balanced', name: 'Balanced' } }] },
        } } as unknown as vscode.ChatContext,
        recordingStream(parts), new vscode.CancellationTokenSource().token,
      );
      const text = parts.filter(p => p.kind === 'markdown').map(p => typeof p.value === 'string' ? p.value : String(p.value?.value ?? '')).join('');
      return { result, text };
    };
    fs.mkdirSync(packDir, { recursive: true });
    try {
      fs.writeFileSync(nodePath.join(packDir, 'README.md'),
        '---\ntitle: Hello domain\ndescription: Sleep timing invariants for hello.py\nmin-effort: medium\n---\n\n# Hello domain\n');
      fs.writeFileSync(nodePath.join(packDir, 'conventions.md'),
        '# Conventions\n\nThe entry point is `hello.py:1`; its sleep is the timing invariant.\n');
      // (the task names `hello.py:5`, a code reference; its last paragraph names no file, so the fake agent only answers)
      const first = await ask('Why does `hello.py:5` sleep for two seconds?\n\nAnswer in one line.');
      assert.ok(!(first.result as { errorDetails?: unknown })?.errorDetails, 'the first turn ran');
      assert.ok(first.text.includes('_Knowledge: Hello domain (`code-ref`)_'), `the pack was matched with no #tag: ${first.text}`);
      assert.ok(!first.text.includes('#hello-domain'), 'nothing was pinned');
      // The same chat and session again: the pack is matched again, its text not re-sent (seenKnowledge)
      const second = await ask('Could `hello.py:6` print before the sleep?\n\nAnswer in one line.');
      assert.ok(!(second.result as { errorDetails?: unknown })?.errorDetails, 'the second turn ran');
      assert.ok(second.text.includes('_Knowledge: Hello domain (`code-ref`)_'), `matched in the second turn too: ${second.text}`);
      const chat = await waitFor(() => api.relayChats().find(c => c.id === chatId && c.turns.length === 2), 10_000, 'both turns saved');
      assert.strictEqual(chat.pendingPrompt, undefined, 'the second turn finished');
      assert.strictEqual(fs.readFileSync(target, 'utf8'), ORIGINAL, 'no file was edited');
    } finally {
      fs.rmSync(knowledgeRoot, { recursive: true, force: true });
    }
  });

  test('attachments: a pasted PNG and a #file reach the agent as ACP blocks; no follow-up buttons', async () => {
    const chatId = `attach-chat-${Date.now()}`;
    // 1x1 transparent PNG, as VS Code hands over a pasted screenshot (ChatReferenceBinaryData)
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    const pasted = { mimeType: 'image/png', data: () => Promise.resolve(new Uint8Array(png)) };
    const references = [
      { id: 'vscode.image', name: 'screenshot.png', value: pasted },
      { id: 'vscode.file', name: 'hello.py', value: vscode.Uri.file(target) },
    ];
    const parts: Part[] = [];
    const result = await api.relaySessionHandler(
      { prompt: 'what did I attach', references } as unknown as vscode.ChatRequest,
      { history: [], chatSessionContext: {
        chatSessionItem: { resource: vscode.Uri.parse(`relay:/${chatId}`), label: chatId },
        inputState: { groups: [{ id: 'agent', name: 'Agent', items: [], selected: { id: 'Fake Agent', name: 'Fake Agent' } }] },
      } } as unknown as vscode.ChatContext,
      recordingStream(parts), new vscode.CancellationTokenSource().token,
    );
    const text = (result as { metadata?: { outcome?: { text: string } } } | undefined)?.metadata?.outcome?.text ?? '';
    assert.ok(text.includes('You attached 2 (with a note)'), `two blocks and a note arrived: ${text}`);
    assert.ok(text.includes(`image image/png ${png.length} bytes`), 'the PNG arrived whole');
    const fileText = fs.readFileSync(target, 'utf8');
    assert.ok(text.includes(`${fileText.length} chars ${vscode.Uri.file(target).toString()}`), 'the file arrived as an embedded resource');
    // No "Send back to ..." / "Ask ... again" suggestions, live or saved
    assert.strictEqual((result as { metadata?: { followups?: unknown } }).metadata?.followups, undefined, 'no follow-ups returned');
    assert.ok(!parts.some(p => p.kind === 'button'), 'no buttons drawn');
    const chat = await waitFor(() => api.relayChats().find(c => c.id === chatId && c.turns.length), 10_000, 'chat saved');
    assert.strictEqual(chat.turns.at(-1)!.followups, undefined, 'no follow-ups saved');
  });

  test('a slice run: the turn\'s end verifies the acceptance items with a read-only verifier; one receipt, Markdown only after the reply, the slice line untouched', async function () {
    this.timeout(150_000);
    const ws = nodePath.dirname(target);
    const stamp = Date.now();
    const chatId = `slice-verify-${stamp}`;
    const milestoneDir = nodePath.join(ws, '.relay', 'milestones', `e2e-verify-${stamp}`);
    const specPath = `.relay/milestones/e2e-verify-${stamp}/01-verify.md`;
    const sliceLine = '- [ ] 01-verify.md — Verify (depends: none)';
    const reportsDir = nodePath.join(ws, '.relay', 'reports');
    const rulesFile = nodePath.join(ws, '.relay', 'rules.md');
    // (only what this test makes is removed: folders and files that existed before stay)
    const existed = (p: string) => fs.existsSync(p);
    const had = { milestones: existed(nodePath.join(ws, '.relay', 'milestones')), reports: existed(reportsDir), rules: existed(rulesFile) };
    const reportsBefore = new Set(had.reports ? fs.readdirSync(reportsDir) : []);
    const agentFiles: string[] = [];
    const seen: Array<Record<string, unknown>> = [];
    const sub = api.trace.onEvent(ev => seen.push(ev));
    const config = vscode.workspace.getConfiguration('relay');
    const agentsBefore = config.inspect<Record<string, unknown>>('agents')?.globalValue;
    try {
      // The verifier is planned on another model family than the builder's: the default
      // runners it may land on run the fake agent here (never a real runner in a test)
      for (const runner of ['Claude Code', 'Antigravity']) { await addFakeAgent(runner); }
      fs.mkdirSync(milestoneDir, { recursive: true });
      fs.writeFileSync(nodePath.join(milestoneDir, 'roadmap.md'), `---\ntitle: E2E verify\nmilestone: e2e-verify-${stamp}\n---\n\n${sliceLine}\n`);
      fs.writeFileSync(nodePath.join(ws, specPath), [
        '---', 'title: Verify', `milestone: e2e-verify-${stamp}`, 'slice: 01', '---', '', '## Summary', '', 'Make the delay longer.', '',
        '## Acceptance', '',
        '- [ ] The delay in hello.py is longer.',
        '- [ ] A second thing FAKE-NOT-MET.',
        '- [ ] A third thing FAKE-BAD-PATH.', '',
      ].join('\n'));
      // The project check the verifier runs first (from the project's rules, never from a model)
      if (!had.rules) { fs.writeFileSync(rulesFile, 'check-command: true\n'); }
      const roadmapBefore = fs.readFileSync(nodePath.join(milestoneDir, 'roadmap.md'));
      const blank = { description: '', icon: '', agent: 'Fake Agent', model: '', effort: '', mode: '', fallbacks: [], knowledge: [],
        maxRounds: '', isDefault: '', nativeSubagents: '', handoffs: [] };
      for (const form of [
        // (the verifier the engine uses by default: read-only)
        { ...blank, name: 'Reviewer', readOnly: 'true', instructions: 'You review.' },
        // (never connected before its turn: the chat offers Relay's own Permissions picker, set to
        // Auto-approve, which no longer applies once its runner (with modes of its own) connects)
        { ...blank, name: 'SliceBuilder', readOnly: '', instructions: 'You build.' },
      ] as AgentForm[]) {
        const saved = await api.agentEditor.save({ scope: 'project' }, form, 'project');
        assert.ok(typeof saved !== 'string', String(saved));
        agentFiles.push(saved.file!);
      }
      const ask = (agent: string, prompt: string, parts: Part[], token: vscode.CancellationToken) => api.relaySessionHandler(
        { prompt } as unknown as vscode.ChatRequest,
        { history: [], chatSessionContext: {
          chatSessionItem: { resource: vscode.Uri.parse(`relay:/${chatId}`), label: chatId },
          inputState: { groups: [{ id: 'agent', name: 'Agent', items: [], selected: { id: agent, name: agent } },
            { id: 'permissions', name: 'Permissions', items: [], selected: { id: 'auto', name: 'Auto-approve' } }] },
        } } as unknown as vscode.ChatContext,
        recordingStream(parts), token,
      );
      // A first turn makes the chat; it is then bound to the spec as Run Slice's binding does
      // (that binding lives in the extension's own module instance, out of a test's reach)
      await ask('Fake Agent', 'hello', [], new vscode.CancellationTokenSource().token);
      const chat = await waitFor(() => api.relayChats().find(c => c.id === chatId && c.turns.length === 1), 15_000, 'chat made');
      chat.spec = specPath;

      const parts: Part[] = [];
      const cts = new vscode.CancellationTokenSource();
      const guard = setTimeout(() => cts.cancel(), 120_000); // (a prompt left waiting would hang the suite)
      // The runner has modes of its own, so the stale Auto-approve pick must not let the check
      // run unasked: the user is asked (answered here with Run check)
      const asked: string[] = [];
      const window = vscode.window as unknown as { showWarningMessage: (...a: unknown[]) => Thenable<unknown> };
      const showWarning = window.showWarningMessage;
      window.showWarningMessage = async (...a: unknown[]) => {
        if (typeof a[0] === 'string' && a[0].includes('acceptance verification wants to run the project check')) { asked.push(a[0]); return 'Run check'; }
        return showWarning.apply(vscode.window, a);
      };
      try {
        await ask('SliceBuilder', `edit ${target}`, parts, cts.token);
      } finally {
        window.showWarningMessage = showWarning;
      }
      clearTimeout(guard);
      assert.strictEqual(asked.length, 1, 'the project check was asked for once, despite the Auto-approve pick made before the runner connected');
      assert.ok(!cts.token.isCancellationRequested, 'the turn finished on its own');
      assert.ok(fs.readFileSync(target, 'utf8').includes('sleep(10)'), 'the builder edited the file');

      // Only Markdown after the agent's reply: the verifier's turn is drawn nowhere
      const text = (p: Part) => (typeof p.value === 'string' ? p.value : String(p.value?.value ?? ''));
      const replyAt = parts.map(p => p.kind === 'markdown' && text(p).includes('Edited the file.')).lastIndexOf(true);
      assert.ok(replyAt >= 0, `the reply was drawn: ${parts.map(p => p.kind).join(' | ')}`);
      const after = parts.slice(replyAt + 1);
      assert.deepStrictEqual(after.filter(p => p.kind !== 'markdown').map(p => p.kind), [], 'nothing but Markdown after the reply');
      const shown = after.map(text).join('');
      assert.match(shown, /Verifying the slice's acceptance items/);
      const outcome = seen.filter(e => e.type === 'verify.result').map(e => `${e.outcome} (${e.check})`).join(', ');
      assert.match(shown, /Acceptance: 1 of 3 met, check passed/, `verify.result: ${outcome || 'none'}; shown: ${shown.replace(/\s+/g, ' ').slice(0, 600)}`);
      assert.ok(!shown.includes('Verified 3 acceptance items'), 'the verifier\'s reply is not in the chat');
      assert.ok(!JSON.stringify(parts).includes('-receipt-01-verify'), 'the receipt is written after the turn closed: never shown as an agent edit');

      // One receipt for the turn, with the results by item number
      const receipts = fs.readdirSync(reportsDir).filter(n => !reportsBefore.has(n) && n.includes('-receipt-01-verify'));
      assert.strictEqual(receipts.length, 1, `one receipt: ${receipts.join(', ')}`);
      const receipt = fs.readFileSync(nodePath.join(reportsDir, receipts[0]), 'utf8');
      assert.match(receipt, /^acceptance-met: 1$/m);
      assert.match(receipt, /^acceptance-total: 3$/m);
      const row = (n: number) => receipt.split('\n').find(l => l.startsWith(`| ${n} | `)) ?? '';
      assert.match(row(1), /\| met \|/);
      assert.match(row(2), /\| not-met \| claimed-not-met \|/, row(2));
      assert.match(row(3), /\| unknown \| evidence-outside \|/, row(3));
      assert.ok(!receipt.includes('FAKE-NOT-MET') && !receipt.includes('The delay in hello.py'), 'no item text in the receipt');

      // The verify turn is in the journal (the Run Theater), under this chat
      assert.ok(seen.some(e => e.type === 'turn.start' && e.kind === 'verify' && e.chatId === chatId), 'a verify turn');
      assert.ok(seen.some(e => e.type === 'verify.result' && e.spec === specPath && e.met === 1 && e.total === 3));
      // Nothing ticked the slice
      assert.ok(fs.readFileSync(nodePath.join(milestoneDir, 'roadmap.md')).equals(roadmapBefore), 'the milestone roadmap is byte for byte unchanged');
    } finally {
      sub.dispose();
      await config.update('agents', agentsBefore, vscode.ConfigurationTarget.Global);
      agentFiles.forEach(f => fs.rmSync(f, { force: true }));
      fs.rmSync(milestoneDir, { recursive: true, force: true });
      if (!had.milestones) { fs.rmSync(nodePath.join(ws, '.relay', 'milestones'), { recursive: true, force: true }); }
      if (!had.rules) { fs.rmSync(rulesFile, { force: true }); }
      if (fs.existsSync(reportsDir)) {
        for (const n of fs.readdirSync(reportsDir)) { if (!reportsBefore.has(n)) { fs.rmSync(nodePath.join(reportsDir, n), { force: true }); } }
        if (!had.reports) { fs.rmSync(reportsDir, { recursive: true, force: true }); }
      }
    }
  });

  test('the knowledge and run ledger commands are registered and safe without a target', async () => {
    const commands = await vscode.commands.getCommands(true);
    for (const id of ['relay.knowledge.pin', 'relay.knowledge.draftPack', 'relay.knowledge.ignoreModule', 'relay.ledger.openItem']) {
      assert.ok(commands.includes(id), `${id} is registered`);
    }
    await vscode.commands.executeCommand('relay.knowledge.ignoreModule', 'src/experimental');
    // (a file that does not exist: nothing opens, nothing throws)
    await vscode.commands.executeCommand('relay.ledger.openItem', '/nonexistent/safe-noop.md');
  });
});
