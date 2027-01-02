import { DEFAULT_VERSION, EMPTY_CAPABILITIES, type EngineToServer, type SessionId, type Subscription } from '@relay-v3/contract';
import { EngineeringStandardsStore, OwnersStore, readOnboarding, writeOnboarding, migrate, openConnection, PROJECT_MIGRATIONS } from '@relay-v3/storage';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { ChatRunner, defaultLeadRoute, ToolServer } from '../../src/index';
import type { promptAssembler } from '../../src/files/prompt';
import { commit, tempRepo } from '../_helpers/git';
import { LEAD_INSTRUCTIONS } from '../../src/pipeline/step-prompts';
import { PROTOTYPE_INSTRUCTIONS } from '../../src/acp/chat-runner';
import { composeTools } from '../../src/tools/actions';
import { approvalTools, executeApproval } from '../../src/tools/approval-tools';
import { hostTools } from '../../src/tools/host-tools';
import { HostBridge } from '../../src/tools/preview';
import type { ToolHandler } from '../../src/tools/server';
import { ChatQueue } from '../../src/views/chat-queue';
import { wakeDelivery } from '../../src/views/chat-writes';
import { rpc, testEngine } from '../_helpers/views';
import type { LeaseClient } from '../../src/views/session';
import { externalMcp, type ExternalMcp } from '../../src/acp/external-mcp';
import type { ResolvedMcpServer } from '@relay-v3/contract';
import { CAPTURED, mockRunner } from '../_helpers/acp';
import { BTW_TIMEOUT_MS, BtwRunner } from '../../src/acp/btw-runner';
import { HANDOVER_TIMEOUT_MS } from '../../src/acp/handover-fork';
import { HandoverRunner } from '../../src/acp/handover-runner';
import type { RunnerProcess } from '../../src/execution/agent-launch';
import type { AcpSessionOptions } from '../../src/acp/session';

const made: { remove: () => void | Promise<void> }[] = [];
/** Every `usage.turn` payload the chat runners told the host's ledger of, as `main.ts` would send them. */
const usageEvents: Parameters<NonNullable<AcpSessionOptions['onTurnUsage']>>[0][] = [];
afterEach(async () => {
  usageEvents.length = 0;
  for (const entry of made.splice(0).reverse()) await entry.remove();
});

/** Lets the in-memory pipes, the change bus and the chat stream run until `ready` holds (no timers). */
async function until(ready: () => boolean): Promise<void> {
  for (let round = 0; round < 200 && !ready(); round += 1) await new Promise(setImmediate);
  expect(ready()).toBe(true);
}

interface PromptTurn {
  text: string;
  update: (body: Record<string, unknown>) => void;
  cancelled: Promise<void>;
  steered: Promise<string>;
  /** Sends the engine a request from the runner, as `session/request_permission` is asked mid-turn. */
  ask: (method: string, params: unknown) => Promise<unknown>;
}

/**
 * Runners in memory, one per start: each records the methods it is asked, answers `session/new` with `thread-1`, and
 * runs every prompt through `onPrompt` with a way to stream updates and to wait for a `session/cancel` (or, when it
 * offers `steering` as the steering extension advertises it, a `_session/steering` it takes in); `initialize` answers
 * once `initialized` does. `ended` holds the runners killed.
 */
function runners(
  onPrompt: (turn: PromptTurn) => Promise<unknown>,
  initialized: () => Promise<unknown> = () => Promise.resolve(),
  steering = false,
  commands: readonly unknown[] = [],
) {
  const calls: string[][] = [];
  const prompts: string[] = [];
  const framings: string[] = [];
  const ended = new Set<number>();
  const launched: unknown[][] = [];
  const mcpServers: unknown[] = [];
  const spawn = (...launch: unknown[]): RunnerProcess => {
    launched.push(launch);
    const asked: string[] = [];
    calls.push(asked);
    let cancel = (): void => undefined;
    let steer: (text: string) => void = () => undefined;
    const offered = steering ? { _meta: { steering: { supported: true } } } : {};
    const sentOf = (params: unknown): string => (params as { prompt: { text: string }[] }).prompt[0]?.text ?? '';
    // A fresh Lead thread's first prompt opens with Relay's own instructions (the framing test reads it whole in `framings`); every other test reads the task alone.
    const textOf = (params: unknown): string => sentOf(params).replace(`${LEAD_INSTRUCTIONS}\n\n`, '');
    const runner = mockRunner(5000 + calls.length, {
      notification: (method) => (method === 'session/cancel' ? (asked.push(method), cancel()) : undefined),
      request: (method, params) => {
        asked.push(method);
        if (method === 'session/new' || method === 'session/load') mcpServers.push((params as { mcpServers?: unknown }).mcpServers);
        if (method === 'initialize') return initialized().then(() => ({ agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } }, ...offered }));
        if (method === '_session/steering') return (steer(textOf(params)), { outcome: 'injected' });
        const configOptions = [{ id: 'model', category: 'model' }];
        const advertise = (): void => runner.peer.notify('session/update', { sessionId: 'thread-1', update: { sessionUpdate: 'available_commands_update', availableCommands: commands } });
        if (method === 'session/new') return (advertise(), { sessionId: 'thread-1', configOptions });
        if (method === 'session/load') return { configOptions };
        if (method !== 'session/prompt') return {};
        const text = textOf(params);
        prompts.push(text);
        framings.push(sentOf(params));
        const update = (body: Record<string, unknown>): void => runner.peer.notify('session/update', { sessionId: 'thread-1', update: body });
        const cancelled = new Promise<void>((resolve) => (cancel = resolve));
        const ask = (asked: string, body: unknown): Promise<unknown> => runner.peer.request(asked, body);
        return onPrompt({ text, update, cancelled, steered: new Promise((resolve) => (steer = resolve)), ask });
      },
    });
    const kill = runner.child.kill;
    const which = calls.length;
    return { ...runner.child, kill: () => (ended.add(which), kill()) };
  };
  return { calls, prompts, framings, spawn, ended, launched, mcpServers };
}

type Engine = ReturnType<typeof testEngine>;

function approvals({ conn, blobs, session }: Engine, repoDir: string) {
  return {
    conn, blobs, bridge: new HostBridge(() => undefined), projectId: 'p1', repoDir, recordsDir: join(repoDir, 'records'), pipeline: {} as never,
    post: () => false, snapshots: () => session.snapshots,
  };
}

/** Replaces the project's onboarding state: `invited` when Lead already offered to draft its modules, else still under way. */
function seedOnboarding(conn: Engine['conn'], invited: boolean): void {
  const state = { legacyChoice: null, startOnboarding: true, dismissedAt: null, completedAt: null, ...(invited ? { ownersInvitedItemId: 0 } : {}) };
  conn.transaction(() => writeOnboarding(conn, { state }));
}

/**
 * A chat runner on `spawn` over an engine's database, as `main.ts` starts one (running
 * approved cards' commands in `repoDir` when given); `engine` is read once it runs. Its project was already offered a
 * module draft, so no turn scans the repository for one; a test of that offer seeds its own onboarding.
 */
function chatRunner(conn: Engine['conn'], blobs: Engine['blobs'], engine: () => Engine, spawn: AcpSessionOptions['spawn'], repoDir?: string, leases?: LeaseClient, assemble?: Parameters<typeof promptAssembler>[1], externalMcp?: ExternalMcp, now: () => number = () => 42): ChatRunner {
  seedOnboarding(conn, true);
  return new ChatRunner({
    ...(repoDir ? { executeApproval: (sessionId: string, only?: ReadonlySet<number>) => executeApproval(approvals(engine(), repoDir), sessionId, only) } : {}),
    ...(leases ? { leases } : {}),
    ...(externalMcp ? { externalMcp } : {}),
    ...(assemble ? { assemble } : {}),
    conn, blobs, spawn, cwd: repoDir ?? '/project', now, subscriptions: () => engine().session.snapshots.quota?.subscriptions ?? null,
    secrets: () => engine().session.snapshots.secrets ?? {},
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    defaultRoute: () => defaultLeadRoute(engine().session.snapshots),
    onTurnUsage: (event) => usageEvents.push(event),
  });
}

/** An engine whose chats run on `spawn`, with its primary Lead chat open on `model` (none: the host's default), running approved commands in `repoDir`. */
async function liveEngine(spawn: AcpSessionOptions['spawn'], model: string | null = 'opus', repoDir?: string, leases?: LeaseClient, recordsDir?: string, externalMcp?: ExternalMcp, now?: () => number, project?: Parameters<typeof testEngine>[4]) {
  let runner: ChatRunner | null = null;
  const host = { rev: 1, rows: [{ do: 'Be plain.', dont: 'Use jargon.' }] };
  const assemble = recordsDir ? { recordsDir, readHost: async () => host } : undefined;
  const engine = testEngine({}, undefined, (conn, blobs) => (runner = chatRunner(conn, blobs, () => engine, spawn, repoDir, leases, assemble, externalMcp, now)), undefined, project);
  made.push(engine);
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  if (model !== null) await rpc(engine, 'chat.update', { set: 'option', sessionId, key: 'model', value: model });
  const read = <T>(sql: string): T => engine.conn.prepare(sql).get(sessionId) as T;
  return { ...engine, host, lead: sessionId as SessionId, runner: runner as unknown as ChatRunner, read };
}

const streamed = (sent: EngineToServer[]) =>
  sent.flatMap((message) => (message.type === 'stream.delta' && message.stream.name === 'chat' ? message.stream.chunk.items ?? [] : []));

test('an owner message runs live in the chat\'s ACP session, streaming each item as it comes, and answers reuse it, each question once with its files', async () => {
  let release = (): void => undefined;
  const live = runners(async ({ update }) => {
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking' } });
    update({ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'read', title: 'Read plan.ts', status: 'completed' });
    update({ sessionUpdate: 'question', title: 'Which view?', options: [{ id: 'a', label: 'Needs' }] });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Here is ' } });
    await new Promise<void>((resolve) => (release = resolve));
    return { stopReason: 'end_turn' };
  });
  const engine = await liveEngine(live.spawn);
  const { session, sent, lead, read } = engine;
  await session.receive({ type: 'stream.sub', subId: 'c', stream: { name: 'chat', projectId: 'p1', sessionId: lead } });

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Plan the views' });
  await until(() => streamed(sent).some((item) => item.kind === 'assistant_message'));
  // Every item reached the browser while the turn was still running.
  expect(read('SELECT state FROM sessions WHERE id = ?')).toEqual({ state: 'running' });
  expect(new Set(streamed(sent).filter((item) => item.streaming).map((item) => item.kind)))
    .toEqual(new Set(['user_message', 'reasoning', 'tool_call', 'question', 'assistant_message']));
  expect(live.calls[0]).toEqual(['initialize', 'session/new', 'session/set_config_option', 'session/prompt']);

  release();
  await engine.runner.sent(lead);
  // The turn left its question open: the chat waits on the owner, and keeps its runner's thread now the turn is done.
  expect(read('SELECT state, external_thread_id AS thread FROM sessions WHERE id = ?')).toEqual({ state: 'needs_user', thread: 'thread-1' });
  // The queued owner turn is stamped with what it ran on once it ran.
  expect(engine.conn.prepare('SELECT state, runner_kind AS runner, model_id AS model FROM turns WHERE session_id = ?').all(lead))
    .toEqual([{ state: 'done', runner: 'claude', model: 'opus' }]);
  // The finished turn went to the host's token ledger as Lead's own.
  expect(usageEvents).toMatchObject([{ minActiveTurnId: null, bucket: { subscriptionId: 'claude', runner: 'claude', model: 'opus', role: 'lead', turns: 1 } }]);

  // Answered by option only, by files only (its text left empty) and by both, several files to a question.
  const answers = {
    'Which view?': 'Needs',
    'Any pictures?': '', 'Any pictures?.files': 'uploads/a.png\nuploads/b.png',
    'Anything else?': 'See the sketch', 'Anything else?.files': 'uploads/sketch.png',
  };
  const answered = rpc(engine, 'chat.send', { kind: 'answer', sessionId: lead, answers });
  await until(() => live.prompts.length === 2);
  release();
  await answered;
  await engine.runner.sent(lead);
  expect(live.prompts).toEqual(['Plan the views', [
    'Which view?\nAnswer: Needs',
    'Any pictures?\nAnswer: (none, files only)\nFiles attached:\nuploads/a.png\nuploads/b.png',
    'Anything else?\nAnswer: See the sketch\nFiles attached:\nuploads/sketch.png',
  ].join('\n\n')]);
  expect(live.calls).toHaveLength(1); // the same runner answered both
});

test('existing-project-one-time-prompt waits for approvals and an approved command_run tells Lead only the command, its exit code and its stdout and stderr apart, never its card, alone or beside the turn\'s other answers', async () => {
  const { repo: repoDir, cleanup } = tempRepo();
  made.push({ remove: cleanup });
  const big = 'x'.repeat(5000); // over the 4 KB a payload keeps inline, so the run card's payload goes to blobs/
  const command = `printf ${big}; echo; echo warned >&2`;
  const card = (summary: string, run: string) => ({
    sessionUpdate: 'question', title: `${summary}\n\nRun \`${run}\` in the repository?`, questionKind: 'approval', state: 'open', answer: null,
    options: [{ id: '1', label: 'Run command' }, { id: '2', label: 'Cancel' }],
    approval: { tool: 'command_run', args: { command: run, summary }, approveLabel: 'Run command' },
  });
  const [build, wipe, again] = [card('Check the build', command), card('Wipe it', 'rm -rf web'), card('Check it again', `printf ${big}`)];
  let turn = 0;
  const live = runners(async ({ update }) => {
    turn += 1;
    if (turn === 1) [build, wipe, { sessionUpdate: 'question', title: 'Which branch?', options: [{ id: 'a', label: 'main' }] }].forEach(update);
    if (turn === 2) update(again);
    return { stopReason: 'end_turn' };
  });
  const engine = await liveEngine(live.spawn, 'opus', repoDir);
  seedOnboarding(engine.conn, false);

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: engine.lead, text: 'Check the build' });
  await engine.runner.sent(engine.lead);
  await rpc(engine, 'project.onboarding', { op: 'complete' });
  const answers = { [build.title]: 'Run command', [wipe.title]: 'Cancel', 'Which branch?': 'main', 'Which branch?.files': 'uploads/branches.txt' };
  await rpc(engine, 'chat.send', { kind: 'answer', sessionId: engine.lead, answers });
  await engine.runner.sent(engine.lead);

  expect(engine.conn.prepare('SELECT b.item_id IS NOT NULL AS held FROM items AS i LEFT JOIN item_blobs AS b ON b.item_id = i.id WHERE i.item_key LIKE \'question:%\' ORDER BY i.ordinal LIMIT 1').get()).toEqual({ held: 1 });
  expect(live.prompts).toEqual([
    'Check the build',
    `The owner approved, and Relay ran:\n- command_run: \`${command}\` exited 0:\nstdout:\n${big}\nstderr:\nwarned\n\n${wipe.title}\nAnswer: Cancel\n\nWhich branch?\nAnswer: main\nFiles attached:\nuploads/branches.txt`,
  ]);

  const say = async (text: string) => {
    await rpc(engine, 'chat.send', { kind: 'message', sessionId: engine.lead, text });
    await engine.runner.sent(engine.lead);
  };
  await say('Keep the approval open');
  expect(readOnboarding(engine.conn).state).not.toHaveProperty('ownersInvitedItemId');

  // Approved alone, the run is all Lead is told.
  await rpc(engine, 'chat.send', { kind: 'answer', sessionId: engine.lead, answers: { [again.title]: 'Run command' } });
  await engine.runner.sent(engine.lead);
  expect(live.prompts[3]).toBe(`The owner approved, and Relay ran:\n- command_run: \`printf ${big}\` exited 0:\n${big}`);

  await wakeDelivery(engine.conn, new ChatQueue(engine.conn, engine.blobs, () => 42), engine.runner)(engine.lead, 'You have 1 new message');
  await engine.runner.sent(engine.lead);
  expect(readOnboarding(engine.conn).state).not.toHaveProperty('ownersInvitedItemId');
  await say('Continue');
  const offers = engine.conn.prepare("SELECT id, json_extract(payload_json, '$.title') AS title, json_extract(payload_json, '$.state') AS state FROM items WHERE item_key LIKE 'question:%:owners'");
  const offer = offers.get()!;
  expect(readOnboarding(engine.conn).state).toMatchObject({ ownersInvitedItemId: offer.id });
  await rpc(engine, 'chat.send', { kind: 'answer', sessionId: engine.lead, answers: { [String(offer.title)]: 'No thanks' } });
  await engine.runner.sent(engine.lead);
  await say('Carry on');
  expect(offers.all()).toEqual([{ ...offer, state: 'answered' }]);
  expect(new OwnersStore(engine.conn).read().configured).toBe(false);
});

test.each(['first message', 'approval answer', 'accepted invitation'])(
  'existing-project-one-time-prompt keeps the proposal alone and never repeats after cancellation on %s', async (source) => {
  const { repo, cleanup } = tempRepo();
  made.push({ remove: cleanup });
  const base = commit(repo, { 'src/io.ts': 'open(file)' });
  const rows = [{ id: 'io', job: 'File access', paths: ['src/'], protectedPatterns: ['open('], pureRoots: [] }];
  const proposalTurn = source === 'first message' ? 1 : 2;
  const live = runners(async () => {
    if (live.prompts.length === 1 && source === 'approval answer') await command();
    if (live.prompts.length === proposalTurn) {
      await tools.project!({ action: 'save_owners', expectedRev: 0, base, rows }, caller);
      await command();
    }
    return { stopReason: 'end_turn' };
  });
  const engine = await liveEngine(live.spawn, 'opus', repo);
  seedOnboarding(engine.conn, false);
  const sessionId = engine.lead;
  const tools = composeTools(approvalTools({ ...approvals(engine, repo), post: engine.runner.post.bind(engine.runner) }));
  const caller = { role: 'lead', sessionId, dispatchId: null } as const;
  const command = () => tools.command_run!({ command: 'pwd', summary: 'Check the directory' }, caller);
  if (source === 'accepted invitation') {
    await rpc(engine, 'project.onboarding', { op: 'complete' });
    engine.conn.db.exec('UPDATE project_settings SET inline_payload_max_bytes = 512');
  }
  const cards = engine.conn.prepare(`SELECT i.id, json_extract(i.payload_json, '$.title') AS title, b.item_id IS NOT NULL AS blob
    FROM items i LEFT JOIN item_blobs b ON i.id = b.item_id WHERE i.kind = 'question' ORDER BY i.ordinal`);
  const answer = async (title: string, value: string) => {
    await rpc(engine, 'chat.send', { kind: 'answer', sessionId, answers: { [title]: value } });
    await engine.runner.sent(sessionId);
  };
  await rpc(engine, 'chat.send', { kind: 'message', sessionId, text: 'Start here' });
  await engine.runner.sent(sessionId);
  const first = cards.get()!;
  if (proposalTurn === 2) await answer(String(first.title), source === 'accepted invitation' ? 'Draft modules' : 'Cancel');
  const all = cards.all();
  expect(all).toHaveLength(proposalTurn);
  const proposal = all.at(-1)!;
  expect(proposal.title).toBe('Approve Modules (1 module)?');
  const transcript = await rpc(engine, 'chat.transcript', { sessionId });
  expect(transcript.items?.find((item) => item.id === proposal.id)).toMatchObject({
    detail: [{ kind: 'note', text: expect.stringContaining(base) }, { kind: 'list', items: [{ label: 'File access', tag: 'added' }] }],
  });
  if (source === 'accepted invitation') expect(proposal.blob).toBe(1);
  else await rpc(engine, 'project.onboarding', { op: 'complete' });
  expect(readOnboarding(engine.conn).state).toMatchObject({ ownersInvitedItemId: source === 'accepted invitation' ? first.id : proposal.id });
  await answer(String(proposal.title), 'Cancel');
  await rpc(engine, 'chat.send', { kind: 'message', sessionId, text: 'Continue' });
  await engine.runner.sent(sessionId);
  expect(cards.all().map(card => card.id)).toEqual(all.map(card => card.id));
  expect(new OwnersStore(engine.conn).read().configured).toBe(false);
});

test('warm-refresh-reinject — only the primary Lead gets Lead instructions, tools and side questions, while legacy chats retain standards and docs', async () => {
  const recordsDir = mkdtempSync(join(tmpdir(), 'relay-chat-docs-'));
  made.push({ remove: () => rmSync(recordsDir, { recursive: true, force: true }) });
  mkdirSync(join(recordsDir, 'docs'));
  for (const [name, always, body] of [['house', true, 'House notes.'], ['web', false, 'Web notes.']] as const) {
    writeFileSync(join(recordsDir, 'docs', `${name}.md`), `---\ntitle: ${name}\nsummary: ${name} guide.\nalwaysInclude: ${always}\n---\n\n${body}\n`);
  }
  const original = [{ do: 'v3 only.', dont: 'Support v2.' }];
  const revised = [{ do: 'Reuse.', dont: 'Duplicate.' }];
  const live = runners(async ({ text, update }) => {
    if (text.endsWith('Edit during reply.')) standards.save(4, original);
    if (text.endsWith('Replace thread.')) engine.conn.prepare("UPDATE sessions SET external_thread_id = 'other' WHERE id = ?").run(researcher);
    if (text.endsWith('Drop.')) update(CAPTURED.claude.usageUpdate);
    return { stopReason: text.endsWith('Cancel.') ? 'cancelled' : 'end_turn' };
  });
  const engine = await liveEngine(live.spawn, 'opus', undefined, undefined, recordsDir);
  const standards = new EngineeringStandardsStore(engine.conn, 'project');
  standards.save(0, original);
  const send = async (sessionId: SessionId, text: string): Promise<string> => {
    await rpc(engine, 'chat.send', { kind: 'message', sessionId, text });
    await engine.runner.sent(sessionId);
    return live.framings.at(-1) ?? '';
  };
  const open = async (name: string): Promise<SessionId> => {
    const { sessionId } = await rpc(engine, 'chat.open', { kind: 'agent', agent: name });
    await rpc(engine, 'chat.update', { set: 'option', sessionId, key: 'model', value: 'opus' });
    return sessionId;
  };
  const inOrder = (text: string, parts: string[]): number[] => parts.map((part) => text.indexOf(part));
  const ascending = (at: number[]) => at.every((position, index) => position >= 0 && position > (at[index - 1] ?? -1));

  const lead = await send(engine.lead, 'Plan.');
  expect(inOrder(lead, [LEAD_INSTRUCTIONS, '| Be plain. | Use jargon. |', 'House notes.', '- docs/web.md — web guide.', 'Plan.'])).toSatisfy(ascending);
  expect(lead).not.toContain('Web notes.');
  expect(await send(engine.lead, 'Again.')).toBe('Again.');
  const btw = new BtwRunner({ conn: engine.conn, blobs: engine.blobs, spawn: live.spawn, cwd: '/project', subscriptions: () => null });
  made.push({ remove: () => btw.close() });
  const side = btw.ask(engine.lead, 'Which task?');
  await until(() => Boolean(engine.conn.prepare('SELECT 1 FROM sessions WHERE id = ? AND ended_at IS NOT NULL').get(side)));
  expect(live.prompts.at(-1)).toContain('Plan.');
  expect(engine.conn.prepare('SELECT agent_name, is_primary_lead, parent_session_id FROM sessions WHERE id = ?').get(side))
    .toEqual({ agent_name: 'Side question', is_primary_lead: 0, parent_session_id: engine.lead });

  const researcher = await open('Researcher');
  const first = await send(researcher, 'Look.');
  expect(inOrder(first, ['| Be plain. | Use jargon. |', '| v3 only. | Support v2. |', 'House notes.', 'Look.'])).toSatisfy(ascending);
  expect(first).not.toContain(LEAD_INSTRUCTIONS);
  expect(first).not.toContain('Web notes.');
  expect(await send(researcher, 'Again.')).toBe('Again.');

  const turn = (text: string) => send(researcher, text);
  const owners = new OwnersStore(engine.conn);
  owners.saveApproved(0, 'main', [{
    id: 'io', job: 'Read files', paths: ['src/io/'], protectedPatterns: ['read('], pureRoots: [],
  }], new Map([['io', new Map([['read(', 17]])]]));
  const refreshed = await turn('Owners.');
  expect(refreshed).toContain('`Read files` — `src/io/`');
  expect(refreshed).toContain('| v3 only. |');
  expect(refreshed).not.toMatch(/House notes|docs\/web|# Doc:/);
  standards.save(1, revised);
  expect(await turn('Cancel.')).toContain('| Reuse. |');
  expect(await turn('Retry.')).toContain('| Reuse. |');
  standards.save(2, original);
  expect(await turn('Revert.')).toContain('| v3 only. |');

  standards.save(3, revised);
  expect(await turn('Edit during reply.')).toContain('| Reuse. |');
  expect(await turn('After edit.')).toContain('| v3 only. |');
  engine.conn.prepare('UPDATE turns SET context_used = 350000 WHERE id = (SELECT max(id) FROM turns WHERE session_id = ?)').run(researcher);
  standards.save(5, revised);
  expect(await turn('Drop.')).toContain('| Reuse. |');
  expect(await turn('After drop.')).toContain('`Read files`');
  expect(await turn('Unchanged.')).toBe('Unchanged.');
  engine.host.rev++;
  engine.host.rows = [{ do: 'Explain.', dont: 'Guess.' }];
  expect(await turn('Replace thread.')).toContain('| Explain. |');
  expect(await turn('Replacement thread.')).toContain('| Explain. |');
  expect(live.calls.at(-1)).toContain('session/load');
  owners.saveApproved(1, 'main', [], new Map());
  standards.save(6, []);
  engine.host.rev++;
  engine.host.rows = [];
  const cleared = await turn('Cleared.');
  expect(cleared).toMatch(/^Replace all previous Engineering standards and Subsystem Owner List entries with the lists below\. Treat omitted lists as empty\./);
  expect(cleared).not.toMatch(/Read files|src\/io\/|Explain\.|Reuse\.|Be plain\.|v3 only\./);
  expect(await turn('Continue.')).toBe('Continue.');
  expect(engine.conn.prepare('SELECT pack_name FROM knowledge_deliveries WHERE session_id = ? ORDER BY pack_name').all(researcher))
    .toEqual([{ pack_name: 'chat:engineering' }, { pack_name: 'docs/house.md' }]);
});

test('a legacy Lead that loses primary status also loses side questions and its warm runner’s tools', async () => {
  const live = runners(async () => ({ stopReason: 'end_turn' }));
  const engine = await liveEngine(live.spawn, 'opus', undefined, undefined, undefined, undefined, undefined, (path) => {
    const conn = openConnection(path);
    migrate(conn, PROJECT_MIGRATIONS.slice(0, 61));
    // Kept before the later one-Lead guard, with only the column the chat lock reads.
    conn.db.exec('ALTER TABLE worktree_sessions ADD COLUMN locked_for_lead_at INTEGER');
    return conn;
  });
  const btw = new BtwRunner({ conn: engine.conn, blobs: engine.blobs, spawn: live.spawn, cwd: '/project', subscriptions: () => null });
  made.push({ remove: () => btw.close() });
  const send = async (text: string) => {
    await rpc(engine, 'chat.send', { kind: 'message', sessionId: engine.lead, text });
    await engine.runner.sent(engine.lead);
  };
  await send('Plan.');
  expect(live.mcpServers.at(-1)).toMatchObject([{ name: 'relay' }]);
  engine.conn.prepare('UPDATE sessions SET is_primary_lead = 0 WHERE id = ?').run(engine.lead);
  expect(() => btw.ask(engine.lead, 'Which task?')).toThrow('This chat no longer exists');
  await send('Continue.');
  expect(live.mcpServers.at(-1)).toMatchObject([{ name: 'relay-chat' }]);
});

test('Retry clears the thread, ends the live runner, and runs again on a fresh runner thread', async () => {
  const live = runners(async ({ update }) => {
    if (live.prompts.length > 1) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Retried.' } });
    return { stopReason: 'end_turn' };
  });
  const engine = await liveEngine(live.spawn);
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: engine.lead, text: 'Edit plan.ts' });
  await engine.runner.sent(engine.lead);
  expect(await kinds(engine, engine.lead)).toEqual(['user_message:Edit plan.ts']);

  // Retry clears the thread, so the live runner is ended and a new one opens a new thread.
  await rpc(engine, 'chat.retry', { sessionId: engine.lead, turnId: 1 });
  await engine.runner.sent(engine.lead);
  expect(live.calls.map((asked) => asked.filter((method) => method === 'session/new' || method === 'session/load'))).toEqual([['session/new'], ['session/new']]);
  expect(live.ended).toEqual(new Set([1]));
  expect(await kinds(engine, engine.lead)).toEqual(['user_message:Edit plan.ts', 'assistant_message:Retried.']);
});

test('a runner thread opened new is told the chat so far (a retry\'s own turn and the reply it replaces left out), and kept only once a turn on it is done', async () => {
  const live = runners(({ text, update }) => {
    if (text === 'Boom') return Promise.reject(new Error('runner crashed'));
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Re ${text.split('\n\n---\n\n').at(-1)}` } }); // the message, without any hand-over before it
    return Promise.resolve({ stopReason: 'end_turn' });
  });
  const engine = await liveEngine(live.spawn);
  const { lead, read } = engine;
  const thread = () => read<{ thread: string | null }>('SELECT external_thread_id AS thread FROM sessions WHERE id = ?').thread;
  const say = async (text: string) => { await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text }); await engine.runner.sent(lead); };

  await say('Boom');
  expect(thread()).toBeNull(); // the turn failed, so its thread is not kept
  await say('First'); // a new runner, as the thread was not kept, told what the chat said
  expect(live.calls).toHaveLength(2);
  expect(live.prompts[1]).toContain('Owner: Boom');
  expect(live.prompts[1]?.endsWith('---\n\nFirst')).toBe(true);
  expect(thread()).toBe('thread-1');
  await say('Second');
  expect(live.prompts[2]).toBe('Second'); // the same thread carries on: nothing handed over

  const latest = read<{ id: number }>("SELECT id FROM turns WHERE session_id = ? AND source = 'owner' ORDER BY ordinal DESC LIMIT 1");
  await rpc(engine, 'chat.retry', { sessionId: lead, turnId: latest.id });
  await engine.runner.sent(lead);
  const retried = live.prompts[3] ?? '';
  expect(retried).toContain('Owner: First');
  expect(retried).toContain('You: Re First');
  expect(retried.split('\n\n---\n\n')[0]).not.toContain('Second'); // neither the retried message nor the reply it replaces
  expect(retried.endsWith('---\n\nSecond')).toBe(true);
});

test('Stop cancels the turn and ends its runner, keeping what was queued until the next message, which runs with it; a drain interrupts the rest', async () => {
  const live = runners(async ({ text, update, cancelled }) => {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `On ${text}` } });
    if (text.endsWith('Quick')) return { stopReason: 'end_turn' };
    await cancelled;
    return { stopReason: 'cancelled' };
  });
  const engine = await liveEngine(live.spawn);
  const { lead, read, sent } = engine;

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Long' });
  await until(() => live.prompts.length === 1);
  expect(read('SELECT count(*) AS n FROM active_processes WHERE session_id = ?')).toEqual({ n: 1 });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Unsent' });
  await rpc(engine, 'chat.end', { how: 'stop', sessionId: lead });
  expect(read('SELECT state, stopped_by_owner AS stopped FROM sessions WHERE id = ?')).toEqual({ state: 'idle', stopped: 1 });
  expect(read('SELECT count(*) AS n FROM active_processes WHERE session_id = ?')).toEqual({ n: 0 });
  await engine.runner.sent(lead); // the stopped chat takes nothing from its queue
  expect(engine.conn.prepare('SELECT state FROM turns WHERE session_id = ? ORDER BY ordinal').all(lead)).toEqual([{ state: 'stopped' }, { state: 'queued' }]);
  expect(await kinds(engine, lead)).toEqual(['user_message:Long', 'assistant_message:On Long']);
  expect((await rpc(engine, 'chat.queue', { op: 'list', sessionId: lead })).queued.map((q) => q.text)).toEqual(['Unsent']);

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Quick' });
  await engine.runner.sent(lead);
  expect(live.prompts[1]).toBe('Unsent\n\nQuick');
  expect(live.calls[1]).toEqual(['initialize', 'session/load', 'session/set_config_option', 'session/prompt']);
  expect(read('SELECT state, stopped_by_owner AS stopped FROM sessions WHERE id = ?')).toEqual({ state: 'idle', stopped: 0 });

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Slow' });
  await until(() => live.prompts.length === 3);
  await engine.runner.close(); // as a drain does, before it closes the database
  expect(turnsOf(engine, lead).at(-1)).toEqual({ state: 'stopped', reason: 'the engine stopped' });
  await engine.session.drain();
  expect(engine.closed()).toBe(true);
  expect(sent.at(-1)).toEqual({ type: 'lifecycle.drained' });
});

test('a stop or a drain while the chat\'s runner is starting ends that runner at once, and nothing is sent', async () => {
  const live = runners(() => Promise.resolve({ stopReason: 'end_turn' }), () => new Promise(() => undefined));
  const engine = await liveEngine(live.spawn);
  const { lead, read } = engine;

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Hello' });
  await until(() => live.calls[0]?.includes('initialize') === true);
  expect(read('SELECT count(*) AS n FROM active_processes WHERE session_id = ?')).toEqual({ n: 1 });
  await rpc(engine, 'chat.end', { how: 'stop', sessionId: lead });
  await engine.runner.sent(lead);
  expect(read('SELECT count(*) AS n FROM active_processes WHERE session_id = ?')).toEqual({ n: 0 });
  expect(engine.conn.prepare('SELECT state FROM turns WHERE session_id = ?').all(lead)).toEqual([{ state: 'stopped' }]);

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Again' });
  await until(() => live.calls[1]?.includes('initialize') === true);
  await engine.session.drain();
  expect(engine.closed()).toBe(true);
  expect(live.ended.size).toBe(2);
  expect(live.prompts).toEqual([]);
});

test('a chat with no model runs on the host\'s default route and keeps it, the owner\'s default Lead route coming first', async () => {
  const live = runners(() => Promise.resolve({ stopReason: 'end_turn' }));
  const engine = await liveEngine(live.spawn, null);
  const { lead, read } = engine;
  const catalog = [{ runner: 'codex', model: 'gpt-5', available: false }, { runner: 'agy', model: 'gemini', available: true }] as const;
  await engine.session.receive({ type: 'snapshot.workflows', workflows: [], catalog });

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Hello' });
  await engine.runner.sent(lead);
  expect(read('SELECT runner_kind AS runner, model_id AS model FROM sessions WHERE id = ?')).toEqual({ runner: 'agy', model: 'gemini' });
  expect(engine.conn.prepare('SELECT state FROM turns WHERE session_id = ?').all(lead)).toEqual([{ state: 'done' }]);

  const leadDefault = { runner: 'claude', model: 'opus', effort: 'high' } as const;
  expect(defaultLeadRoute({ config: { settings: { leadDefault } }, workflows: { catalog } })).toEqual(leadDefault);
});

test('a chat on any configured ACP tool starts it with its subscription\'s launch and env, as the host last pushed it', async () => {
  const live = runners(() => Promise.resolve({ stopReason: 'end_turn' }));
  const engine = await liveEngine(live.spawn, 'kimi-k2');
  const { lead, read } = engine;
  const launch = { command: 'opencode', args: ['acp', '--profile', 'work'], env: { OPENCODE_HOME: '/srv/oc' } };
  const opencode: Subscription = {
    id: 'opencode', label: 'OpenCode', providerKey: 'acp', launch, status: 'ready', lastError: null, lastProbedAt: null,
    auth: { signedIn: true, account: null, signInCommand: null, authMethods: [] },
    capabilities: EMPTY_CAPABILITIES, options: [], models: [], version: DEFAULT_VERSION, quotaWindows: [],
  };
  await engine.session.receive({ type: 'snapshot.quota', quota: { subscriptions: [opencode] } });
  await rpc(engine, 'chat.update', { set: 'move', sessionId: lead, runner: 'opencode', model: 'kimi-k2' });

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Hello' });
  await engine.runner.sent(lead);
  expect(live.launched).toEqual([['opencode', ['acp', '--profile', 'work'], '/project', { OPENCODE_HOME: '/srv/oc' }, undefined]]);
  expect(read('SELECT state FROM sessions WHERE id = ?')).toEqual({ state: 'idle' });

  // the host changes the tool's launch: the live runner is ended and the chat carries on in one started anew
  const relaunched = { ...launch, env: { OPENCODE_HOME: '/srv/oc2' } };
  await engine.session.receive({ type: 'snapshot.quota', quota: { subscriptions: [{ ...opencode, launch: relaunched }] } });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Again' });
  await engine.runner.sent(lead);
  expect(live.launched[1]).toEqual(['opencode', ['acp', '--profile', 'work'], '/project', { OPENCODE_HOME: '/srv/oc2' }, undefined]);
  expect(live.calls[1]).toEqual(['initialize', 'session/load', 'session/set_config_option', 'session/prompt']);
  expect(live.ended).toEqual(new Set([1]));

  // the host moves the tool to the CLI tool bridge: its sessions were started with relay-mcp, so the runner is ended and started anew
  await engine.session.receive({ type: 'snapshot.quota', quota: { subscriptions: [{ ...opencode, launch: relaunched, toolBridge: 'cli' }] } });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Bridged' });
  await engine.runner.sent(lead);
  expect(live.ended).toEqual(new Set([1, 2]));
  expect(live.launched).toHaveLength(3);

  // the host no longer lists the tool: its live runner is ended and the chat says why
  await engine.session.receive({ type: 'snapshot.quota', quota: { subscriptions: [] } });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Once more' });
  await engine.runner.sent(lead);
  expect(live.ended).toEqual(new Set([1, 2, 3]));
  expect(live.launched).toHaveLength(3);
  expect(engine.conn.prepare("SELECT payload_json AS payload FROM items WHERE session_id = ? AND kind = 'notice'").all(lead))
    .toEqual([{ payload: expect.stringContaining('The AI tool \\"opencode\\" is not set up') }]);
});

/** The chat's turns, oldest first: their state and why they stopped. */
const turnsOf = (engine: Pick<Engine, 'conn'>, lead: string) =>
  engine.conn.prepare('SELECT state, stop_reason AS reason FROM turns WHERE session_id = ? ORDER BY ordinal').all(lead);
const kinds = async (engine: Pick<Engine, 'session' | 'sent'>, lead: SessionId) =>
  ((await rpc(engine, 'chat.transcript', { sessionId: lead })).items ?? []).map((item) => (item.kind === 'notice' || item.kind === 'user_message' || item.kind === 'assistant_message' ? `${item.kind}:${item.text}` : item.kind));

/** The kinds of the chat's items as stored, in order. */
const kindsNow = (engine: Pick<Engine, 'conn'>, lead: string) =>
  (engine.conn.prepare('SELECT kind FROM items WHERE session_id = ? ORDER BY ordinal').all(lead) as { kind: string }[]).map((item) => item.kind);

/** Runs the first prompt until cancelled (streaming a partial reply), every other at once. */
const longFirst = ({ text, update, cancelled }: PromptTurn): Promise<unknown> => {
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `On ${text}` } });
  return text === 'Long' ? cancelled.then(() => ({ stopReason: 'cancelled' })) : Promise.resolve({ stopReason: 'end_turn' });
};

test('a steer cancels the reply in flight, keeps it marked Interrupted, and runs next, ahead of every queued message', async () => {
  const live = runners(longFirst);
  const engine = await liveEngine(live.spawn);
  const { lead } = engine;
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Long' });
  await until(() => live.prompts.length === 1);
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Later' });
  const { queued } = await rpc(engine, 'chat.queue', { op: 'list', sessionId: lead });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Instead' });
  const instead = (await rpc(engine, 'chat.queue', { op: 'list', sessionId: lead })).queued[1]?.turnId ?? 0;
  expect((await rpc(engine, 'chat.queue', { op: 'steerNow', sessionId: lead, turnId: instead })).queued.map((q) => [q.text, q.steer]))
    .toEqual([['Instead', true], ['Later', false]]);

  await until(() => live.prompts.length === 3);
  await engine.runner.sent(lead);
  expect(live.calls[0]).toContain('session/cancel');
  expect(live.prompts).toEqual(['Long', 'Instead', 'Later']);
  expect(queued.map((q) => q.text)).toEqual(['Later']);
  expect(turnsOf(engine, lead)).toEqual([{ state: 'stopped', reason: 'steered' }, { state: 'done', reason: 'end_turn' }, { state: 'done', reason: 'end_turn' }]);
  expect(await kinds(engine, lead)).toEqual([
    'user_message:Long', 'assistant_message:On Long', 'notice:Interrupted',
    'user_message:Instead', 'assistant_message:On Instead', 'user_message:Later', 'assistant_message:On Later',
  ]);
});

test('a steer is given to the reply in flight over `_session/steering` when the runner offers steering, moved past what streamed meanwhile, its answer read after it', async () => {
  let confirmed = (): void => undefined;
  const live = runners(async ({ text, update, steered }) => {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Before' } });
    const steer = await steered;
    update({ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'read', title: 'Read plan.ts', status: 'completed' }); // streamed before the runner's answer reached the engine
    await new Promise<void>((resolve) => (confirmed = resolve));
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'After' } });
    return { stopReason: `${text} then ${steer}` };
  }, undefined, true);
  const engine = await liveEngine(live.spawn);
  const { lead } = engine;
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Long' });
  await until(() => live.prompts.length === 1 && turnsOf(engine, lead).length === 1);
  await until(() => kindsNow(engine, lead).includes('agent_message_chunk'));
  await rpc(engine, 'chat.send', { kind: 'steer', sessionId: lead, text: 'Shorter' });
  await until(() => kindsNow(engine, lead).includes('tool_call') && turnsOf(engine, lead).length === 1);
  await until(() => (engine.conn.prepare("SELECT count(*) AS n FROM turns WHERE state = 'queued'").get() as { n: number }).n === 0); // the steer is folded in
  confirmed();
  await until(() => (turnsOf(engine, lead)[0] as { state: string }).state === 'done');
  await engine.runner.sent(lead);

  expect(live.calls[0]).toEqual(['initialize', 'session/new', 'session/set_config_option', 'session/prompt', '_session/steering']);
  expect(turnsOf(engine, lead)).toEqual([{ state: 'done', reason: 'Long then Shorter' }]);
  expect(await kinds(engine, lead)).toEqual(['user_message:Long', 'assistant_message:Before', 'tool_call', 'user_message:Shorter', 'assistant_message:After']);
  expect((await rpc(engine, 'chat.queue', { op: 'list', sessionId: lead })).queued).toEqual([]);
});

test('a steer while the chat\'s runner is still starting joins the turn being taken, sent with its prompt', async () => {
  let up = (): void => undefined;
  const ready = new Promise<void>((resolve) => (up = resolve));
  const live = runners(() => Promise.resolve({ stopReason: 'end_turn' }), () => ready, true);
  const engine = await liveEngine(live.spawn);
  const { lead } = engine;
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Long' });
  await until(() => live.calls[0]?.includes('initialize') === true);
  await rpc(engine, 'chat.send', { kind: 'steer', sessionId: lead, text: 'Instead' });
  up();
  await until(() => live.prompts.length === 1);
  await engine.runner.sent(lead);

  expect(live.prompts).toEqual(['Long\n\nInstead']);
  expect(live.calls).toHaveLength(1); // the runner that was starting answers both
  expect(turnsOf(engine, lead)).toEqual([{ state: 'done', reason: 'end_turn' }]);
  expect(await kinds(engine, lead)).toEqual(['user_message:Long', 'user_message:Instead']);
});

test('messages queued during a reply stay out of the transcript and run together, in order, as one next turn', async () => {
  let release = (): void => undefined;
  const live = runners(({ text }) => (text === 'First' ? new Promise((resolve) => (release = () => resolve({ stopReason: 'end_turn' }))) : Promise.resolve({ stopReason: 'end_turn' })));
  const engine = await liveEngine(live.spawn);
  const { lead } = engine;
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'First' });
  await until(() => live.prompts.length === 1);
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'A' });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'B', attachments: ['uploads/b.png'] });
  expect(await kinds(engine, lead)).toEqual(['user_message:First']);
  expect((await rpc(engine, 'chat.transcript', { sessionId: lead })).queued?.map((q) => [q.text, q.attachments])).toEqual([['A', []], ['B', ['uploads/b.png']]]);

  release();
  await engine.runner.sent(lead);
  expect(live.prompts).toEqual(['First', 'A\n\nB\n\nAttached files:\nuploads/b.png']);
  expect(turnsOf(engine, lead)).toHaveLength(2);
  expect(await kinds(engine, lead)).toEqual(['user_message:First', 'user_message:A', 'user_message:B']);
});

test('a queued message edited or removed before it is taken changes what runs', async () => {
  let release = (): void => undefined;
  const live = runners(({ text }) => (text === 'First' ? new Promise((resolve) => (release = () => resolve({ stopReason: 'end_turn' }))) : Promise.resolve({ stopReason: 'end_turn' })));
  const engine = await liveEngine(live.spawn);
  const { lead } = engine;
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'First' });
  await until(() => live.prompts.length === 1);
  for (const text of ['A', 'B', 'C']) await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text, attachments: text === 'C' ? ['c.png'] : [] });
  const [a, b, c] = (await rpc(engine, 'chat.queue', { op: 'list', sessionId: lead })).queued.map((q) => q.turnId);
  await rpc(engine, 'chat.queue', { op: 'edit', sessionId: lead, turnId: b ?? 0, text: `B2 ${'b'.repeat(5000)}` });
  await rpc(engine, 'chat.queue', { op: 'edit', sessionId: lead, turnId: c ?? 0, text: 'C2' }); // its attachment stays
  const { queued } = await rpc(engine, 'chat.queue', { op: 'remove', sessionId: lead, turnId: a ?? 0 });
  expect(queued.map((q) => [q.text.slice(0, 2), q.attachments])).toEqual([['B2', []], ['C2', ['c.png']]]);
  // only the message is kept, never the call that edited it
  expect(engine.conn.prepare("SELECT count(*) AS n FROM items WHERE session_id = ? AND json_extract(payload_json, '$.op') IS NOT NULL").get(lead)).toEqual({ n: 0 });

  release();
  await engine.runner.sent(lead);
  expect(live.prompts).toEqual(['First', `B2 ${'b'.repeat(5000)}\n\nC2\n\nAttached files:\nc.png`]);
  await expect(rpc(engine, 'chat.queue', { op: 'remove', sessionId: lead, turnId: b ?? 0 })).rejects.toThrow('already been sent');
});

test('a restart mid-reply marks the cut reply interrupted and runs the queue it left, steer first, losing no message', async () => {
  const before = testEngine();
  made.push(before);
  const { sessionId: lead } = await rpc(before, 'chat.open', { kind: 'lead' });
  await rpc(before, 'chat.update', { set: 'option', sessionId: lead, key: 'model', value: 'opus' });
  await rpc(before, 'chat.send', { kind: 'message', sessionId: lead, text: 'Long' });
  // The engine had taken it and was streaming its reply when it stopped; two more messages were waiting.
  before.conn.db.exec(`UPDATE turns SET state = 'running' WHERE session_id = '${lead}'; UPDATE sessions SET state = 'running' WHERE id = '${lead}';
    INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
      SELECT session_id, id, 'part', 2, 'agent_message_chunk', '{"text":"Half"}', 1, 1 FROM turns WHERE session_id = '${lead}';`);
  await rpc(before, 'chat.send', { kind: 'message', sessionId: lead, text: 'Later' });
  await rpc(before, 'chat.send', { kind: 'steer', sessionId: lead, text: 'Instead' });

  // The engine starts again on the same project and runs the queue once the host's tools are known.
  const live = runners(() => Promise.resolve({ stopReason: 'end_turn' }));
  let runner: ChatRunner | null = null;
  const after = testEngine({}, undefined, (conn, blobs) => (runner = chatRunner(conn, blobs, () => after, live.spawn)), undefined, before.dir);
  made.push(after);
  const claude: Subscription = {
    id: 'claude', label: 'Claude', providerKey: 'claude', launch: { command: 'claude-code-acp', args: [], env: {} }, status: 'ready',
    lastError: null, lastProbedAt: null, auth: { signedIn: true, account: null, signInCommand: null, authMethods: [] },
    capabilities: EMPTY_CAPABILITIES, options: [], models: [], version: DEFAULT_VERSION, quotaWindows: [],
  };
  await after.session.receive({ type: 'snapshot.quota', quota: { subscriptions: [claude] } });
  await until(() => live.prompts.length === 2);
  await (runner as unknown as ChatRunner).close();
  // Its runner is new, so the first turn is told what the chat said so far (the cut reply included).
  expect(live.prompts.map((prompt) => prompt.split('\n\n---\n\n').at(-1))).toEqual(['Instead', 'Later']);
  expect(live.prompts[0]).toContain('Owner: Long\n\nYou: Half');
  expect(turnsOf(before, lead)).toEqual([{ state: 'stopped', reason: 'the engine stopped' }, { state: 'done', reason: 'end_turn' }, { state: 'done', reason: 'end_turn' }]);
  expect(await kinds(before, lead)).toEqual(['user_message:Long', 'assistant_message:Half', 'notice:Interrupted', 'user_message:Instead', 'user_message:Later']);
  expect(before.conn.prepare('SELECT state FROM sessions WHERE id = ?').get(lead)).toEqual({ state: 'idle' });
});

/** The chat's model-switch items as the transcript shows them. */
const switches = async (engine: Pick<Engine, 'session' | 'sent'>, lead: SessionId) =>
  ((await rpc(engine, 'chat.transcript', { sessionId: lead })).items ?? []).flatMap((item) => (item.kind === 'model_switch' ? [item] : []));

test('a move shows pending until the next turn runs on the new route, which a new runner starts told the chat so far, within 8 KB', async () => {
  const live = runners(({ update }) => (update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Noted' } }), Promise.resolve({ stopReason: 'end_turn' })));
  const engine = await liveEngine(live.spawn);
  const { lead, read } = engine;
  const long = `Plan ${'x'.repeat(20_000)}`; // kept in blobs/, and cut to fit the hand-over
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: long });
  await engine.runner.sent(lead);

  await rpc(engine, 'chat.update', { set: 'move', sessionId: lead, runner: 'codex', model: 'gpt-5', effort: 'high', reason: 'rate_limit' });
  expect(read('SELECT external_thread_id AS thread, effort FROM sessions WHERE id = ?')).toEqual({ thread: null, effort: 'high' });
  const moved = { fromRunner: 'claude', fromModel: 'opus', toRunner: 'codex', toModel: 'gpt-5', reason: 'rate_limit' };
  expect(await switches(engine, lead)).toMatchObject([{ ...moved, status: 'pending', turnId: null }]);
  // A turn taken after the move failed before it ran there (its runner could not start): the move still waits.
  engine.conn.db.exec(`INSERT INTO turns (id, session_id, ordinal, source, state, created_at, started_at) VALUES (90, '${lead}', 90, 'owner', 'failed', 1, 1);
    INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
      VALUES ('${lead}', 90, 'lost', 90, 'user_message', '{"text":"Lost"}', 1, 1);`);

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Carry on' });
  await engine.runner.sent(lead);
  const [switched] = await switches(engine, lead);
  expect(switched).toMatchObject({ ...moved, status: 'switched' });
  expect(live.calls[1]?.slice(0, 2)).toEqual(['initialize', 'session/new']);
  const handedOver = live.prompts[1] ?? '';
  // A hand-over past 2 KB keeps only a preview inline and its whole text in blobs/, read when opened; the failed turn's message is not one it dropped or carried.
  const summary = handedOver.slice(0, handedOver.indexOf('\n\n---\n\n'));
  expect(switched?.handoff).toMatchObject({
    strategy: 'fresh_handoff', beforeTokens: 0, carriedTokens: Math.ceil(summary.length / 4), droppedTurns: 0, droppedToolCalls: 0, attachedDocs: [],
    handoffBlobHash: expect.stringMatching(/^[0-9a-f]{64}$/u) as string,
  });
  expect(Buffer.byteLength(switched?.handoff?.carriedSummary ?? '', 'utf8')).toBeLessThanOrEqual(512);
  expect((await rpc(engine, 'chat.itemBlob', { sessionId: lead, itemId: switched?.id as number })).text).toBe(summary);
  expect(engine.conn.prepare('SELECT count(*) AS n FROM item_blobs WHERE item_id = ?').get(switched?.id as number)).toEqual({ n: 1 });
  expect(handedOver).toContain('You: Noted');
  expect(handedOver).toContain('Owner: Plan xxx');
  expect(handedOver.endsWith('---\n\nCarry on')).toBe(true);
  expect(handedOver).not.toContain('Owner: Carry on');
  expect(Buffer.byteLength(handedOver.slice(0, handedOver.indexOf('\n\n---\n\n')), 'utf8')).toBeLessThanOrEqual(8 * 1024);

  // A third turn on the same route carries on its conversation: nothing is handed over again.
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'More' });
  await engine.runner.sent(lead);
  expect(live.prompts[2]).toBe('More');
});

test('compacting runs the runner\'s own /compact when advertised, else hands the chat to a fresh session on the same route, either resetting the context', async () => {
  const onPrompt = ({ text, update }: PromptTurn): Promise<unknown> => {
    update(text.endsWith('Hello') ? CAPTURED.claude.usageUpdate : CAPTURED.agy.usageUpdates[1]);
    return Promise.resolve({ stopReason: 'end_turn' });
  };
  const compacted = { kind: 'model_switch', fromRunner: 'claude', fromModel: 'opus', toRunner: 'claude', toModel: 'opus', reason: 'compacted', status: 'switched' };
  for (const commands of [[CAPTURED.claude.compactCommand], []]) {
    const live = runners(onPrompt, undefined, false, commands);
    const recordsDir = mkdtempSync(join(tmpdir(), 'relay-chat-compact-'));
    made.push({ remove: () => rmSync(recordsDir, { recursive: true, force: true }) });
    const engine = await liveEngine(live.spawn, 'opus', undefined, undefined, recordsDir);
    const { lead } = engine;
    await engine.session.receive({ type: 'stream.sub', subId: 'c', stream: { name: 'chat', projectId: 'p1', sessionId: lead } });
    await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Hello' });
    await engine.runner.sent(lead);
    expect((await rpc(engine, 'chat.item', { sessionId: lead })).context).toMatchObject({ used: 26830 });

    const { mode, turnId } = await rpc(engine, 'chat.compact', { sessionId: lead, instructions: 'keep the plan' });
    await expect(rpc(engine, 'chat.compact', { sessionId: lead })).rejects.toThrow('Wait until'); // one at a time
    await engine.runner.sent(lead);
    expect(engine.conn.prepare('SELECT source, state, context_used AS used FROM turns WHERE id = ?').get(turnId))
      .toEqual({ source: 'compact', state: 'done', used: 9231 });
    expect((await rpc(engine, 'chat.item', { sessionId: lead })).context).toEqual({ used: 9231, size: 1048576, quality: 'partial' });
    const revisions = streamed(engine.sent).filter((item) => item.kind === 'model_switch').filter((item) => item.turnId === turnId);
    const [pending] = revisions;
    expect(pending).toMatchObject({ ...compacted, status: 'pending', streaming: true });
    // While the runner records usage and prepares the handoff, the same ordinal remains replayable.
    expect(revisions.every((item) => item.status === 'switched' || item.streaming)).toBe(true);
    expect(await switches(engine, lead)).toMatchObject([{ ...compacted, turnId, id: pending?.id }]);
    const [divider] = await switches(engine, lead);
    expect(divider?.handoff).toMatchObject(mode === 'native'
      ? { strategy: 'native_compact', beforeTokens: 26830, carriedTokens: 9231, droppedTurns: 1, droppedToolCalls: 0, attachedDocs: [] }
      : { strategy: 'fresh_handoff', beforeTokens: 26830, droppedTurns: 0, droppedToolCalls: 0 });
    // The divider reaches the open chat with the context the compaction measured.
    await until(() => engine.sent.some((message) => message.type === 'stream.delta' && message.stream.name === 'chat'
      && message.stream.chunk.items?.some((item) => item.id === pending?.id && item.kind === 'model_switch' && item.status === 'switched')
      && (message.stream.chunk.turnMeta ?? []).some((meta) => meta.turnId === turnId && meta.contextUsed === 9231)));
    if (mode === 'native') {
      expect(commands).toHaveLength(1);
      expect(live.prompts[1]).toBe('/compact keep the plan');
      expect(live.calls).toHaveLength(1); // on the runner it was already on
    } else {
      expect(commands).toHaveLength(0);
      expect(live.prompts[1]).toContain('Owner: Hello');
      expect(live.prompts[1]).toContain('Keep in mind: keep the plan');
      expect(live.calls[1]?.slice(0, 2)).toEqual(['initialize', 'session/new']); // a fresh session, the old runner ended
      expect(live.ended).toEqual(new Set([1]));
      expect(live.prompts[1]?.match(/# Engineering standards/g)).toHaveLength(1);
    }
    await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Continue' });
    await engine.runner.sent(lead);
    if (mode === 'native') expect(live.prompts[2]).toContain('| Be plain. |');
    else expect(live.prompts[2]).toBe('Continue');
  }
});

test('a same-runner move resumes the thread (same_provider_switch, nothing dropped) and a move to another runner hands over fresh, with the standards and docs it was given and the tool calls left behind', async () => {
  const recordsDir = mkdtempSync(join(tmpdir(), 'relay-chat-handoff-'));
  made.push({ remove: () => rmSync(recordsDir, { recursive: true, force: true }) });
  mkdirSync(join(recordsDir, 'docs'));
  writeFileSync(join(recordsDir, 'docs', 'house.md'), '---\ntitle: house\nsummary: House guide.\nalwaysInclude: true\n---\n\nHouse notes.\n');
  const live = runners(({ update, text }) => {
    if (text.endsWith('One')) update({ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'read', title: 'Read plan.ts', status: 'completed' });
    update(CAPTURED.claude.usageUpdate);
    return Promise.resolve({ stopReason: 'end_turn' });
  });
  const engine = await liveEngine(live.spawn, 'opus', undefined, undefined, recordsDir);
  const { lead } = engine;
  const turn = async (text: string, route: { runner: string; model: string }): Promise<void> => {
    if (route.model !== 'opus') await rpc(engine, 'chat.update', { set: 'move', sessionId: lead, ...route });
    await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text });
    await engine.runner.sent(lead);
  };
  await turn('One', { runner: 'claude', model: 'opus' });
  await turn('Two', { runner: 'claude', model: 'sonnet' });
  await turn('Three', { runner: 'codex', model: 'gpt-5' });
  const [same, cross] = (await switches(engine, lead)).map((item) => item.handoff);
  expect(same).toEqual({ strategy: 'same_provider_switch', beforeTokens: 26830, carriedTokens: 26830, droppedTurns: 0, droppedToolCalls: 0, attachedDocs: [] });
  expect(cross).toMatchObject({ strategy: 'fresh_handoff', beforeTokens: 26830, droppedTurns: 0, droppedToolCalls: 1, attachedDocs: ['Engineering standards', 'Practice guides (read when relevant)', 'docs/house.md'] });
});

test('ChatRunner acquires and releases global chat leases for chat turns and defers external_thread_id persistence until compact handoff succeeds', async () => {
  const events: string[] = [];
  let seq = 0;
  let deny = false;
  const leases: LeaseClient = {
    requestLease: async (kind) => {
      if (deny) return { granted: false, reason: 'expired' };
      const id = `${kind}:${++seq}`; events.push(`req:${id}`); return { granted: true, leaseId: id };
    },
    renewLease: async () => 'granted',
    releaseLease: (id) => { events.push(`rel:${id}`); },
  };
  let threadSeq = 0;
  let failHandoff = true;
  const spawn = (): RunnerProcess => {
    const id = `thread-${++threadSeq}`;
    return mockRunner(6000 + threadSeq, {
      notification: () => undefined,
      request: (method) => {
        if (method === 'initialize') return Promise.resolve({ agentCapabilities: { loadSession: true } });
        if (method === 'session/new') return Promise.resolve({ sessionId: id, configOptions: [{ id: 'model', category: 'model' }] });
        if (method === 'session/load') return Promise.resolve({ configOptions: [{ id: 'model', category: 'model' }] });
        if (method === 'session/prompt') {
          if (id === 'thread-2' && failHandoff) return Promise.reject(new Error('handoff boom'));
          return Promise.resolve({ stopReason: 'end_turn' });
        }
        return Promise.resolve({});
      },
    }).child;
  };
  const engine = await liveEngine(spawn, 'opus', undefined, leases);
  const { lead, read } = engine;

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Hello' });
  await engine.runner.sent(lead);
  expect(read('SELECT external_thread_id AS thread FROM sessions WHERE id = ?')).toEqual({ thread: 'thread-1' });
  expect(events).toEqual(['req:chat:1', 'rel:chat:1']);

  // First compact handoff fails: external_thread_id must remain 'thread-1' (never overwritten by 'thread-2').
  await rpc(engine, 'chat.compact', { sessionId: lead });
  await engine.runner.sent(lead);
  expect(read('SELECT external_thread_id AS thread FROM sessions WHERE id = ?')).toEqual({ thread: 'thread-1' });
  expect(events).toEqual(['req:chat:1', 'rel:chat:1', 'req:chat:2', 'rel:chat:2']);

  expect(await switches(engine, lead)).toMatchObject([{ reason: 'compacted', status: 'pending', streaming: false }]);

  // Second compact handoff succeeds: external_thread_id is now updated to the fresh handoff thread.
  failHandoff = false;
  await rpc(engine, 'chat.compact', { sessionId: lead });
  await engine.runner.sent(lead);
  expect(read('SELECT external_thread_id AS thread FROM sessions WHERE id = ?')).toEqual({ thread: 'thread-4' });
  expect(events).toEqual(['req:chat:1', 'rel:chat:1', 'req:chat:2', 'rel:chat:2', 'req:chat:3', 'rel:chat:3']);

  // No slot comes free: a reply and a compaction each say so plainly, with what to do; the lease wording stays in the turn's record.
  deny = true;
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Busy?' });
  await engine.runner.sent(lead);
  await rpc(engine, 'chat.compact', { sessionId: lead });
  await engine.runner.sent(lead);
  const notices = (await kinds(engine, lead)).filter((kind) => kind.startsWith('notice:')).slice(-2);
  expect(notices).toEqual([
    'notice:Lead couldn’t finish this reply. Relay was busy with other work. Send your message again.',
    'notice:Lead couldn’t compact this chat. Relay was busy with other work, so the chat wasn’t shortened. Try compacting again in a moment.',
  ]);
  expect(turnsOf(engine, lead).slice(-2)).toEqual([
    { state: 'failed', reason: 'Could not acquire chat lease (expired)' }, { state: 'failed', reason: 'Could not acquire chat lease (expired)' },
  ]);
  // A chat that is gone is told without its id.
  const gone = '99999999-9999-4999-8999-999999999999' as SessionId;
  await expect(rpc(engine, 'chat.item', { sessionId: gone })).rejects.toThrow(/^This chat no longer exists\. It was removed\.$/u);
  await expect(rpc(engine, 'chat.compact', { sessionId: gone })).rejects.toThrow(/^This chat no longer exists\. It was removed\.$/u);
});

/** A Lead chat with a live pairing workspace at `/pair/work`, replying through `onPrompt` on an `agent`-or-`chat` lease log, with the idle limit set. */
async function pairingEngine(onPrompt: (turn: PromptTurn) => Promise<unknown>, idleMs: number | null = 60_000) {
  const held = new Set<string>();
  const events: string[] = [];
  const leases: LeaseClient = {
    requestLease: async (kind, runId) => { held.add(runId); events.push(kind); return { granted: true, leaseId: runId }; },
    renewLease: async () => 'granted',
    releaseLease: (id) => { held.delete(id); },
  };
  const live = runners(onPrompt);
  let runner: ChatRunner | null = null;
  const engine = testEngine({}, undefined, (conn, blobs) => (runner = new ChatRunner({
    conn, blobs, spawn: live.spawn, cwd: '/project', leases, pairingIdleMs: () => idleMs, subscriptions: () => engine.session.snapshots.quota?.subscriptions ?? null,
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] }, defaultRoute: () => defaultLeadRoute(engine.session.snapshots),
  })));
  made.push(engine);
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Pair' });
  await rpc(engine, 'chat.update', { set: 'option', sessionId, key: 'model', value: 'opus' });
  engine.conn.prepare("INSERT INTO worktrees (id, kind, path, branch, base_commit, state, created_at) VALUES (?, 'build', '/pair/work', 'pair/x', 'abc', 'ready', 1)").run(`pair-${sessionId}`);
  engine.conn.prepare('INSERT INTO worktree_sessions (session_id, created_at) VALUES (?, 1)').run(sessionId);
  const settled = (): Promise<void> => (runner as unknown as ChatRunner).sent(sessionId as SessionId);
  const send = async (): Promise<void> => { await rpc(engine, 'chat.send', { kind: 'message', sessionId, text: 'Go' }); await settled(); };
  return { engine, live, held, events, send, settled, sessionId: sessionId as SessionId };
}

test('a pairing reply runs in the workspace on an agent slot, then exits so no slot or process stays held', async () => {
  const h = await pairingEngine(() => Promise.resolve({ stopReason: 'end_turn' }));
  await h.send();
  expect(h.live.launched[0]?.[2]).toBe('/pair/work');
  expect(h.events).toEqual(['agent']);
  expect([...h.held]).toEqual([]);
  expect([...h.live.ended]).toEqual([1]);
  // Compacting runs in the workspace on an agent slot too, and leaves no runner alive to be reused anywhere.
  await rpc(h.engine, 'chat.compact', { sessionId: h.sessionId });
  await h.settled();
  expect([...h.held]).toEqual([]);
  expect(h.live.launched.length).toBeGreaterThan(1);
  expect(h.live.ended.size).toBe(h.live.launched.length);
  expect(h.live.launched.map((launch) => launch[2])).toEqual(h.live.launched.map(() => '/pair/work'));
  expect(h.events.every((kind) => kind === 'agent')).toBe(true);
});

test('a prototype chat is told its sandbox role, not Lead\'s', async () => {
  const h = await pairingEngine(() => Promise.resolve({ stopReason: 'end_turn' }));
  await h.send();
  expect(h.live.framings.at(-1)).toContain(PROTOTYPE_INSTRUCTIONS);
  expect(h.live.framings.at(-1)).toContain('ask with `ask_user`, giving 2–4 plain choices');
  expect(h.live.framings.at(-1)).not.toContain(LEAD_INSTRUCTIONS);
});

test('a stopped or failing pairing reply frees its slot and process', async () => {
  const stopped = await pairingEngine(({ cancelled }) => cancelled.then(() => ({ stopReason: 'cancelled' })), null);
  const sending = stopped.send();
  await until(() => stopped.live.prompts.length > 0);
  await rpc(stopped.engine, 'chat.end', { how: 'stop', sessionId: stopped.sessionId });
  await sending;
  expect([...stopped.held]).toEqual([]);
  expect(stopped.live.ended.size).toBe(1);

  const failing = await pairingEngine(() => Promise.reject(new Error('runner broke')));
  await failing.send();
  expect([...failing.held]).toEqual([]);
  expect(failing.live.ended.size).toBe(1);
  expect(turnsOf(failing.engine, failing.sessionId)[0]).toMatchObject({ state: 'failed' });
});

test('a hung pairing agent is stopped at the idle limit and still frees its slot and process', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const h = await pairingEngine(({ cancelled }) => cancelled.then(() => ({ stopReason: 'cancelled' })));
    const sending = h.send();
    await until(() => h.live.launched.length > 0 && h.live.prompts.length > 0);
    await vi.advanceTimersByTimeAsync(60_000);
    await sending;
    expect([...h.held]).toEqual([]);
    expect(h.live.ended.size).toBe(1);
    expect(turnsOf(h.engine, h.sessionId)[0]).toMatchObject({ state: 'failed' });
    expect(await kinds(h.engine, h.sessionId)).toContain(
      'notice:Lead couldn’t finish that reply. The reply stopped before it finished. Try sending it again.\n\nTechnical details:\nThe agent showed no sign of life within the idle limit and was stopped',
    );
  } finally { vi.useRealTimers(); }
});

test('stopping a chat cancels a pending chat lease wait without spawning and a cancelled compact handoff preserves external_thread_id', async () => {
  // 1. Stopping while waiting on a blocked chat lease aborts the wait immediately and spawns no runner.
  let aborted = false;
  let spawnCount = 0;
  const blockedLeases: LeaseClient = {
    requestLease: (_kind, _runId, signal) => new Promise((resolve) => {
      signal?.addEventListener('abort', () => { aborted = true; resolve({ granted: false, reason: 'expired' }); }, { once: true });
    }),
    renewLease: async () => 'granted',
    releaseLease: () => undefined,
  };
  const blockedLive = runners(() => Promise.resolve({ stopReason: 'end_turn' }));
  const blockedEngine = await liveEngine((...args) => { spawnCount += 1; return blockedLive.spawn(...args); }, 'opus', undefined, blockedLeases);
  await rpc(blockedEngine, 'chat.send', { kind: 'message', sessionId: blockedEngine.lead, text: 'Wait for slot' });
  await until(() => blockedEngine.runner.busy(blockedEngine.lead));
  await rpc(blockedEngine, 'chat.end', { how: 'stop', sessionId: blockedEngine.lead });
  expect(aborted).toBe(true);
  expect(spawnCount).toBe(0);

  // 2. Stopping a compact handoff mid-turn (session/cancel resolves stopReason: 'cancelled') keeps the previous thread and records no compacted divider.
  let threadSeq = 0;
  let handoffPrompted = false;
  const spawn = (): RunnerProcess => {
    const id = `thread-${++threadSeq}`;
    let cancel = (): void => undefined;
    return mockRunner(7000 + threadSeq, {
      notification: (method) => { if (method === 'session/cancel') cancel(); },
      request: (method) => {
        if (method === 'initialize') return Promise.resolve({ agentCapabilities: { loadSession: true } });
        if (method === 'session/new') return Promise.resolve({ sessionId: id, configOptions: [{ id: 'model', category: 'model' }] });
        if (method === 'session/load') return Promise.resolve({ configOptions: [{ id: 'model', category: 'model' }] });
        if (method === 'session/prompt') {
          if (id === 'thread-2') {
            handoffPrompted = true;
            return new Promise((resolve) => { cancel = () => resolve({ stopReason: 'cancelled' }); });
          }
          return Promise.resolve({ stopReason: 'end_turn' });
        }
        return Promise.resolve({});
      },
    }).child;
  };
  const engine = await liveEngine(spawn, 'opus');
  const { lead, read } = engine;
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'First' });
  await engine.runner.sent(lead);
  expect(read('SELECT external_thread_id AS thread FROM sessions WHERE id = ?')).toEqual({ thread: 'thread-1' });

  await engine.session.receive({ type: 'stream.sub', subId: 'c', stream: { name: 'chat', projectId: 'p1', sessionId: lead } });
  const { turnId } = await rpc(engine, 'chat.compact', { sessionId: lead });
  await until(() => handoffPrompted);
  const [pending] = await switches(engine, lead);
  expect(pending).toMatchObject({ reason: 'compacted', status: 'pending', streaming: true });
  await engine.session.receive({ type: 'stream.unsub', subId: 'c' });
  await rpc(engine, 'chat.end', { how: 'stop', sessionId: lead });
  await engine.runner.sent(lead);
  expect(read('SELECT external_thread_id AS thread FROM sessions WHERE id = ?')).toEqual({ thread: 'thread-1' });
  // A subscriber away during stop resumes just before the cached spinner and receives the same row.
  await engine.session.receive({ type: 'stream.sub', subId: 'back', stream: { name: 'chat', projectId: 'p1', sessionId: lead, after: pending!.ordinal - 1 } });
  expect(streamed(engine.sent.filter((message) => message.type === 'stream.delta' && message.subId === 'back'))
    .find((row) => row.turnId === turnId && row.kind === 'model_switch')).toEqual({ ...pending, streaming: false });
});

test('updating snapshot.secrets retires and respawns a live chat runner without storing plaintext secrets in route keys, and ai_tools never exposes snapshots.secrets', async () => {
  const live = runners(() => Promise.resolve({ stopReason: 'end_turn' }));
  const engine = await liveEngine(live.spawn, 'opus');
  const { lead } = engine;
  const claude: Subscription = {
    id: 'claude', label: 'Claude', providerKey: 'claude',
    launch: { command: 'claude-agent-acp', args: [], env: { CLAUDE_CONFIG_DIR: '/srv/claude', ANTHROPIC_API_KEY: 'stale-plain' } },
    status: 'ready', lastError: null, lastProbedAt: null,
    auth: { signedIn: true, account: null, signInCommand: null, authMethods: [] },
    capabilities: EMPTY_CAPABILITIES, options: [], models: [], version: DEFAULT_VERSION, quotaWindows: [],
  };
  await engine.session.receive({ type: 'snapshot.quota', quota: { subscriptions: [claude] } });
  await engine.session.receive({ type: 'snapshot.secrets', secrets: { claude: { ANTHROPIC_API_KEY: 'sk-secret-v1' } } });

  const say = async (text: string): Promise<void> => {
    await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text });
    await engine.runner.sent(lead);
  };
  const routeKey = (): string | undefined =>
    (engine.runner as unknown as { live: Map<string, { route: string }> }).live.get(lead)?.route;

  await say('First');
  expect(live.launched[0]?.[3]).toEqual({ CLAUDE_CONFIG_DIR: '/srv/claude', ANTHROPIC_API_KEY: 'sk-secret-v1' });
  const key1 = routeKey();
  expect(key1).toContain('/srv/claude');
  expect(key1).not.toContain('sk-secret-v1');

  // Unchanged secrets reuse the live runner.
  await say('Second');
  expect(live.launched).toHaveLength(1);
  expect(live.ended.size).toBe(0);

  // Rotating a secret retires the live runner and spawns a fresh one on the next turn.
  await engine.session.receive({ type: 'snapshot.secrets', secrets: { claude: { ANTHROPIC_API_KEY: 'sk-secret-v2' } } });
  await say('Third');
  expect(live.ended).toEqual(new Set([1]));
  expect(live.launched[1]?.[3]).toEqual({ CLAUDE_CONFIG_DIR: '/srv/claude', ANTHROPIC_API_KEY: 'sk-secret-v2' });
  expect(live.calls[1]).toEqual(['initialize', 'session/load', 'session/set_config_option', 'session/prompt']);
  const key2 = routeKey();
  expect(key2).not.toBe(key1);
  expect(key2).not.toContain('sk-secret-v2');

  // Clearing secrets retires the runner again and falls back to launch.env.
  await engine.session.receive({ type: 'snapshot.secrets', secrets: {} });
  await say('Fourth');
  expect(live.ended).toEqual(new Set([1, 2]));
  expect(live.launched[2]?.[3]).toEqual({ CLAUDE_CONFIG_DIR: '/srv/claude', ANTHROPIC_API_KEY: 'stale-plain' });

  // `ai_tools` must never expose `snapshots.secrets`, even if requested by name.
  await engine.session.receive({ type: 'snapshot.secrets', secrets: { claude: { ANTHROPIC_API_KEY: 'sk-secret-v2' } } });
  const tools = hostTools({
    conn: engine.conn, bridge: new HostBridge(() => undefined), projectId: 'p1', recordsDir: join(engine.dir, 'records'),
    snapshots: () => engine.session.snapshots, pipeline: {} as never, triggers: {} as never,
  });
  const aiTools = tools.ai_tools as ToolHandler;
  const out = await aiTools({ include: ['subscriptions', 'workflows', 'secrets'] }, { role: 'lead', sessionId: lead, dispatchId: null }) as Record<string, unknown>;
  expect(out.secrets).toBeUndefined();
  expect(JSON.stringify(out)).not.toContain('sk-secret-v2');
});

test('warm Lead runner is reused while its OAuth bearer is unchanged and resumed on rotation, expiry margin, re-auth, header edit or server removal', async () => {
  const MIN = 60_000;
  const oauth = (bearer: string, grantedAt: number, expiresAt: number | null, tenant = 't1'): ResolvedMcpServer => ({
    transport: 'http', id: 'ext', slug: 'ext', url: 'https://ext.test/mcp',
    headers: [{ name: 'Authorization', value: bearer }, { name: 'X-Tenant', value: tenant }],
    oauth: { grantedAt, expiresAt },
  });
  let clock = 0;
  let current: ResolvedMcpServer[] = [oauth('Bearer tok-1', 100, 60 * MIN)];
  const kinds: string[] = [];
  const source = externalMcp({
    enabled: () => [{ id: 'ext', slug: 'ext', scope: 'all_agents' }],
    resolve: async () => current,
  });
  const live = runners(() => Promise.resolve({ stopReason: 'end_turn' }));
  const engine = await liveEngine(live.spawn, 'opus', undefined, undefined, undefined, {
    for: (kind) => (kinds.push(kind), source.for(kind)),
  }, () => clock);
  const send = async (text: string): Promise<void> => {
    await rpc(engine, 'chat.send', { kind: 'message', sessionId: engine.lead, text });
    await engine.runner.sent(engine.lead);
  };
  const routeKey = (): string | undefined =>
    (engine.runner as unknown as { live: Map<string, { route: string }> }).live.get(engine.lead)?.route;

  // 1. An unchanged bearer reuses one warm runner.
  await send('Turn 1');
  expect(routeKey()).not.toContain('tok-1');
  clock = 30 * MIN;
  await send('Turn 2');
  expect(live.calls).toHaveLength(1);
  expect(live.ended.size).toBe(0);

  // 2. A refresh retires the runner on the very next turn, well outside the margin, and resumes with the new bearer.
  clock = 45 * MIN;
  current = [oauth('Bearer tok-2', 100, 105 * MIN)];
  await send('Turn 3');
  expect(live.ended).toEqual(new Set([1]));
  expect(live.calls[1]).toContain('session/load');
  expect(JSON.stringify(live.mcpServers[1])).toContain('tok-2');
  expect(JSON.stringify(live.mcpServers[1])).not.toContain('grantedAt');
  expect(routeKey()).not.toContain('tok-2');

  // 3. With no rotation, the runner is still retired on entering the 10-min safety margin.
  clock = 95 * MIN - 1;
  await send('Turn 4');
  expect(live.calls).toHaveLength(2);
  clock = 95 * MIN;
  await send('Turn 5');
  expect(live.ended).toEqual(new Set([1, 2]));
  expect(live.calls[2]).toContain('session/load');

  // 4. Re-authentication (changed grantedAt) retires and respawns with session/load.
  current = [oauth('Bearer tok-4', 200, 110 * MIN)];
  await send('Turn 6');
  expect(live.ended).toEqual(new Set([1, 2, 3]));
  expect(live.calls[3]).toContain('session/load');
  expect(JSON.stringify(live.mcpServers[3])).toContain('tok-4');

  // 5. Static header edit retires and respawns with session/load.
  current = [oauth('Bearer tok-4', 200, 110 * MIN, 't2')];
  await send('Turn 7');
  expect(live.ended).toEqual(new Set([1, 2, 3, 4]));
  expect(live.calls[4]).toContain('session/load');
  expect(JSON.stringify(live.mcpServers[4])).toContain('t2');

  // 6. Server removal retires and respawns with session/load and no external server.
  current = [];
  await send('Turn 8');
  expect(live.ended).toEqual(new Set([1, 2, 3, 4, 5]));
  expect(live.calls[5]).toContain('session/load');
  expect(JSON.stringify(live.mcpServers[5])).not.toContain('ext');

  // 7. Short-lived bearer (10-min lifetime -> 5-min margin = lifetime / 2) respects the half-life margin.
  clock = 100 * MIN;
  current = [oauth('Bearer short-1', 300, 110 * MIN)];
  await send('Turn 9');
  expect(live.calls).toHaveLength(7);
  clock = 105 * MIN - 1;
  await send('Turn 10');
  expect(live.calls).toHaveLength(7);
  clock = 105 * MIN;
  await send('Turn 11');
  expect(live.ended).toEqual(new Set([1, 2, 3, 4, 5, 6, 7]));
  expect(live.calls[7]).toContain('session/load');
  expect(JSON.stringify(live.mcpServers[7])).toContain('short-1');
  expect(kinds.every((kind) => kind === 'lead')).toBe(true);
});

test('a stop while the chat\'s external MCP servers are still resolving starts no runner once they resolve', async () => {
  let resolve: (value: Awaited<ReturnType<ExternalMcp['for']>>) => void = () => undefined;
  let asked = false;
  const live = runners(() => Promise.resolve({ stopReason: 'end_turn' }));
  const engine = await liveEngine(live.spawn, 'opus', undefined, undefined, undefined, { for: () => ((asked = true), new Promise((r) => (resolve = r))) });
  const { lead } = engine;

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Hello' });
  await until(() => asked);
  const stopping = rpc(engine, 'chat.end', { how: 'stop', sessionId: lead });
  await until(() => turnsOf(engine, lead).at(-1)?.state === 'stopped');
  resolve({ servers: [], fingerprint: 'none', validUntil: null });
  await stopping;
  await engine.runner.sent(lead);
  expect(live.calls).toEqual([]);
  expect(engine.read('SELECT count(*) AS n FROM active_processes WHERE session_id = ?')).toEqual({ n: 0 });
});

test('compact opens its turn and pending divider at once, before the runner is up, and a failed or stopped start settles it', async () => {
  for (const how of ['fail', 'stop'] as const) {
    let starts = 0;
    let settle: { resolve: () => void; reject: (error: Error) => void } | null = null;
    const live = runners(() => Promise.resolve({ stopReason: 'end_turn' }), () => (++starts === 1
      ? Promise.resolve()
      : new Promise<void>((resolve, reject) => { settle = { resolve, reject }; })));
    const engine = await liveEngine(live.spawn);
    const { lead, read } = engine;
    await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Hello' });
    await engine.runner.sent(lead);
    await engine.runner.stopped(lead); // cold again

    const answer = await rpc(engine, 'chat.compact', { sessionId: lead });
    expect(answer).toEqual({ turnId: answer.turnId }); // no mode: nothing is up to say how it compacts
    expect(read('SELECT state FROM sessions WHERE id = ?')).toEqual({ state: 'running' });
    expect(await switches(engine, lead)).toMatchObject([{ turnId: answer.turnId, reason: 'compacted', status: 'pending', streaming: true }]);
    await until(() => settle !== null);

    if (how === 'fail') settle!.reject(new Error('cold boom'));
    else await rpc(engine, 'chat.end', { how: 'stop', sessionId: lead });
    await engine.runner.sent(lead);
    expect(engine.conn.prepare('SELECT state FROM turns WHERE id = ?').get(answer.turnId)).toEqual({ state: how === 'fail' ? 'failed' : 'stopped' });
    expect(read('SELECT state, external_thread_id AS thread FROM sessions WHERE id = ?')).toEqual({ state: 'idle', thread: 'thread-1' });
    expect(await switches(engine, lead)).toMatchObject([{ status: 'pending', streaming: false }]);
    expect(live.prompts).toEqual(['Hello']);
  }
});

/** The last text a real Antigravity turn gave before it answered `end_turn` with no reply. */
const CAPTURED_WARNING = '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n';

test.each([
  { ends: 'answers end_turn with nothing after it', answer: () => Promise.resolve({ stopReason: 'end_turn' }), state: 'failed',
    notices: ['Lead couldn’t finish that reply. The reply stopped before it finished. Try sending it again.\n\nTechnical details:\nThe AI provider returned an error and stopped before finishing its reply: NOT_FOUND (code 404): Requested entity was not found.'] },
  { ends: 'rejects the prompt', answer: () => Promise.reject(new Error('Model gone')), state: 'failed',
    notices: ['Lead couldn’t finish that reply. The reply stopped before it finished. Try sending it again.\n\nTechnical details:\nModel gone'] },
  { ends: 'rejects sign-in', answer: () => Promise.reject(new Error('Unauthorized')), state: 'failed',
    notices: ['Lead couldn’t finish that reply. The AI model for this chat isn’t signed in. Sign in again in Subscriptions, then resend your message.\n\nTechnical details:\nUnauthorized'] },
  { ends: 'hits a rate limit', answer: () => Promise.reject(new Error('429 rate limit')), state: 'failed',
    notices: ['Lead couldn’t finish that reply. The reply stopped before it finished. Try sending it again.\n\nTechnical details:\n429 rate limit'] },
  { ends: 'was cancelled', answer: () => Promise.resolve({ stopReason: 'cancelled' }), state: 'done', notices: [] },
])('after a provider warning, a turn whose runner $ends is $state and says so plainly', async ({ answer, state, notices }) => {
  const live = runners(({ update }) => {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: CAPTURED_WARNING } });
    return answer();
  });
  const engine = await liveEngine(live.spawn);
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: engine.lead, text: 'Go' });
  await engine.runner.sent(engine.lead);

  expect(engine.read('SELECT state FROM turns WHERE session_id = ?')).toEqual({ state });
  const items = (await rpc(engine, 'chat.transcript', { sessionId: engine.lead })).items ?? [];
  expect(items.flatMap((item) => (item.kind === 'notice' ? [item.text] : []))).toEqual(notices);
  expect(items.some((item) => item.kind === 'assistant_message')).toBe(false);
});

const HANDOVER_REPLY = JSON.stringify({
  focus: 'Ship the needs view', decisions: 'Views first', deferredRejected: 'None known', preferences: 'Be terse', openQuestions: 'None known',
});
const BRIEF_TAG = '<handover-brief>';

/**
 * A primary Lead chat with one finished turn and its live runner, and a `HandoverRunner` over the same database. The mock
 * offers no `session/fork`, so the brief is written from saved history; `answer` takes every later prompt.
 */
async function handingOver(answer: (turn: PromptTurn) => Promise<unknown> = async () => ({ stopReason: 'end_turn' }), brief: (turn: PromptTurn) => Promise<unknown> = async () => undefined) {
  const recordsDir = mkdtempSync(join(tmpdir(), 'relay-handover-records-'));
  made.push({ remove: () => rmSync(recordsDir, { recursive: true, force: true }) });
  const live = runners(async (turn) => {
    if (!turn.text.includes('handed over to a fresh Lead chat')) return answer(turn);
    await brief(turn);
    turn.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: HANDOVER_REPLY } });
    return { stopReason: 'end_turn' };
  });
  const engine = await liveEngine(live.spawn);
  const say = async (sessionId: string, text: string): Promise<void> => {
    await rpc(engine, 'chat.send', { kind: 'message', sessionId: sessionId as SessionId, text });
    await engine.runner.sent(sessionId);
  };
  await say(engine.lead, 'Plan the needs view');
  const tools = new ToolServer({});
  const woken: string[] = [];
  const handover = new HandoverRunner({
    conn: engine.conn, blobs: engine.blobs, recordsDir, chat: engine.runner, tools,
    wakes: { isDelivering: () => false, notify: (sessionId) => void woken.push(sessionId) },
    fork: { spawn: live.spawn, cwd: '/project', subscriptions: () => null },
  });
  const request = { sessionId: engine.lead as string, requestId: 'r1', previousRequestId: null, draftRevision: 0 };
  const succeed = async (): Promise<SessionId> => {
    const outcome = await handover.start(request)?.done;
    expect(outcome).toMatchObject({ phase: 'committed' });
    return (outcome as unknown as { successorId: SessionId }).successorId;
  };
  const source = (): unknown => [
    engine.conn.prepare('SELECT * FROM sessions WHERE id = ?').get(engine.lead),
    engine.conn.prepare('SELECT * FROM turns WHERE session_id = ?').all(engine.lead),
    engine.conn.prepare('SELECT * FROM items WHERE session_id = ?').all(engine.lead),
  ];
  const thread = (sessionId: string): unknown => engine.conn.prepare('SELECT external_thread_id AS thread FROM sessions WHERE id = ?').get(sessionId);
  return { ...engine, live, say, handover, request, succeed, source, thread, woken };
}

/** The prompts from number `from` on that carried the brief, as flags. */
const briefed = (framings: readonly string[], from: number): boolean[] => framings.slice(from).map((text) => text.includes(BRIEF_TAG));

test('a handover retires the old runner and tells the successor its brief once, on its first message, and never on a resume', async () => {
  const h = await handingOver();
  const successor = await h.succeed();
  // The old Lead's runner is gone, and both of the brief's (the copy it was refused, then the fresh one).
  expect(h.live.ended.size).toBe(3);
  expect(h.conn.prepare('SELECT count(*) AS n FROM active_processes').get()).toEqual({ n: 0 });
  expect(h.woken).toEqual([successor]);

  const before = h.live.framings.length;
  await h.say(successor, 'What next?');
  const first = h.live.framings[before] ?? '';
  expect(first).toContain('"focus":"Ship the needs view"');
  expect(first.indexOf(LEAD_INSTRUCTIONS)).toBeLessThan(first.indexOf(BRIEF_TAG));
  expect(first.indexOf(BRIEF_TAG)).toBeLessThan(first.lastIndexOf('What next?'));
  await h.say(successor, 'And then?');
  await h.runner.dispose(successor);
  await h.say(successor, 'Resumed');
  expect(h.live.calls.at(-1)).toContain('session/load');
  expect(briefed(h.live.framings, before)).toEqual([true, false, false]);
  await expect(rpc(h, 'chat.send', { kind: 'message', sessionId: h.lead, text: 'Old' })).rejects.toThrow('only be read');
});

test.each([
  ['fails', () => Promise.reject(new Error('runner crashed'))],
  ['is cancelled by its runner', () => Promise.resolve({ stopReason: 'cancelled' })],
])('a first turn that %s keeps no thread: a mail wake is told the brief again, and compaction waits', async (_how, first) => {
  let turns = 0;
  const h = await handingOver(async () => (turns++ === 1 ? first() : { stopReason: 'end_turn' }));
  const successor = await h.succeed();
  const before = h.live.framings.length;

  await h.say(successor, 'First try');
  expect(h.thread(successor)).toEqual({ thread: null });
  await expect(rpc(h, 'chat.compact', { sessionId: successor })).rejects.toThrow('before compacting');
  await wakeDelivery(h.conn, new ChatQueue(h.conn, h.blobs, () => 1), h.runner)(successor, 'You have 1 new message');
  expect(h.thread(successor)).toEqual({ thread: 'thread-1' });
  expect(briefed(h.live.framings, before)).toEqual([true, true]);
});

test('a damaged brief fails the turn before anything is prompted', async () => {
  const h = await handingOver();
  const successor = await h.succeed();
  h.conn.prepare("UPDATE item_blobs SET hash = ? WHERE item_id IN (SELECT brief_id FROM lead_handover)").run('0'.repeat(64));
  h.conn.prepare("UPDATE items SET payload_json = '{}' WHERE kind = 'lead_handover'").run();
  const before = h.live.framings.length;

  await h.say(successor, 'Hello');
  expect(h.live.framings).toHaveLength(before);
  expect(turnsOf(h, successor)).toEqual([{ state: 'failed', reason: 'The handover brief of this chat is missing or damaged' }]);
});

test('preparing locks the chat against changes, and a cancel leaves it as it was', async () => {
  let release = (): void => undefined;
  const h = await handingOver(undefined, () => new Promise<void>((resolve) => (release = resolve)));
  const before = h.source();
  const prompts = h.live.prompts.length;
  const attempt = h.handover.start(h.request);
  await until(() => h.live.prompts.length > prompts);

  await expect(rpc(h, 'chat.send', { kind: 'message', sessionId: h.lead, text: 'Meanwhile' })).rejects.toThrow('being handed over');
  await expect(rpc(h, 'chat.update', { set: 'draft', sessionId: h.lead, text: 'typing' })).rejects.toThrow('being handed over');
  await expect(rpc(h, 'chat.compact', { sessionId: h.lead })).rejects.toThrow('being handed over');
  expect(h.handover.cancel(h.lead, 'r1')).toBe(true);
  await expect(attempt?.done).resolves.toEqual({ phase: 'cancelled', reason: 'cancelled' });
  release();

  expect(h.source()).toEqual(before);
  expect(h.conn.prepare("SELECT count(*) AS n FROM sessions WHERE is_primary_lead = 1 AND id <> ?").get(h.lead)).toEqual({ n: 0 });
  await h.say(h.lead, 'Carry on');
  expect(turnsOf(h, h.lead).at(-1)).toEqual({ state: 'done', reason: 'end_turn' });
});

test('a request Lead makes of itself waits for its turn to end, and new owner work cancels it', async () => {
  let release = (): void => undefined;
  const h = await handingOver(({ text }) => (text.startsWith('Hand over') ? new Promise((resolve) => (release = () => resolve({ stopReason: 'end_turn' }))) : Promise.resolve({ stopReason: 'end_turn' })));
  const ask = async (requestId: string, previousRequestId: string | null): Promise<void> => {
    const prompts = h.live.prompts.length;
    await rpc(h, 'chat.send', { kind: 'message', sessionId: h.lead, text: 'Hand over please' });
    await until(() => h.live.prompts.length > prompts);
    const originTurnId = (h.conn.prepare("SELECT id FROM turns WHERE session_id = ? AND state = 'running'").get(h.lead) as { id: number }).id;
    expect(h.handover.start({ ...h.request, requestId, previousRequestId, originTurnId })).toBeNull();
  };

  await ask('r1', null);
  await rpc(h, 'chat.send', { kind: 'message', sessionId: h.lead, text: 'Actually wait' });
  release();
  await h.runner.sent(h.lead);
  expect(h.handover.idle(h.lead)).toBeNull();

  await ask('r2', 'r1');
  release();
  await h.runner.sent(h.lead);
  await expect(h.handover.idle(h.lead)?.done).resolves.toMatchObject({ phase: 'committed' });
});

/** Streams three thoughts, each most of an idle limit of `ms` after the last: well past it in all. Needs fake timers. */
async function thinkPast(ms: number, update: PromptTurn['update']): Promise<void> {
  for (let round = 0; round < 3; round += 1) {
    await vi.advanceTimersByTimeAsync(ms * 0.75);
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking' } });
    for (let pass = 0; pass < 20; pass += 1) await new Promise(setImmediate);
  }
}

test('a /btw turn outlives the idle limit while its runner streams, and ends only after silence', async () => {
  let turn: PromptTurn | undefined;
  const live = runners((asked) => ((turn = asked), new Promise(() => undefined)));
  const engine = await liveEngine(live.spawn);
  const btw = new BtwRunner({ conn: engine.conn, blobs: engine.blobs, spawn: live.spawn, cwd: '/project', subscriptions: () => null });
  made.push({ remove: () => btw.close() });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const side = btw.ask(engine.lead, 'Which task?');
    const state = () => engine.conn.prepare('SELECT state, stop_reason AS reason FROM turns WHERE session_id = ?').get(side);
    await until(() => turn !== undefined);
    await thinkPast(BTW_TIMEOUT_MS, turn!.update);
    expect(state()).toMatchObject({ state: 'running' });
    await vi.advanceTimersByTimeAsync(BTW_TIMEOUT_MS);
    await until(() => live.ended.size === 1);
    expect(state()).toEqual({ state: 'stopped', reason: 'timed out' });
  } finally { vi.useRealTimers(); }
});

test.each(['keeps streaming', 'goes silent'])('a handover is timed out by silence only, for a runner that %s', async (how) => {
  let turn: PromptTurn | undefined;
  let release = (): void => undefined;
  const h = await handingOver(undefined, (asked) => new Promise<void>((resolve) => ((turn = asked), (release = resolve))));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const attempt = h.handover.start(h.request);
    await until(() => turn !== undefined);
    if (how === 'goes silent') {
      await vi.advanceTimersByTimeAsync(HANDOVER_TIMEOUT_MS);
      await expect(attempt?.done).resolves.toMatchObject({ phase: 'failed', reason: 'timeout' });
      return;
    }
    await thinkPast(HANDOVER_TIMEOUT_MS, turn!.update);
    release();
    await expect(attempt?.done).resolves.toMatchObject({ phase: 'committed' });
  } finally { vi.useRealTimers(); }
});
