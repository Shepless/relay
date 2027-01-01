import { RPC_CATALOG, type ArchitectureAuditWriteInput, type CardBinding, type EngineToServer, type QuestionDetailBlock } from '@relay-v3/contract';
import { BlobStore, ItemPayloads, openProjectDatabase, OwnersStore, RoadmapStore } from '@relay-v3/storage';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { AuditStore } from '../architecture/audit-store';
import { architectureHandlers } from '../architecture/service';
import { commit, tempRepo } from '../git/fixture';
import { SessionRecords } from '../acp/records';
import { scriptedAdapters, testRunner, workflow } from '../pipeline/fixture';
import { writeMove } from '../pipeline/fsm';
import { holdGate } from '../views/card-reconciler';
import { ChatReads } from '../views/chat-reads';
import { LEAD_CHAT, seedPrimaryLead } from '../views/fixture';
import { approvalTools, executeApproval } from './approval-tools';
import { composeTools } from './actions';
import { settleQuestions } from './lead-tools';
import { HostBridge } from './preview';
import { saveSliceBatch } from './slice-batch';
import type { ToolCaller } from './server';

const MILESTONE = '00000000-0000-4000-8000-0000000000a1';
const SLICE = '00000000-0000-4000-8000-0000000000b1';
const OTHER = '00000000-0000-4000-8000-0000000000b9';
const DECISION = '00000000-0000-4000-8000-0000000000d1';
const CHAT = '00000000-0000-4000-8000-0000000000c1';
const LEAD: ToolCaller = { role: 'lead', sessionId: LEAD_CHAT, dispatchId: null };
const now = (): number => 42;
/** A playbook with one human gate, as its run keeps it. */
const PLAN = '## Outcome\nDone.\nSimpler because: reuses a path.\n## Acceptance\n- [ ] Done (proof: tests | id: done)';
const PLAYBOOK = JSON.stringify({ title: 'Plan Feature', steps: [{ step_name: 'human_gate', step_type: 'gate', enabled: true }] });

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/**
 * A project folder with a milestone, a slice held on a failure, a chat and a repository folder; a Lead chat
 * whose turn posts what the tools put up, as `ChatRunner.post` does; a host that answers each call; and the
 * pipeline's procedures, recorded.
 */
function project(existingDir?: string, repoDir?: string) {
  const dir = existingDir ?? mkdtempSync(join(tmpdir(), 'relay-approvals-'));
  if (existingDir === undefined) dirs.push(dir);
  const conn = openProjectDatabase(join(dir, 'project.db'), now);
  const blobs = new BlobStore(join(dir, 'blobs'));
  if (existingDir === undefined) seedPrimaryLead(conn, LEAD_CHAT, { state: 'open' });
  const records = new SessionRecords(conn, blobs, {
    sessionId: LEAD_CHAT, agentName: 'Lead', runner: 'claude', model: 'opus', effort: null, speed: null, dispatchId: null,
  }, now);
  const hostCalls: unknown[] = [];
  const pipelineCalls: unknown[] = [];
  const bridge: HostBridge = new HostBridge((message: EngineToServer) => {
    if (message.type !== 'host.call') return;
    hostCalls.push(message.call);
    queueMicrotask(() => bridge.receive({ type: 'host.answer', callId: message.callId, answer: { name: message.call.name, output: { ok: true } } as never }));
  });
  const record = (name: string) => (input: unknown) => (pipelineCalls.push({ name, input }), Promise.resolve({ ok: true as const }));
  let turnId = records.startTurn('user');
  let segment = 0;
  const places = {
    conn, blobs, bridge, projectId: 'p1', snapshots: () => ({ workflows: null, config: null, quota: { subscriptions: [{ id: 'work', label: 'Work', options: [] } as never] } }), repoDir: repoDir ?? join(dir, 'repo'), recordsDir: join(dir, 'records'), now,
    pipeline: {
      'pipeline.resolve': record('pipeline.resolve'), 'pipeline.retry': record('pipeline.retry'), 'release.decide': record('release.decide'), 'chat.end': record('chat.end'), 'git.workspace': () => Promise.resolve({ op: 'list' as const, workspaces: [] }), 'chat.inbox': (input: unknown) => (pipelineCalls.push({ name: 'chat.inbox', input }), Promise.resolve({})),
      'architecture.act': (input: unknown) => (pipelineCalls.push({ name: 'architecture.act', input }), Promise.resolve({ op: 'configure', head: {} as never, result: { configRev: 1 } } as never)),
      'files.delete': (input: { paths: readonly string[] }) => (pipelineCalls.push({ name: 'files.delete', input }), Promise.resolve({ deleted: input.paths, detached: 1, freedBytes: 0 })),
      'files.cleanup': (input: { op: 'preview' | 'run' }) => (pipelineCalls.push({ name: 'files.cleanup', input }), Promise.resolve({
        buckets: {
          unlinkedScreenshots: { count: 3, bytes: 3_145_728 }, unlinkedUploads14d: { count: 0, bytes: 0 },
          unlinkedReportsDesigns: { count: 1, bytes: 1_048_576 }, archivedMilestoneFiles: { count: 0, bytes: 0 },
        },
        retentionDays: 30, ...(input.op === 'run' ? { deleted: 4, freedBytes: 4_194_304 } : {}),
      })),
    },
    post: (_: string, update: Readonly<Record<string, unknown>>) => (records.item(turnId, `question:${turnId}:${++segment}`, 'question', update), true),
  };
  /** The owner's next message: `answers` by each question's wording, as their card sends them. */
  const answer = (answers: Record<string, string>): void => {
    turnId = records.startTurn('user');
    records.item(turnId, `user:${turnId}`, 'user_message', { text: 'answered', answers });
    settleQuestions(conn, blobs, LEAD_CHAT, turnId, now);
    turnId = records.startTurn('user');
  };
  const cards = () => (conn.prepare("SELECT payload_json AS p FROM items WHERE kind = 'question' ORDER BY ordinal").all() as { p: string }[])
    .map(({ p }) => JSON.parse(p) as {
      title: string; detail?: QuestionDetailBlock[]; questionKind: string; state: string; answer: string | null; options: { label: string }[]; binding?: CardBinding;
      approval: { bindings?: CardBinding[]; releaseId?: string | null; targetWorkflowId?: string };
    });
  /** What the newest card binds to: the one target it shows, and every target its approval keeps. */
  const lastBound = () => {
    const card = cards().at(-1);
    return { binding: card?.binding, bindings: card?.approval.bindings };
  };
  const chatState = () => (conn.prepare('SELECT state FROM sessions WHERE id = ?').get(LEAD_CHAT) as { state: string }).state;
  return { dir, conn, places, tools: composeTools(approvalTools(places)), answer, cards, lastBound, chatState, hostCalls, pipelineCalls };
}

function seed(conn: ReturnType<typeof openProjectDatabase>, dir: string): void {
  const roadmap = new RoadmapStore(conn, now);
  roadmap.addMilestone({ id: MILESTONE, title: 'Views', position: 1 });
  roadmap.addSlice({ id: SLICE, milestoneId: MILESTONE, title: 'Board', position: 1 });
  conn.db.exec(`UPDATE slices SET hold_code = 'escalation_exhausted', hold_message = 'The build step failed after 3 attempts', hold_since = 1 WHERE id = '${SLICE}'`);
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, model_id, title, state, created_at, updated_at) VALUES ('${CHAT}', 'Researcher', 'claude', 'opus', 'Notes', 'idle', 1, 1)`);
  mkdirSync(join(dir, 'repo', 'web'), { recursive: true });
  mkdirSync(join(dir, 'records', 'qa'), { recursive: true });
  mkdirSync(join(dir, 'uploads'), { recursive: true });
  writeFileSync(join(dir, 'records', 'qa', 'shot.png'), 'png');
  writeFileSync(join(dir, 'uploads', 'a.txt'), 'text');
}

test('Allow requires a running workflow and accepts a held build only on approval', async () => {
  const p = project();
  seed(p.conn, p.dir);
  const allow = (sliceId: string) => p.tools.slice_run?.({ action: 'settle', decision: 'allow', sliceId }, LEAD);
  await expect(allow(OTHER)).rejects.toThrow('No slice');
  await expect(allow(SLICE)).rejects.toThrow('This slice isn’t paused at a step.');
  expect(p.cards()).toEqual([]);

  p.conn.transaction(() => writeMove(p.conn, { sliceId: SLICE, event: 'queue', to: 'queued', at: now() }));
  testRunner(p.conn, scriptedAdapters().adapters).start(SLICE, workflow('docs'));
  p.conn.transaction(() => writeMove(p.conn, { sliceId: SLICE, event: 'hold', at: now(),
    hold: { code: 'escalation_exhausted', reason: 'The build step failed after 3 attempts' } }));
  await allow(SLICE);
  const cards = p.cards();
  const binding = { kind: 'slice', id: SLICE };
  expect(cards).toMatchObject([{
    questionKind: 'approval', binding, approval: { bindings: [binding] },
    title: 'Skip the failed step in "Board"?',
    detail: [{ kind: 'note', text: expect.stringContaining('failed after 3 attempts') }],
    options: [{ label: 'Allow & continue' }, { label: 'Cancel' }],
  }]);
  expect(p.pipelineCalls).toEqual([]);
  p.answer({ [cards[0]!.title]: 'Allow & continue' });
  await executeApproval(p.places, LEAD_CHAT);
  expect(p.pipelineCalls).toEqual([{ name: 'pipeline.resolve', input: { of: 'failure', sliceId: SLICE, settle: 'accept' } }]);
});

test('an empty merge offers a rebuild on retry and only allows signing off outstanding checks', async () => {
  const p = project();
  seed(p.conn, p.dir);
  const summary = 'Nothing committed to merge: rebuild needed';
  const { adapters } = scriptedAdapters({ merge: [{ outcome: 'failed', failureKind: 'empty_build', summary }] });
  const runner = testRunner(p.conn, adapters);
  p.conn.transaction(() => writeMove(p.conn, { sliceId: SLICE, event: 'queue', to: 'queued', at: now() }));
  runner.start(SLICE, workflow('docs'));
  await runner.run(SLICE);
  const settle = (decision: string) => p.tools.slice_run?.({ action: 'settle', decision, sliceId: SLICE }, LEAD);
  await expect(settle('allow')).rejects.toThrow('cannot be accepted without landing: retry it or put the slice back');
  expect(p.cards()).toEqual([]);
  await settle('switch');
  expect(p.cards()[0]).toMatchObject({
    title: 'Retry the failed step in "Board"?',
    detail: [{ kind: 'note', text: expect.stringContaining(`${summary}\nRelay will use the saved workflow models`) }],
  });

  p.conn.prepare("INSERT INTO acceptance_checks (slice_id, check_key, position, text, proof) VALUES (?, 'manual', 1, 'Owner verified', 'manual')").run(SLICE);
  p.conn.transaction(() => writeMove(p.conn, { sliceId: SLICE, event: 'hold', at: now(),
    hold: { code: 'owner_requested', reason: 'Confirm these checks before merging: Owner verified' } }));
  const pending = await settle('allow');
  expect(pending).toMatchObject({ awaitingOwner: true, sliceId: SLICE, decision: 'checks_sign_off', expectedHold: { since: 42 } });
  expect(await settle('allow')).toEqual(pending);
  expect(await p.tools.slice_run?.({ action: 'settle', decision: 'allow', sliceId: SLICE }, { ...LEAD, sessionId: CHAT })).toEqual(pending);
  expect(p.cards()).toHaveLength(1);

  p.places.post(LEAD_CHAT, { title: 'Old sign-off', state: 'answered', answer: 'Approve checks',
    approval: { tool: 'slice_run', action: 'settle', args: { decision: 'allow', sliceId: SLICE }, approveLabel: 'Approve checks', gate: holdGate(p.conn, SLICE) } });
  expect((await executeApproval(p.places, LEAD_CHAT)).note).toContain('Open the slice to approve checks');
  expect(p.pipelineCalls).toEqual([]);
});

/** An open release of the seeded milestone, waiting at its gate unless `state` says otherwise. */
function openRelease(conn: ReturnType<typeof openProjectDatabase>, state = 'awaiting_gate'): void {
  conn.db.exec(`INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at)
    VALUES ('rel1', '${MILESTONE}', 'k1', 'v1', 'git-tag', '${state}', 1, 1)`);
}

test('each approval action refuses a missing target, else asks on an approval card, and runs its action on the approve click', async () => {
  const p = project();
  seed(p.conn, p.dir);
  openRelease(p.conn);
  const cases = [
    { tool: 'milestone', action: 'remove', missing: { milestoneId: OTHER }, args: { milestoneId: MILESTONE }, approve: 'Remove milestone', bound: [{ kind: 'milestone', id: MILESTONE }] },
    { tool: 'slice', action: 'remove', missing: { sliceId: OTHER }, args: { sliceId: SLICE }, approve: 'Remove slice', bound: [{ kind: 'slice', id: SLICE }] },
    { tool: 'milestone', action: 'release', missing: { milestoneId: OTHER }, args: { milestoneId: MILESTONE }, approve: 'Release', bound: [{ kind: 'release', id: 'rel1' }] },
    { tool: 'subscription', action: 'remove', missing: { subscriptionId: 'gone' }, args: { subscriptionId: 'work' }, approve: 'Remove subscription', bound: [] },
    { tool: 'project', action: 'remove', missing: null, args: { work: 'later', data: 'keep' }, approve: 'Remove project', bound: [] },
    { tool: 'command_run', action: undefined, missing: { command: 'true', summary: 'Escape', cwd: '../..' }, args: { command: 'true', summary: 'Check\nExtra context', cwd: 'web' }, approve: 'Run command', bound: [] },
    // the Lead chat, replying now, is never deleted: assertDeletableChats refuses it before the card
    { tool: 'chat', action: 'delete', missing: { chatIds: [CHAT, LEAD_CHAT] }, args: { chatIds: [CHAT] }, approve: 'Delete chat', bound: [{ kind: 'chat', id: CHAT }] },
    { tool: 'files', action: 'delete', missing: { paths: ['qa/gone.png'] }, args: { paths: ['qa/shot.png'] }, approve: 'Delete file', bound: [{ kind: 'file', id: 'qa/shot.png' }] },
  ];
  // The removals run last, as the slice and its milestone must still be there for the others.
  for (const { tool, action, missing, args, approve, bound } of [...cases.slice(2), ...cases.slice(0, 2).reverse()]) {
    if (tool === 'slice') p.conn.db.exec('DELETE FROM releases'); // a milestone with a release is not removable
    const called = (given: Record<string, unknown>) => p.tools[tool]?.(action === undefined ? given : { action, ...given }, LEAD);
    if (missing) await expect(called(missing)).rejects.toThrow();
    const before = p.cards().length;
    await called(args);
    const card = p.cards().at(-1);
    expect({ tool, posted: p.cards().length - before, kind: card?.questionKind, options: card?.options.map((o) => o.label) })
      .toEqual({ tool, posted: 1, kind: 'approval', options: [approve, 'Cancel'] });
    // One target is the card's shown `binding` and kept in `approval.bindings`; an unbound action carries neither.
    expect({ tool, ...p.lastBound() }).toEqual({ tool, binding: bound[0], bindings: bound.length === 0 ? undefined : bound });
    expect(p.chatState()).toBe('open'); // as seeded: the chat waits on the owner once its turn ends (`ChatRunner.idle`), not while the card is asked
    p.answer({ [card?.title ?? '']: approve });
    expect((await executeApproval(p.places, LEAD_CHAT)).note).toContain(`- ${action === undefined ? tool : `${tool} ${action}`}: `);
  }

  expect(p.pipelineCalls).toEqual([
    { name: 'release.decide', input: { milestoneId: MILESTONE, decision: 'go' } },
    { name: 'chat.end', input: { how: 'delete', sessionIds: [CHAT] } },
    { name: 'files.delete', input: { paths: ['qa/shot.png'] } },
  ]);
  expect(p.cards().find((card) => card.title.includes('Notes'))?.title).toBe('Permanently delete chat "Notes" and all it holds?');
  expect(p.hostCalls).toEqual([
    { name: 'global.subscriptions.change', input: { op: 'remove', id: 'work' } },
    { name: 'global.projects.remove', input: { projectId: 'p1', deleteFiles: false } },
  ]);
  expect(p.cards().find((card) => card.title === 'Check')).toMatchObject({
    detail: [{ kind: 'code', location: 'Run in web', text: 'true' }], answer: 'Run command — `true` exited 0',
  });
  expect(p.conn.prepare('SELECT count(*) AS n FROM milestones').get()).toEqual({ n: 0 });
});

test('owner updates show jobs, changes and literal rules in proposal order', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const base = commit(repo, { 'src/io.ts': 'open(file)' });
  const p = project(undefined, repo);
  onTestFinished(() => p.conn.db.close());
  const io = { id: 'io', job: 'File access', paths: ['src/'], protectedPatterns: ['open('], pureRoots: [] };
  const core = { ...io, id: 'core', job: 'Core', protectedPatterns: ['compute('], pureRoots: [{ path: 'src/', forbiddenPatterns: ['Date.now('] }] };
  const saved = new OwnersStore(p.conn).saveApproved(0, base, [io, core], new Map([[io.id, new Map([['open(', 0]])], [core.id, new Map([['compute(', 0]])]]));
  await p.tools.project?.({ action: 'save_owners', expectedRev: saved.rev, base, rows: [
    io, { ...io, id: 'writes', job: 'File writes', protectedPatterns: ['write('] }, { ...core, job: 'Pure logic', paths: ['logic/'] },
  ] }, LEAD);
  expect(p.cards()[0]).toMatchObject({
    title: 'Update Modules?',
    detail: [{ kind: 'note' }, { kind: 'list', items: [
      { label: 'File access', tag: 'unchanged' },
      { label: 'File writes', tag: 'added', lines: ['Paths: src/', 'Protected patterns: write(', 'Pure folders: None'] },
      { label: 'Pure logic', tag: 'updated', lines: [
        'Previously at position 2', 'Previously called Core', 'Paths: logic/', 'Previous paths: src/', 'Protected patterns: compute(', 'Pure folders: src/ — forbids Date.now(',
      ] },
    ] }],
  });
});

test('owner-approval-save preserves the previous list across a claimed interruption and accepts only a fresh, current approval', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const base = commit(repo, { 'src/io.ts': 'open(file)' });
  const first = project(undefined, repo);
  const row = { id: 'io', job: 'File access', paths: ['src/'], protectedPatterns: ['open('], pureRoots: [] };
  const saved = new OwnersStore(first.conn).saveApproved(0, base, [row], new Map([[row.id, new Map([['open(', 0]])]]));
  const clear = { action: 'save_owners', expectedRev: saved.rev, base, rows: [] };
  const ask = async (p: ReturnType<typeof project>, rows: typeof row[] = []) => {
    await p.tools.project?.({ ...clear, rows }, LEAD);
    return p.cards().at(-1)!.title;
  };
  const title = await ask(first);
  expect(title).toBe('Remove all modules?');
  expect(first.cards().at(-1)?.detail).toEqual([
    { kind: 'note', text: `Revision ${saved.rev} · Base commit ${base}` },
    { kind: 'list', items: [{ label: 'File access', tag: 'removed', lines: [
      'Previously at position 1', 'Paths: src/', 'Protected patterns: open(', 'Pure folders: None',
    ] }] },
  ]);
  first.answer({ [title]: 'Cancel' });
  expect((await executeApproval(first.places, LEAD_CHAT)).ran).toEqual([]);

  first.answer({ [await ask(first)]: 'Approve Modules' });
  const write = ItemPayloads.prototype.write;
  const crash = vi.spyOn(ItemPayloads.prototype, 'write').mockImplementationOnce(function (this: ItemPayloads, ...args) {
    write.apply(this, args);
    throw new Error('Interrupted after claim');
  });
  try {
    await expect(executeApproval(first.places, LEAD_CHAT)).rejects.toThrow('Interrupted after claim');
  } finally {
    crash.mockRestore();
    first.conn.db.close();
  }

  const restarted = project(first.dir, repo);
  onTestFinished(() => restarted.conn.db.close());
  const store = new OwnersStore(restarted.conn);
  const run = () => executeApproval(restarted.places, LEAD_CHAT);
  expect(restarted.cards().at(-1)?.answer).toContain('fresh proposal');
  expect((await run()).ran).toEqual([]);
  expect(store.read()).toEqual(saved);
  const fresh = await ask(restarted);
  const competing = await ask(restarted, [{ ...row, job: 'Other job' }]);
  restarted.answer({ [fresh]: 'Approve Modules' });
  const [once, duplicate] = await Promise.all([run(), run()]);
  expect(once.ran).toEqual([fresh]);
  expect(duplicate.ran).toEqual([]);
  restarted.answer({ [competing]: 'Approve Modules' });
  const failure = 'failed: Modules or target changed. Reload before saving.';
  expect((await run()).note).toContain(failure);
  expect(restarted.cards().at(-1)?.answer).toBe(`Approve Modules — ${failure}`);
  expect(store.read()).toEqual({ configured: true, rev: 2, base, rows: [] });
});

test('project remove with data delete stays owner-card gated: nothing is removed until "Remove and delete files", never on Cancel', async () => {
  const p = project();
  seed(p.conn, p.dir);
  await p.tools.project?.({ action: 'remove', work: 'discard', data: 'delete' }, LEAD);
  const card = p.cards().at(-1);
  expect(card).toMatchObject({
    questionKind: 'approval', title: 'Remove this project from Relay?',
    detail: [{ kind: 'note', text: expect.stringContaining('permanently delete its files on disk') }],
  });
  expect(card?.options.map((option) => option.label)).toEqual(['Remove and delete files', 'Cancel']);
  expect(p.hostCalls).toEqual([]); // putting the card up removes nothing

  p.answer({ [card?.title ?? '']: 'Cancel' });
  await executeApproval(p.places, LEAD_CHAT);
  expect(p.hostCalls).toEqual([]);

  await p.tools.project?.({ action: 'remove', work: 'discard', data: 'delete' }, LEAD);
  p.answer({ [p.cards().at(-1)?.title ?? '']: 'Remove and delete files' });
  await executeApproval(p.places, LEAD_CHAT);
  expect(p.hostCalls).toEqual([{ name: 'global.projects.remove', input: { projectId: 'p1', deleteFiles: true } }]);
});

test('project set_host_access refuses owner-only changes before posting a card and applies allowed changes only on approval', async () => {
  const p = project();
  seed(p.conn, p.dir);
  for (const change of [{ authMode: 'token' }, { listenMode: 'network' }, { cloudflare: { teamDomain: 'team.cloudflareaccess.com' } }, { publicUrl: null, port: 4200 }]) {
    await expect(p.tools.project?.({ action: 'set_host_access', ...change }, LEAD)).rejects.toThrow('only be done by the owner in System Settings → Server & Updates');
  }
  expect(p.cards()).toEqual([]);

  const ask = () => p.tools.project?.({ action: 'set_host_access', port: 4200, previewDomain: 'example.com' }, LEAD);
  await ask();
  const card = p.cards().at(-1);
  expect([card?.questionKind, card?.options.map((option) => option.label)]).toEqual(['approval', ['Change access', 'Cancel']]);
  expect(p.hostCalls).toEqual([]);

  p.answer({ [card?.title ?? '']: 'Cancel' });
  await executeApproval(p.places, LEAD_CHAT);
  expect(p.hostCalls).toEqual([]);

  await ask();
  p.answer({ [p.cards().at(-1)?.title ?? '']: 'Change access' });
  await executeApproval(p.places, LEAD_CHAT);
  expect(p.hostCalls).toEqual([{ name: 'global.host.access', input: { op: 'set', port: 4200, previewDomain: 'example.com' } }]);
});

test('a files delete card names every file and the attachments it will detach, and refuses a path that is no project file', async () => {
  const p = project();
  seed(p.conn, p.dir);
  p.conn.db.exec(`INSERT INTO record_attachments (milestone_id, path, note, created_at) VALUES ('${MILESTONE}', 'qa/shot.png', '', 1)`);
  await expect(p.tools.files?.({ action: 'delete', paths: ['../x'] }, LEAD)).rejects.toThrow('../x is not a project file');
  mkdirSync(join(p.dir, 'records', 'reports', 'folder.md'), { recursive: true });
  await expect(p.tools.files?.({ action: 'delete', paths: ['reports/folder.md'] }, LEAD)).rejects.toThrow('No file at reports/folder.md');
  await p.tools.files?.({ action: 'delete', paths: ['qa/shot.png', 'uploads/a.txt', 'qa/shot.png'] }, LEAD);
  const [card] = p.cards();
  expect(card).toMatchObject({
    title: 'Permanently delete 2 files?',
    detail: [{ kind: 'note', text: 'qa/shot.png\nuploads/a.txt\n1 milestone or slice attachment will be detached.' }],
  });
  expect(card?.approval.bindings).toEqual([{ kind: 'file', id: 'qa/shot.png' }, { kind: 'file', id: 'uploads/a.txt' }]);
  expect(card).not.toHaveProperty('binding');
  p.answer({ [card?.title ?? '']: 'Delete files' });
  expect((await executeApproval(p.places, LEAD_CHAT)).note).toBe('The owner approved, and Relay ran:\n- files delete: deleted 2 files, detached 1 attachment');
});

test('a files cleanup card counts what the chosen buckets hold now, refuses empty ones, and on the owner\'s click runs exactly those buckets', async () => {
  const p = project();
  seed(p.conn, p.dir);
  await expect(p.tools.files?.({ action: 'cleanup', buckets: ['unlinkedUploads14d'] }, LEAD)).rejects.toThrow('Nothing is in unlinkedUploads14d now');
  await expect(p.tools.files?.({ action: 'cleanup', buckets: ['everything'] }, LEAD)).rejects.toThrow('everything is not a bucket');
  await p.tools.files?.({ action: 'cleanup', buckets: ['unlinkedScreenshots', 'unlinkedReportsDesigns', 'unlinkedUploads14d'] }, LEAD);
  const [card] = p.cards();
  expect(card).toMatchObject({
    title: 'Permanently delete 4 files (4.0 MB)?',
    detail: [{ kind: 'note', text: expect.stringContaining('unlinked screenshots, unlinked reports and designs, unlinked uploads over 14 days old') }],
  });
  p.answer({ [card?.title ?? '']: 'Delete files' });
  expect((await executeApproval(p.places, LEAD_CHAT)).note).toBe('The owner approved, and Relay ran:\n- files cleanup: deleted 4 files, freed 4.0 MB');
  expect(p.pipelineCalls.at(-1)).toEqual({ name: 'files.cleanup', input: { op: 'run', buckets: ['unlinkedScreenshots', 'unlinkedReportsDesigns', 'unlinkedUploads14d'] } });
});

test('a card bound to several targets keeps them all on its approval and shows none as one, and settle binds a gate or failure\'s slice or a retried milestone', async () => {
  const p = project();
  seed(p.conn, p.dir);
  const other = '00000000-0000-4000-8000-0000000000c2';
  p.conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, model_id, title, state, created_at, updated_at) VALUES ('${other}', 'Researcher', 'claude', 'opus', 'More notes', 'idle', 1, 1)`);
  await p.tools.chat?.({ action: 'delete', chatIds: [CHAT, other] }, LEAD);
  openRelease(p.conn, 'held');
  const askRetry = () => p.tools.slice_run?.({ action: 'settle', decision: 'switch', milestoneId: MILESTONE }, LEAD);
  await askRetry();
  await askRetry();
  expect(p.cards()).toHaveLength(2);
  p.conn.db.exec(`UPDATE slices SET hold_code = 'waiting_owner', hold_message = 'Waiting' WHERE id = '${SLICE}'`);
  await p.tools.slice_run?.({ action: 'settle', decision: 'approve', sliceId: SLICE }, LEAD);

  const [chats, retry, gate] = p.cards();
  expect(chats).not.toHaveProperty('binding');
  expect(chats?.approval.bindings).toEqual([{ kind: 'chat', id: CHAT }, { kind: 'chat', id: other }]);
  expect(retry?.binding).toEqual({ kind: 'milestone', id: MILESTONE });
  expect(retry).toMatchObject({
    title: 'Retry paused work in "Views"?',
    detail: [{ kind: 'note', text: expect.stringContaining('Slices waiting at approval gates stay paused') }],
  });
  expect(gate).toMatchObject({ title: 'Approve the gate for "Board" and continue?', detail: [{ kind: 'note', text: 'Waiting' }] });
  expect(gate?.binding).toEqual({ kind: 'slice', id: SLICE });

  const approveRetry = async () => {
    p.answer({ [retry!.title]: 'Retry milestone' });
    return (await executeApproval(p.places, LEAD_CHAT)).note;
  };
  // The held release remains, but the slice is now at an owner gate.
  expect(await approveRetry()).toContain('Milestone has moved on');
  await askRetry();
  p.conn.db.exec("UPDATE releases SET state = 'running'; UPDATE releases SET state = 'held'");
  expect(await approveRetry()).toContain('Milestone has moved on');
  expect(p.pipelineCalls).toEqual([]);
  await askRetry();
  expect(await approveRetry()).toContain('trying again');
  expect(p.pipelineCalls).toEqual([{ name: 'pipeline.retry', input: { target: 'milestone', milestoneId: MILESTONE } }]);
});

test('workflow settle_gate asks the owner only about a playbook parked at its gate, and the approve click answers that gate through pipeline.resolve', async () => {
  const p = project();
  const RUN = '00000000-0000-4000-8000-0000000000e1';
  const RUNNING = '00000000-0000-4000-8000-0000000000e2';
  const insert = p.conn.prepare(`INSERT INTO runs (id, objective, pipeline_json, state, workflow_id, workflow_slug, workflow_kind, created_at, updated_at)
    VALUES (?, 'Pick', '${PLAYBOOK}', ?, 'wf', 'plan', 'thinking', 1, 1)`);
  insert.run(RUN, 'awaiting_gate');
  insert.run(RUNNING, 'active');
  const settle = (args: Record<string, unknown>) => p.tools.workflow?.({ action: 'settle_gate', ...args }, LEAD);

  await expect(settle({ runId: RUNNING, approve: true })).rejects.toThrow('is not a playbook waiting at a gate');
  await expect(settle({ runId: OTHER, approve: true })).rejects.toThrow('is not a playbook waiting at a gate');
  await expect(settle({ runId: RUN, approve: true, note: 'x'.repeat(4001) })).rejects.toThrow('note must be at most 4000 characters');
  await expect(settle({ runId: RUN })).rejects.toThrow('approve must be true or false');
  expect(p.cards()).toEqual([]);

  await settle({ runId: RUN, approve: true, note: 'Use option B' });
  await settle({ runId: RUN, approve: false });
  expect(p.cards().map((card) => [card.title, card.options[0]?.label, card.binding])).toEqual([
    ['Approve playbook "Plan Feature" at its gate, and carry on?', 'Approve & continue', { kind: 'playbook', id: RUN }],
    ['Stop playbook "Plan Feature" at its gate?', 'Stop playbook', { kind: 'playbook', id: RUN }],
  ]);

  p.answer({ [p.cards()[0]!.title]: 'Approve & continue' });
  expect((await executeApproval(p.places, LEAD_CHAT)).note).toContain('- workflow settle_gate: approved');
  expect(p.pipelineCalls).toEqual([{ name: 'pipeline.resolve', input: { of: 'playbookGate', runId: RUN, approve: true, note: 'Use option B', expectedGate: { gateStep: 'human_gate', revision: 0 } } }]);
});

test('workflow settle_gate revise asks the owner to send the step before the gate back, needs a note and no approval, and its click forwards revise', async () => {
  const p = project();
  const RUN = '00000000-0000-4000-8000-0000000000e1';
  p.conn.prepare(`INSERT INTO runs (id, objective, pipeline_json, state, workflow_id, workflow_slug, workflow_kind, created_at, updated_at)
    VALUES (?, 'Pick', '${PLAYBOOK}', 'awaiting_gate', 'wf', 'plan', 'thinking', 1, 1)`).run(RUN);
  const settle = (args: Record<string, unknown>) => p.tools.workflow?.({ action: 'settle_gate', runId: RUN, ...args }, LEAD);

  await expect(settle({ approve: true, revise: true, note: 'Redo' })).rejects.toThrow('give approve false');
  await expect(settle({ approve: false, revise: true, note: '  ' })).rejects.toThrow('revise needs a note');
  expect(p.cards()).toEqual([]);

  await settle({ approve: false, revise: true, note: 'Cover rollbacks' });
  expect(p.cards().map((card) => [card.title, card.options[0]?.label])).toEqual([
    ['Send playbook "Plan Feature" back to redo the step before its gate, with your feedback?', 'Redo step'],
  ]);
  p.answer({ [p.cards()[0]!.title]: 'Redo step' });
  expect((await executeApproval(p.places, LEAD_CHAT)).note).toContain('- workflow settle_gate: sent back to redo');
  expect(p.pipelineCalls).toEqual([{ name: 'pipeline.resolve', input: { of: 'playbookGate', runId: RUN, approve: false, revise: true, note: 'Cover rollbacks', expectedGate: { gateStep: 'human_gate', revision: 0 } } }]);
});

test('a chat other than Lead may ask to settle the gate of its own playbook run only', async () => {
  const p = project();
  const [MINE, THEIRS] = ['00000000-0000-4000-8000-0000000000e1', '00000000-0000-4000-8000-0000000000e2'];
  p.conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, title, state, created_at, updated_at) VALUES ('${CHAT}', 'Pair', 'claude', 'Mine', 'open', 1, 1)`);
  const insert = p.conn.prepare(`INSERT INTO runs (id, lead_session_id, objective, pipeline_json, state, workflow_id, workflow_slug, workflow_kind, created_at, updated_at)
    VALUES (?, ?, 'Pick', '${PLAYBOOK}', 'awaiting_gate', 'wf', 'plan', 'thinking', 1, 1)`);
  insert.run(MINE, CHAT);
  insert.run(THEIRS, LEAD_CHAT);
  const chat: ToolCaller = { role: 'chat', sessionId: CHAT, dispatchId: null };
  const settle = (runId: string, caller: ToolCaller) => p.tools.workflow?.({ action: 'settle_gate', runId, approve: true }, caller);

  await expect(settle(THEIRS, chat)).rejects.toThrow('was not started by this chat');
  expect(p.cards()).toEqual([]);
  await expect(settle(MINE, chat)).resolves.toMatchObject({ awaitingOwner: true });
});

test('a release approval is refused, with no card, unless an open release waits at its gate', async () => {
  const p = project();
  seed(p.conn, p.dir);
  const milestone = () => p.tools.milestone?.({ action: 'release', milestoneId: MILESTONE }, LEAD);
  const decide = () => p.tools.release?.({ action: 'decide', milestoneId: MILESTONE, decision: 'go' }, LEAD);
  for (const ask of [milestone, decide]) await expect(ask()).rejects.toThrow('cut a release first');
  openRelease(p.conn, 'pending');
  for (const ask of [milestone, decide]) await expect(ask()).rejects.toThrow('not waiting at its approval gate (it is pending)');
  expect(p.cards()).toEqual([]);
});

test('a release card binds to the open release itself, and a workflow removal card the id of the exact workflow row it was put up for', async () => {
  const p = project();
  seed(p.conn, p.dir);
  openRelease(p.conn);
  vi.spyOn(p.places.bridge, 'host').mockResolvedValue({
    workflows: [{ workflow: { id: 'wf-1', slug: 'custom', title: 'Custom', builtIn: false }, scope: 'global', overridden: false }],
  } as never);
  await p.tools.milestone?.({ action: 'release', milestoneId: MILESTONE }, LEAD);
  await p.tools.release?.({ action: 'decide', milestoneId: MILESTONE, decision: 'go' }, LEAD);
  await p.tools.workflow?.({ action: 'remove', slug: 'custom' }, LEAD);

  expect(p.cards()).toHaveLength(2);
  const [release, workflow] = p.cards();
  expect(release?.approval).toMatchObject({ bindings: [{ kind: 'release', id: 'rel1' }], releaseId: 'rel1' });
  expect(workflow?.binding).toEqual({ kind: 'workflow', id: 'custom' });
  expect(workflow?.approval).toMatchObject({ bindings: [{ kind: 'workflow', id: 'custom' }], targetWorkflowId: 'wf-1' });
});

test('integration mcp_remove checks the server exists, puts up a card, and removes it only on the owner\'s approval', async () => {
  const p = project();
  seed(p.conn, p.dir);
  const host = vi.spyOn(p.places.bridge, 'host').mockResolvedValue({ servers: [{ id: 'm1', name: 'Docs', usedByProjects: 2 }] } as never);
  await expect(p.tools.integration?.({ action: 'mcp_remove', serverId: 'nope' }, LEAD)).rejects.toThrow('No MCP server nope');
  expect(await p.tools.integration?.({ action: 'mcp_remove', serverId: 'm1' }, LEAD))
    .toMatchObject({ awaitingOwner: true, card: 'Remove the MCP server "Docs"?' });
  expect(p.cards()[0]?.detail).toEqual([{ kind: 'note', text: 'Relay will delete its stored credentials. 2 projects use it.' }]);
  const removes = () => host.mock.calls.filter(([, input]) => (input as { op: string }).op === 'remove');
  expect(removes()).toEqual([]);
  p.answer({ [p.cards()[0]!.title]: 'Remove MCP server' });
  await executeApproval(p.places, LEAD_CHAT);
  expect(removes()).toEqual([['integrations.mcp', { op: 'remove', id: 'm1' }]]);
});

test('an approved card put up before M46/07 under a retired tool name is not run, and its answer and Lead\'s note say so', async () => {
  const p = project();
  seed(p.conn, p.dir);
  const title = 'Remove slice "Board"?';
  p.places.post(LEAD_CHAT, {
    sessionUpdate: 'question', title, questionKind: 'approval', state: 'open', answer: null,
    options: [{ id: '1', label: 'Remove slice' }, { id: '2', label: 'Cancel' }], approval: { tool: 'slice_remove', args: { sliceId: SLICE }, approveLabel: 'Remove slice' },
  });
  p.answer({ [title]: 'Remove slice' });

  const retired = 'not run: Relay no longer has this action, so ask for it again';
  expect((await executeApproval(p.places, LEAD_CHAT)).note).toBe(`The owner approved, and Relay ran:\n- slice_remove: ${retired}`);
  expect(p.cards()[0]?.answer).toBe(`Remove slice — ${retired}`);
  expect(p.conn.prepare('SELECT count(*) AS n FROM slices WHERE id = ?').get(SLICE)).toEqual({ n: 1 });
});

test('milestone remove and slice remove refuse a slice past planned or ever run (and a milestone a release), before any card is put up', async () => {
  const p = project();
  seed(p.conn, p.dir);
  const refusal = (kept: number, releases: number) => `has ${kept} slices past planned or run and ${releases} releases`;
  p.conn.db.exec(`UPDATE slices SET state = 'active' WHERE id = '${SLICE}'`);
  await expect(p.tools.milestone?.({ action: 'remove', milestoneId: MILESTONE }, LEAD)).rejects.toThrow(refusal(1, 0));
  await expect(p.tools.slice?.({ action: 'remove', sliceId: SLICE }, LEAD)).rejects.toThrow(`Slice ${SLICE} is active: only a planned slice never run can be removed`);
  // Built and put back: planned again, but its run holds it (runs.slice_id is ON DELETE RESTRICT).
  p.conn.db.exec(`UPDATE slices SET state = 'planned' WHERE id = '${SLICE}';
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at, ended_at) VALUES ('run1', '${SLICE}', 'x', '{}', 'ended', 1, 1, 1)`);
  await expect(p.tools.milestone?.({ action: 'remove', milestoneId: MILESTONE }, LEAD)).rejects.toThrow(refusal(1, 0));
  await expect(p.tools.slice?.({ action: 'remove', sliceId: SLICE }, LEAD)).rejects.toThrow(`Slice ${SLICE} is planned but has run`);
  p.conn.db.exec(`DELETE FROM runs; INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at)
    VALUES ('rel1', '${MILESTONE}', 'k1', 'v1', 'git-tag', 'pending', 1, 1)`);
  await expect(p.tools.milestone?.({ action: 'remove', milestoneId: MILESTONE }, LEAD)).rejects.toThrow(refusal(0, 1));
  expect(p.cards()).toEqual([]);
});

test('an approved slice remove card whose slice was queued since it went up removes nothing', async () => {
  const p = project();
  seed(p.conn, p.dir);
  const { card } = (await p.tools.slice?.({ action: 'remove', sliceId: SLICE }, LEAD)) as { card: string };
  p.conn.db.exec(`UPDATE slices SET state = 'queued' WHERE id = '${SLICE}'`);
  p.answer({ [card]: 'Remove slice' });

  expect((await executeApproval(p.places, LEAD_CHAT)).note).toContain(`- slice remove: failed: Slice ${SLICE} is queued`);
  expect(p.conn.prepare('SELECT count(*) AS n FROM slices').get()).toEqual({ n: 1 });
});

test('milestone remove takes a milestone with its planned slices and decisions on one approval card, shown as a roadmap card in the chat', async () => {
  const p = project();
  seed(p.conn, p.dir);
  new RoadmapStore(p.conn, now).addSlice({ id: OTHER, milestoneId: MILESTONE, title: 'Inbox', position: 2 });
  p.conn.db.exec(`INSERT INTO decisions (id, milestone_id, n, sentence, reason, created_at) VALUES ('${DECISION}', '${MILESTONE}', 1, 'Keep it', 'v2', 1)`);

  const { card } = (await p.tools.milestone?.({ action: 'remove', milestoneId: MILESTONE }, LEAD)) as { card: string };
  expect({ card, cards: p.cards().length }).toEqual({ card: 'Remove milestone "Views" and its 2 planned slices?', cards: 1 });
  p.answer({ [card]: 'Remove milestone' });
  // As in the engine: approvals run as the owner's turn is taken, before its stream opens, so nothing can be posted.
  const settling = { ...p.places, post: () => false };

  expect((await executeApproval(settling, LEAD_CHAT)).note).toBe('The owner approved, and Relay ran:\n- milestone remove: removed with 2 planned slices');
  const left = p.conn.prepare('SELECT (SELECT count(*) FROM milestones) AS milestones, (SELECT count(*) FROM slices) AS slices, (SELECT count(*) FROM decisions) AS decisions').get();
  expect(left).toEqual({ milestones: 0, slices: 0, decisions: 0 });
  const transcript = RPC_CATALOG['chat.transcript'].output.parse(new ChatReads(p.conn, (hash) => p.places.blobs.read(hash)).transcript(LEAD_CHAT, undefined));
  const removed = { op: 'removed', milestoneId: MILESTONE } as const;
  expect(transcript.items?.filter((item) => item.kind === 'roadmap_changes')).toEqual([expect.objectContaining({
    milestones: [{ ...removed, code: null, title: 'Views' }],
    slices: [{ ...removed, sliceId: SLICE, title: 'Board' }, { ...removed, sliceId: OTHER, title: 'Inbox' }],
  })]);
});

test('an approved milestone remove card removes nothing once a slice Lead planned since has joined the milestone', async () => {
  const p = project();
  seed(p.conn, p.dir);
  const { card } = (await p.tools.milestone?.({ action: 'remove', milestoneId: MILESTONE }, LEAD)) as { card: string };
  saveSliceBatch(p.conn, { milestoneId: MILESTONE, slices: [{ title: 'Inbox', plan: PLAN }] }, null, now());
  p.answer({ [card]: 'Remove milestone' });

  expect((await executeApproval(p.places, LEAD_CHAT)).note).toContain(`- milestone remove: failed: milestones ${MILESTONE} is at revision 3, not 2`);
  expect(p.conn.prepare('SELECT count(*) AS n FROM slices').get()).toEqual({ n: 2 });
});

test('milestone release puts a release off or dismisses it at once, with no card; slice_run settle answers a gate only on the owner\'s approval', async () => {
  const p = project();
  seed(p.conn, p.dir);
  expect(await p.tools.milestone?.({ action: 'release', milestoneId: MILESTONE, decision: 'notYet', note: 'After QA' }, LEAD)).toEqual({ done: 'put off' });
  expect(await p.tools.milestone?.({ action: 'release', milestoneId: MILESTONE, decision: 'dismiss' }, LEAD)).toEqual({ done: 'dismissed' });
  await expect(p.tools.milestone?.({ action: 'release', milestoneId: MILESTONE, decision: 'dismiss', note: 'No' }, LEAD)).rejects.toThrow('a note goes with notYet');
  expect(p.cards()).toEqual([]);

  // a slice held on a failure is not at a gate, and a gate's answer or note settles one slice, never a milestone
  await expect(p.tools.slice_run?.({ action: 'settle', decision: 'approve', sliceId: SLICE }, LEAD)).rejects.toThrow('is not waiting at a gate');
  await expect(p.tools.slice_run?.({ action: 'settle', decision: 'approve', milestoneId: MILESTONE }, LEAD)).rejects.toThrow('give its sliceId');
  await expect(p.tools.slice_run?.({ action: 'settle', decision: 'switch', milestoneId: MILESTONE, note: 'Use option B' }, LEAD)).rejects.toThrow('a note settles one slice: give its sliceId');
  await expect(p.tools.slice_run?.({ action: 'settle', decision: 'retry', sliceId: SLICE, milestoneId: MILESTONE }, LEAD)).rejects.toThrow('not both');
  p.conn.prepare('UPDATE slices SET hold_detail_json = ? WHERE id = ?').run(JSON.stringify({
    code: 'escalation_exhausted', stepName: 'build', attempts: 3, lastError: 'Missing build script\nFull log',
  }), SLICE);
  const { card: retryCard } = (await p.tools.slice_run?.({ action: 'settle', decision: 'switch', sliceId: SLICE, note: 'Use option B' }, LEAD)) as { card: string };
  expect(p.cards().at(-1)?.detail).toEqual([{ kind: 'note', text: expect.stringContaining('The build step failed after 3 attempts · Missing build script\nRelay') }]);
  p.answer({ [retryCard]: 'Retry step' });
  expect((await executeApproval(p.places, LEAD_CHAT)).note).toContain('slice_run settle: trying again');
  p.conn.db.exec(`UPDATE slices SET hold_code = 'waiting_owner', hold_message = 'Waiting for approval at gate' WHERE id = '${SLICE}'`);
  const { card } = (await p.tools.slice_run?.({ action: 'settle', decision: 'request_changes', sliceId: SLICE, note: 'Tighten the copy' }, LEAD)) as { card: string };
  expect(p.pipelineCalls).toHaveLength(3);
  p.answer({ [card]: 'Request changes' });
  expect((await executeApproval(p.places, LEAD_CHAT)).note).toContain('slice_run settle: changes requested');

  expect(p.pipelineCalls).toEqual([
    { name: 'release.decide', input: { milestoneId: MILESTONE, decision: 'notYet', note: 'After QA' } },
    { name: 'release.decide', input: { milestoneId: MILESTONE, decision: 'dismiss' } },
    { name: 'pipeline.resolve', input: { of: 'failure', sliceId: SLICE, settle: 'retry', note: 'Use option B' } },
    { name: 'pipeline.resolve', input: { of: 'gate', sliceId: SLICE, approve: false, revise: true, note: 'Tighten the copy' } },
  ]);
});

test('a slice_run settle card answers only the hold it was put up for, never a later gate', async () => {
  const p = project();
  seed(p.conn, p.dir);
  const gateAt = (since: number) => p.conn.db.exec(`UPDATE slices SET hold_code = 'waiting_owner', hold_message = 'Waiting', hold_since = ${since} WHERE id = '${SLICE}'`);
  gateAt(1);
  const { card } = (await p.tools.slice_run?.({ action: 'settle', decision: 'approve', sliceId: SLICE }, LEAD)) as { card: string };
  gateAt(2);
  p.answer({ [card]: 'Approve & continue' });
  expect((await executeApproval(p.places, LEAD_CHAT)).note).toContain('has moved on since this card was put up');
  expect(p.pipelineCalls).toEqual([]);
});

test('a click whose result was lost to a crash reads as unconfirmed after a restart, and is never run again', async ({ onTestFinished }) => {
  const first = project();
  seed(first.conn, first.dir);
  const { card } = (await first.tools.slice?.({ action: 'remove', sliceId: SLICE }, LEAD)) as { card: string };
  first.answer({ [card]: 'Remove slice' });
  const write = ItemPayloads.prototype.write;
  const crash = vi.spyOn(ItemPayloads.prototype, 'write').mockImplementationOnce(function (this: ItemPayloads, ...args) {
    write.apply(this, args);
    throw new Error('Interrupted after claim');
  });
  try {
    await expect(executeApproval(first.places, LEAD_CHAT)).rejects.toThrow('Interrupted after claim');
  } finally {
    crash.mockRestore();
    first.conn.db.close();
  }

  const restarted = project(first.dir);
  onTestFinished(() => restarted.conn.db.close());
  expect(await executeApproval(restarted.places, LEAD_CHAT)).toEqual({ note: '', ran: [] });
  expect(restarted.cards()).toMatchObject([{ state: 'answered', answer: 'Action unconfirmed. Check the current state before trying again.' }]);
  expect(restarted.conn.prepare('SELECT count(*) AS n FROM slices').get()).toEqual({ n: 1 });
});

test('each System Architecture card changes nothing until approved, then sends exactly what the owner saw, with its revision', async () => {
  const p = project();
  const id = 'a'.repeat(64);
  const expected = { rev: 3, snapshot: 'b'.repeat(64), status: 'open' };
  const fixRef = 'c'.repeat(40);
  const store = new AuditStore(p.conn, 'p1');
  let issueRev = expected.rev;
  const sent: { op: string }[] = [];
  const act = vi.fn(async (input: ArchitectureAuditWriteInput) => {
    sent.push(input);
    if (input.op === 'configure') return { op: input.op, result: { configRev: store.configure(input, now()) } };
    if ('expected' in input && input.expected.rev !== issueRev) throw new Error('stale_issue');
    return { op: input.op, result: { state: 'queued' } };
  });
  const service = { act, get: vi.fn() } as unknown as Parameters<typeof architectureHandlers>[0];
  Object.assign(p.places.pipeline, architectureHandlers(service));
  const cases = [
    { action: 'configure', args: { expectedRev: 0, enabled: true, afterMilestone: true }, approve: 'Save settings', outcome: 'saved (revision 42)' },
    { action: 'resume', args: { runId: 'run-1', expectedRev: 5 }, approve: 'Resume review', outcome: 'resumed (queued)' },
    { action: 'ignore', args: { id, expected, reason: 'Planned rewrite', expiresOn: '2027-02-01' }, approve: 'Ignore issue', outcome: 'ignored until 2027-02-01' },
    { action: 'resolve', args: { id, expected, reason: 'Fixed', fixRef }, approve: 'Mark resolved', outcome: 'resolved at ccccccc' },
    { action: 'reopen', args: { id, expected: { ...expected, status: 'ignored' } }, approve: 'Reopen issue', outcome: 'reopened' },
  ];
  const ask = async ({ action, args }: { readonly action: string; readonly args: object }) =>
    ((await p.tools.architecture?.({ action, ...args }, LEAD)) as { card: string }).card;
  for (const each of cases) {
    const before = sent.length;
    p.answer({ [await ask(each)]: 'Cancel' });
    await executeApproval(p.places, LEAD_CHAT);
    expect(sent).toHaveLength(before);
    p.answer({ [await ask(each)]: each.approve });
    await executeApproval(p.places, LEAD_CHAT);
    expect(sent.slice(before)).toEqual([{ op: each.action, ...each.args }]);
    expect(p.cards().at(-1)?.answer).toBe(`${each.approve} — ${each.outcome}`);
  }
  expect(store.settings()).toMatchObject({ enabled: true, afterMilestone: true, configRev: 42 });

  // Approved after someone else changed the settings or the issue: refused in plain words, nothing overwritten.
  issueRev += 1;
  for (const [stale, answer] of [
    [{ action: 'configure', args: { expectedRev: 0, enabled: false, afterMilestone: false } }, 'Turn off — failed: Settings have changed.'],
    [cases[2]!, 'Ignore issue — failed: This issue has changed.'],
  ] as const) {
    p.answer({ [await ask(stale)]: answer.split(' — ')[0]! });
    await executeApproval(p.places, LEAD_CHAT);
    expect(p.cards().at(-1)?.answer).toContain(answer);
  }
  expect(store.settings()).toMatchObject({ enabled: true, configRev: 42 });
});

test('only the exact approve answer runs, once: Cancel, an unanswered card or other words run nothing, and settling again runs nothing', async () => {
  const p = project();
  seed(p.conn, p.dir);
  const titles: string[] = [];
  for (const [tool, args] of [
    ['slice', { action: 'remove', sliceId: SLICE }], ['milestone', { action: 'remove', milestoneId: MILESTONE }],
    ['milestone', { action: 'release', milestoneId: MILESTONE }], ['chat', { action: 'delete', chatIds: [CHAT] }],
  ] as const) {
    if (tool === 'milestone' && args.action === 'release') openRelease(p.conn); // opened here: a milestone with a release is not removable
    titles.push(((await p.tools[tool]?.(args, LEAD)) as { card: string }).card);
  }
  const [slice, reset, release, remove] = titles as [string, string, string, string];
  // The release card stays open: the owner's message answers other cards and sends nothing for it.
  p.answer({ [slice]: 'Remove slice', [reset]: 'Cancel', [remove]: 'Delete chat please' });

  expect(await executeApproval(p.places, LEAD_CHAT)).toEqual({ note: 'The owner approved, and Relay ran:\n- slice remove: removed', ran: [slice] });
  expect((await executeApproval(p.places, LEAD_CHAT)).note).toBe('');
  expect(p.conn.prepare('SELECT count(*) AS n FROM slices').get()).toEqual({ n: 0 });
  expect({ host: p.hostCalls, pipeline: p.pipelineCalls }).toEqual({ host: [], pipeline: [] });
  expect(p.cards().map(({ title, state, answer }) => ({ title, state, answer }))).toEqual([
    { title: slice, state: 'answered', answer: 'Remove slice — removed' },
    { title: reset, state: 'answered', answer: 'Cancel' },
    { title: release, state: 'open', answer: null },
    { title: remove, state: 'answered', answer: 'Delete chat please' },
  ]);
});

test('a card put up before an engine restart runs once when approved after it, however often it is settled', async () => {
  const first = project();
  seed(first.conn, first.dir);
  const { card } = (await first.tools.command_run?.({ command: 'echo ran >> ran.txt', summary: 'Mark it' }, LEAD)) as { card: string };
  first.conn.db.close();

  const restarted = project(first.dir);
  restarted.answer({ [card]: 'Run command' });
  const [once, again] = (await Promise.all([executeApproval(restarted.places, LEAD_CHAT), executeApproval(restarted.places, LEAD_CHAT)])).map((run) => run.note);

  expect([once, again]).toEqual(['The owner approved, and Relay ran:\n- command_run: `echo ran >> ran.txt` exited 0', '']);
  expect((await executeApproval(restarted.places, LEAD_CHAT)).note).toBe('');
  expect(readFileSync(join(first.dir, 'repo', 'ran.txt'), 'utf8')).toBe('ran\n');
});

test('an approved command_run does not inherit NODE_ENV from the server, so npm ci keeps devDependencies', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  try {
    const p = project();
    seed(p.conn, p.dir);
    const { card } = (await p.tools.command_run?.({ command: 'echo "[${NODE_ENV-unset}]"', summary: 'Show env' }, LEAD)) as { card: string };
    p.answer({ [card]: 'Run command' });
    expect((await executeApproval(p.places, LEAD_CHAT)).note).toContain('exited 0:\n[unset]');
  } finally {
    vi.unstubAllEnvs();
  }
});

test('an approved command_run tells its command and exit code, then its output, naming stdout and stderr only when both wrote', async () => {
  const p = project();
  seed(p.conn, p.dir);
  const commands = ['echo out', 'echo err >&2', 'echo out; echo err >&2', 'echo bad >&2; exit 3'];
  const titles: string[] = [];
  for (const command of commands) titles.push(((await p.tools.command_run?.({ command, summary: command }, LEAD)) as { card: string }).card);
  p.answer(Object.fromEntries(titles.map((title) => [title, 'Run command'])));

  expect((await executeApproval(p.places, LEAD_CHAT)).note).toBe([
    'The owner approved, and Relay ran:',
    '- command_run: `echo out` exited 0:\nout',
    '- command_run: `echo err >&2` exited 0:\nerr',
    '- command_run: `echo out; echo err >&2` exited 0:\nstdout:\nout\nstderr:\nerr',
    '- command_run: `echo bad >&2; exit 3` exited 3:\nbad',
  ].join('\n'));
});

/** Runs `command` as an approved command_run held to `commandLimitMs`, answering the note of what ran. */
async function runApprovedCommand(command: string, commandLimitMs: number): Promise<string> {
  const p = project();
  seed(p.conn, p.dir);
  const { card } = (await p.tools.command_run?.({ command, summary: 'Run it' }, LEAD)) as { card: string };
  p.answer({ [card]: 'Run command' });
  return (await executeApproval({ ...p.places, commandLimitMs }, LEAD_CHAT)).note;
}

const alive = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

test('a command_run past its limit kills its whole process group and says it timed out', async () => {
  const note = await runApprovedCommand('sleep 30 & echo $!; wait', 200);
  expect(note).toContain('exited 1');
  expect(note).toContain('Timed out after 0.2 s');
  const pid = Number(/stdout:\n(\d+)/.exec(note)?.[1]);
  await vi.waitFor(() => expect(alive(pid)).toBe(false));
});

test('a command_run settles though a process that left its group still holds its output open', async () => {
  // a grandchild in a group of its own, inheriting both pipes, which outlives the shell
  const escape = `const c = require('node:child_process').spawn('sleep', ['30'], { detached: true, stdio: 'inherit' }); console.log(c.pid); c.unref();`;
  const note = await runApprovedCommand(`"${process.execPath}" -e "${escape}"`, 60_000);
  const pid = Number(/exited 0:\n(\d+)/.exec(note)?.[1]);
  try {
    expect(alive(pid)).toBe(true);
  } finally {
    process.kill(pid, 'SIGKILL');
  }
});
