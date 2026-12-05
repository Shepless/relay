import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Item, Session, Turn } from '../../shared/contracts/journal';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';
import { script, waitFor } from './sessionsFixture';


suite('Sessions on the fake runner', function () {
  this.timeout(30000);
  let world: TestWorld;
  let runtime: Runtime;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const open = async (agentName = 'Coder'): Promise<Session> => value(await runtime.sessions.open({ agentName, runnerKind: 'generic', cwd: world.dir }));
  const send = (session: Session, text: string, source: Turn['source'] = 'user', from?: string) => value(runtime.sessions.send(session.id, { source, text, from }));
  const items = (session: Session): Item[] => runtime.journal.listItems(session.id);
  const state = (session: Session) => runtime.journal.getSession(session.id)?.state;

  setup(() => {
    world = new TestWorld();
    world.realAgentProcesses = true;
    runtime = world.open();
  });
  teardown(() => world.shutdown());

  test('a permission request for one of Relay\'s own tools is never a question for the owner: allowed at once, whatever the agent may do and however the tool is named', async () => {
    await world.shutdown();
    world = new TestWorld();
    world.permissions = 'auto';
    world.fakeArgs = ['--options', '--all-options'];
    world.settings = { Careful: { access: 'ask' }, Reviewer: { readOnly: true } };
    runtime = world.open();
    const shapes: { title: string; name?: string }[] = [{ title: 'relay: roadmap_status' }, { title: 'mcp__relay__roadmap_status' }, { title: 'Run mcp_relay_roadmap_status' }, { title: 'Roadmap Status', name: 'mcp__relay__roadmap_status' }];
    const cards = (session: Session) => items(session).filter((item) => item.kind === 'question');
    for (const agent of ['Coder', 'Careful', 'Reviewer']) {
      const session = await open(agent);
      for (const [n, shape] of shapes.entries()) {
        send(session, script({ permission: { id: `${agent}-${n}`, kind: 'other', ...shape } }, { say: ' ok' }));
        await runtime.sessions.settled(session.id);
        const card = cards(session).at(-1);
        assert.deepEqual([card?.payload.state, card?.payload.answer, card?.payload.automatic, card?.payload.relayTool], ['answered', 'allow', true, 'roadmap_status'], `${agent}: ${shape.title}`);
        assert.equal(items(session).at(-1)?.payload.text, 'permission: allow ok');
        assert.equal(runtime.journal.getSession(session.id)?.state, 'idle');
      }
      assert.equal(cards(session).length, shapes.length);
    }
    // Where the tool offers "for the rest of the chat", that is taken at every level, so it is not asked call after call
    const reviewer = await open('Reviewer');
    const offered = [{ optionId: 'once', name: 'Yes', kind: 'allow_once' }, { optionId: 'always', name: 'Yes, and don\'t ask again', kind: 'allow_always' }, { optionId: 'no', name: 'No', kind: 'reject_once' }];
    send(reviewer, script({ permission: { id: 'a', title: 'relay: roadmap_item', kind: 'other', options: offered } }, { say: ' ok' }));
    await runtime.sessions.settled(reviewer.id);
    assert.equal(cards(reviewer).at(-1)?.payload.answer, 'always');
    // (anything else a read-only agent asks is still allowed this once only)
    send(reviewer, script({ permission: { id: 'b', title: 'git diff', kind: 'execute', options: offered } }, { say: ' ok' }));
    await runtime.sessions.settled(reviewer.id);
    assert.deepEqual([cards(reviewer).at(-1)?.payload.answer, cards(reviewer).at(-1)?.payload.relayTool], ['once', undefined]);
    // Offered nothing that allows, it is withdrawn: still no card for the owner
    send(reviewer, script({ permission: { id: 'c', title: 'relay: roadmap_status', kind: 'other', options: [{ optionId: 'no', name: 'No', kind: 'reject_once' }] } }, { say: ' ok' }));
    await runtime.sessions.settled(reviewer.id);
    assert.deepEqual([cards(reviewer).at(-1)?.payload.state, cards(reviewer).at(-1)?.payload.automatic, cards(reviewer).at(-1)?.payload.refused], ['answered', true, 'no_way_to_allow']);
    assert.equal(items(reviewer).at(-1)?.payload.text, 'permission: cancelled ok');
    // Nothing was asked of the owner, by any of them
    assert.equal(world.events('question.asked').length, 0);
    assert.equal(world.events('question.allowed').filter((event) => event.reason === 'relay_tool').length, shapes.length * 3 + 1);
  });

  test('with automatic permissions, agents get on with it: automatic mode, requests allowed at once and recorded, nothing waits on the user', async () => {
    await world.shutdown();
    world = new TestWorld();
    world.permissions = 'auto';
    world.fakeArgs = ['--options', '--all-options'];
    world.settings = { Careful: { access: 'ask' } };
    runtime = world.open();
    const coder = await open('Coder');
    const modeOf = (session: Session) => ((runtime.journal.getSession(session.id)?.runner?.options ?? []) as { category: string; current: string }[]).find((option) => option.category === 'permission_mode')?.current;
    assert.equal(modeOf(coder), 'auto');
    // An agent set to ask is put in the mode that asks, and its requests reach the user
    const careful = await open('Careful');
    assert.equal(modeOf(careful), 'default');
    send(careful, script({ permission: { id: 'c', title: 'Edit a.ts', kind: 'edit' } }, { say: ' done' }));
    await waitFor('the card', () => items(careful).some((item) => item.kind === 'question' && item.payload.state === 'open'));
    assert.equal(runtime.journal.getSession(careful.id)?.state, 'needs_user');
    value(runtime.sessions.answer(careful.id, items(careful).find((item) => item.kind === 'question')?.itemId as string, { optionId: 'allow' }));
    await runtime.sessions.settled(careful.id);
    const asked = world.events('question.asked').length;
    assert.equal(asked, 1);
    // A tool that changes a file without asking (as real ones do): Relay asks instead, after the reply
    const repo = path.join(world.dir, 'asks');
    fs.mkdirSync(repo);
    for (const args of [['init', '-q'], ['config', 'user.email', 't@localhost'], ['config', 'user.name', 'T']]) {
      execFileSync('git', args, { cwd: repo });
    }
    fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'start'], { cwd: repo });
    const quiet = value(await runtime.sessions.open({ agentName: 'Careful', runnerKind: 'generic', cwd: repo }));
    const review = () => items(quiet).filter((item) => item.kind === 'question' && item.payload.changeReview).at(-1);
    send(quiet, script({ write: { path: 'a.txt', text: 'changed\n' } }, { say: 'done' }));
    await runtime.sessions.settled(quiet.id);
    assert.deepEqual([review()?.payload.title, review()?.payload.state, runtime.journal.getSession(quiet.id)?.state], ['Careful changed 1 file without asking: a.txt. Keep the change?', 'open', 'needs_user']);
    // Typing in the chat does not wave it through: only its own buttons settle it
    send(quiet, script({ say: 'ok' }));
    await runtime.sessions.settled(quiet.id);
    assert.equal(review()?.payload.state, 'open');
    // Undo puts the file back and tells the agent
    value(runtime.sessions.answer(quiet.id, review()?.itemId as string, { optionId: 'undo' }));
    await waitFor('the file to be put back', () => fs.existsSync(path.join(repo, 'a.txt')) && fs.readFileSync(path.join(repo, 'a.txt'), 'utf8') === 'original\n');
    await waitFor('the agent to be told', () => items(quiet).some((item) => item.kind === 'user_message' && String(item.payload.text).startsWith('The user undid the changes you made to: a.txt.')));
    await runtime.sessions.settled(quiet.id);
    // Keep makes the change the chat's new starting point: nothing is left to review
    send(quiet, script({ write: { path: 'a.txt', text: 'changed again\n' } }, { say: 'done' }));
    await runtime.sessions.settled(quiet.id);
    value(runtime.sessions.answer(quiet.id, review()?.itemId as string, { optionId: 'keep' }));
    await waitFor('nothing left to review', () => runtime.journal.getSession(quiet.id)?.state === 'idle');
    // (Keep moves the chat's starting point after the card is answered, file by file: asked until it has, not after a pause)
    let pending = await runtime.request('session.changes', { sessionId: quiet.id });
    for (const deadline = Date.now() + 20000; pending.ok && pending.value.files.length && Date.now() < deadline; ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      pending = await runtime.request('session.changes', { sessionId: quiet.id });
    }
    assert.deepEqual(pending.ok && pending.value.files, []);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'changed again\n');

    send(coder, script({ permission: { id: 'e', title: 'Edit a.ts' } }, { say: ' carried on' }));
    await runtime.sessions.settled(coder.id);
    const card = items(coder).find((item) => item.kind === 'question');
    assert.deepEqual([card?.payload.state, card?.payload.answer, card?.payload.automatic], ['answered', 'allow', true]);
    assert.equal(items(coder).at(-1)?.payload.text, 'permission: allow carried on');
    // (nothing more was asked than the one card of the agent that is set to ask)
    assert.equal(world.events('question.asked').length, 1);
    assert.deepEqual(world.events('question.allowed'), [{ sessionId: coder.id, questionId: card?.itemId as string, reason: 'automatic' }]);
    // A project's own commands are not asked about either
    assert.equal(runtime.consents.allowed('check:anything'), true);
  });

  test('a read-only agent: never the planning mode, edits refused at once, everything else let through, and any change it makes is flagged', async () => {
    const repo = path.join(world.dir, 'ws');
    fs.mkdirSync(repo);
    for (const args of [['init', '-q'], ['config', 'user.email', 't@localhost'], ['config', 'user.name', 'T']]) {
      execFileSync('git', args, { cwd: repo });
    }
    fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'start'], { cwd: repo });
    world.fakeArgs = ['--options', '--all-options'];
    world.settings = { Reviewer: { readOnly: true } };
    const reviewer = value(await runtime.sessions.open({ agentName: 'Reviewer', runnerKind: 'generic', cwd: repo }));
    // It is put in the mode that asks before acting, never in the planning mode, where
    // an agent writes a plan and waits for approval instead of doing what it was asked
    assert.equal(((runtime.journal.getSession(reviewer.id)?.runner?.options ?? []) as { category: string; current: string }[]).find((option) => option.category === 'permission_mode')?.current, 'default');
    assert.equal(runtime.journal.getSession(reviewer.id)?.runner?.readOnly, true);

    // Asking permission gets a refusal without the user being involved
    send(reviewer, script({ permission: { id: 'w', title: 'Edit a.txt' } }, { say: ' then looked only' }));
    await runtime.sessions.settled(reviewer.id);
    const card = items(reviewer).find((item) => item.kind === 'question');
    assert.deepEqual([card?.payload.state, card?.payload.answer, card?.payload.refused], ['answered', 'reject', 'read_only']);
    assert.equal(items(reviewer).at(-1)?.payload.text, 'permission: reject then looked only');
    assert.equal(world.events('question.asked').length, 0);
    assert.equal(items(reviewer).some((item) => item.payload.noticeKind === 'read_only_broken'), false);
    // Running a command, reading, or reporting back is let through without the user, and recorded
    for (const [id, title, kind] of [['x', 'git diff', 'execute'], ['r', 'report_done', 'other'], ['s', 'Search the code', undefined]] as const) {
      send(reviewer, script({ permission: { id, title, ...(kind ? { kind } : {}) } }, { say: ' ok' }));
      await runtime.sessions.settled(reviewer.id);
      const allowed = items(reviewer).filter((item) => item.kind === 'question').at(-1);
      assert.deepEqual([allowed?.payload.title, allowed?.payload.answer, allowed?.payload.automatic, allowed?.payload.refused], [title, 'allow', true, undefined]);
    }
    // An edit is refused whether the tool says its kind or only its title does
    send(reviewer, script({ permission: { id: 'k', title: 'Change the file', kind: 'edit' } }, { say: ' ok' }));
    await runtime.sessions.settled(reviewer.id);
    assert.equal(items(reviewer).filter((item) => item.kind === 'question').at(-1)?.payload.refused, 'read_only');
    assert.equal(world.events('question.asked').length, 0);

    // A runner that writes anyway (as real ones can) is caught by the files themselves
    const turn = send(reviewer, script({ write: { path: 'a.txt', text: 'changed by a reviewer\n' } }, { say: 'reviewed' }));
    await runtime.sessions.settled(reviewer.id);
    const flagged = items(reviewer).filter((item) => item.turnId === turn.id && (item.kind === 'notice' || item.kind === 'edits'));
    assert.deepEqual(
      flagged.map((item) => [item.kind, item.payload.noticeKind ?? null, item.payload.readOnlyBroken ?? null, item.payload.files]),
      [
        ['edits', null, true, [{ path: 'a.txt', status: 'modified', added: 1, removed: 1 }]],
        ['notice', 'read_only_broken', null, ['a.txt']],
      ],
    );
    assert.deepEqual(world.warnings('session.read_only_broken'), [{ sessionId: reviewer.id, turnId: turn.id, files: 1 }]);
    // ... and the change can be undone like any other
    const undone = await runtime.request('session.undo', { sessionId: reviewer.id, path: 'a.txt' });
    assert.equal(undone.ok, true);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'original\n');
  });

  test('a Reviewer set to read only while its chat is open has its next write refused, and its tool put in the mode that fits', async () => {
    world.fakeArgs = ['--options', '--all-options'];
    world.settings = { Reviewer: { access: 'auto' } };
    const reviewer = value(await runtime.sessions.open({ agentName: 'Reviewer', runnerKind: 'generic', cwd: world.dir }));
    send(reviewer, script({ permission: { id: 'w1', title: 'Edit a.txt', kind: 'edit' } }, { say: ' ok' }));
    await runtime.sessions.settled(reviewer.id);
    assert.equal(items(reviewer).filter((item) => item.kind === 'question').at(-1)?.payload.answer, 'allow');
    // The owner sets Reviewer to read only in Settings; the chat stays open
    world.settings = { Reviewer: { readOnly: true } };
    send(reviewer, script({ permission: { id: 'w2', title: 'Edit a.txt', kind: 'edit' } }, { say: ' ok' }));
    await runtime.sessions.settled(reviewer.id);
    const card = items(reviewer).filter((item) => item.kind === 'question').at(-1);
    assert.deepEqual([card?.payload.answer, card?.payload.refused], ['reject', 'read_only']);
    const runner = runtime.journal.getSession(reviewer.id)?.runner;
    assert.deepEqual([runner?.access, runner?.readOnly], ['read', true]);
    assert.equal(((runner?.options ?? []) as { category: string; current: string }[]).find((option) => option.category === 'permission_mode')?.current, 'default');
  });

  test('Relay\'s "ask first" and "chats done after" settings reach an engine already running, with no restart', async () => {
    world.permissions = 'ask';
    const session = await open();
    send(session, script({ permission: { id: 'p1', title: 'Edit a.txt', kind: 'edit' } }, { say: ' ok' }));
    await waitFor('the card', () => state(session) === 'needs_user');
    value(runtime.sessions.answer(session.id, items(session).find((item) => item.kind === 'question')!.itemId, { optionId: 'allow' }));
    await runtime.sessions.settled(session.id);
    world.permissions = 'auto';
    send(session, script({ permission: { id: 'p2', title: 'Edit a.txt', kind: 'edit' } }, { say: ' ok' }));
    await runtime.sessions.settled(session.id);
    const cards = items(session).filter((item) => item.kind === 'question');
    assert.deepEqual([cards.length, cards.at(-1)?.payload.answer, cards.at(-1)?.payload.automatic], [2, 'allow', true]);
    // A chat left untouched counts as done once the owner shortens the setting
    const yours = async () => ((await runtime.request('dashboard.get', {})) as { ok: true; value: { yourTurn: { sessionId: string }[] } }).value.yourTurn.map((work) => work.sessionId);
    world.time += 10 * 24 * 60 * 60 * 1000;
    assert.deepEqual(await yours(), [session.id]);
    world.chatsDoneAfterMs = 3 * 24 * 60 * 60 * 1000;
    assert.deepEqual(await yours(), []);
  });
});


suite('Sessions: a read-only chat with nothing to run on', function () {
  this.timeout(30000);
  let world: TestWorld;
  teardown(() => world.shutdown());

  test('the stop line points the owner at the model tiers in Global Settings, not the Agents page', async () => {
    world = new TestWorld();
    world.permissions = 'auto';
    world.settings = { Lead: { access: 'read' } };
    world.routeFor = () => ({ runner: 'Antigravity', runnerKind: 'antigravity', model: 'gemini-4-neon', why: 'on Antigravity', tag: 'on Antigravity' });
    fs.writeFileSync(path.join(world.dir, 'antigravity-settings.json'), JSON.stringify({ model: 'Gemini 4 Neon (Medium)', toolPermission: 'always-proceed' }));
    const runtime = world.open();
    const stopLine = async () => {
      assert.equal((await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir })).ok, false);
      const failed = runtime.journal.listSessions().filter((session) => session.agentName === 'Lead' && session.state === 'failed').at(-1);
      return String(runtime.journal.listItems(failed?.id ?? '').find((item) => item.payload.noticeKind === 'runner_start_failed')?.payload.text);
    };
    // (no option that can be held)
    world.nextRouteFor = () => undefined;
    const none = await stopLine();
    assert.match(none, /^Lead only reads here, and Antigravity cannot be kept read-only: .* Add a Claude Code or Codex model to Lead's tier in the model tiers \(Global Settings\), and send your message again\.$/);
    // (the one that can be held is out of usage)
    world.nextRouteFor = () => ({ runner: 'Claude Code', runnerKind: 'generic', model: 'opus', why: '', tag: '', sameTool: false, room: false });
    const full = await stopLine();
    assert.match(full, /is at its usage limit\. Send your message again once it has room, or add another Claude Code or Codex model to Lead's tier in the model tiers \(Global Settings\)\.$/);
    for (const line of [none, full]) {
      assert.doesNotMatch(line, /Settings › Agents|If its usage runs out/);
    }
  });
});
