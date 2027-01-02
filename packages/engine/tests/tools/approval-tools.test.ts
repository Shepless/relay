import { type CardBinding, type EngineToServer, type QuestionDetailBlock, type RpcHandlerMap, type SessionId } from '@relay-v3/contract';
import { BlobStore, ItemPayloads, openProjectDatabase, OwnersStore, RoadmapStore } from '@relay-v3/storage';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { SessionRecords } from '../../src/acp/records';
import type { RunnerProcess } from '../../src/execution/agent-launch';
import { ChatRunner, EngineSession, serveLoopback, ToolServer } from '../../src/index';
import { writeMove } from '../../src/pipeline/fsm';
import { ReminderEngine } from '../../src/pipeline/reminders';
import { LEAD_INSTRUCTIONS } from '../../src/pipeline/step-prompts';
import { composeTools } from '../../src/tools/actions';
import { approvalTools, executeApproval } from '../../src/tools/approval-tools';
import { assembleLeadTools, settleQuestions } from '../../src/tools/lead-tools';
import { HostBridge } from '../../src/tools/preview';
import { saveSliceBatch } from '../../src/tools/slice-batch';
import type { ToolCaller } from '../../src/tools/server';
import { holdGate } from '../../src/views/card-reconciler';
import { mockRunner, toolTokenOf } from '../_helpers/acp';
import { commit, tempRepo } from '../_helpers/git';
import { scriptedAdapters, testRunner, workflow } from '../_helpers/pipeline';
import { LEAD_CHAT, rpc, seedPrimaryLead } from '../_helpers/views';

const MILESTONE = '00000000-0000-4000-8000-0000000000a1';
const SLICE = '00000000-0000-4000-8000-0000000000b1';
const OTHER = '00000000-0000-4000-8000-0000000000b9';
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

test('files delete and cleanup cards refuse what is not a project file or is empty, and the click runs exactly what the card named', async () => {
  {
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
  }

  {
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
  }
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

test('an approved card acts only on what it was put up for: a queued slice, a milestone that gained a slice and a later gate are left alone', async () => {
  {
    const p = project();
    seed(p.conn, p.dir);
    const { card } = (await p.tools.slice?.({ action: 'remove', sliceId: SLICE }, LEAD)) as { card: string };
    p.conn.db.exec(`UPDATE slices SET state = 'queued' WHERE id = '${SLICE}'`);
    p.answer({ [card]: 'Remove slice' });

    expect((await executeApproval(p.places, LEAD_CHAT)).note).toContain(`- slice remove: failed: Slice ${SLICE} is queued`);
    expect(p.conn.prepare('SELECT count(*) AS n FROM slices').get()).toEqual({ n: 1 });
  }

  {
    const p = project();
    seed(p.conn, p.dir);
    const { card } = (await p.tools.milestone?.({ action: 'remove', milestoneId: MILESTONE }, LEAD)) as { card: string };
    saveSliceBatch(p.conn, { milestoneId: MILESTONE, slices: [{ title: 'Inbox', plan: PLAN }] }, null, now());
    p.answer({ [card]: 'Remove milestone' });

    expect((await executeApproval(p.places, LEAD_CHAT)).note).toContain(`- milestone remove: failed: milestones ${MILESTONE} is at revision 3, not 2`);
    expect(p.conn.prepare('SELECT count(*) AS n FROM slices').get()).toEqual({ n: 2 });
  }

  {
    const p = project();
    seed(p.conn, p.dir);
    const gateAt = (since: number) => p.conn.db.exec(`UPDATE slices SET hold_code = 'waiting_owner', hold_message = 'Waiting', hold_since = ${since} WHERE id = '${SLICE}'`);
    gateAt(1);
    const { card } = (await p.tools.slice_run?.({ action: 'settle', decision: 'approve', sliceId: SLICE }, LEAD)) as { card: string };
    gateAt(2);
    p.answer({ [card]: 'Approve & continue' });
    expect((await executeApproval(p.places, LEAD_CHAT)).note).toContain('has moved on since this card was put up');
    expect(p.pipelineCalls).toEqual([]);
  }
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

test('an approved command_run tells its command and exit code, then its output, naming stdout and stderr only when both wrote, without the server\'s NODE_ENV', async ({ onTestFinished }) => {
  vi.stubEnv('NODE_ENV', 'production'); // npm ci must still keep devDependencies
  onTestFinished(() => void vi.unstubAllEnvs());
  const p = project();
  seed(p.conn, p.dir);
  const commands = ['echo out', 'echo err >&2', 'echo out; echo err >&2', 'echo bad >&2; exit 3', 'echo "[${NODE_ENV-unset}]"'];
  const titles: string[] = [];
  for (const command of commands) titles.push(((await p.tools.command_run?.({ command, summary: command }, LEAD)) as { card: string }).card);
  p.answer(Object.fromEntries(titles.map((title) => [title, 'Run command'])));

  expect((await executeApproval(p.places, LEAD_CHAT)).note).toBe([
    'The owner approved, and Relay ran:',
    '- command_run: `echo out` exited 0:\nout',
    '- command_run: `echo err >&2` exited 0:\nerr',
    '- command_run: `echo out; echo err >&2` exited 0:\nstdout:\nout\nstderr:\nerr',
    '- command_run: `echo bad >&2; exit 3` exited 3:\nbad',
    '- command_run: `echo "[${NODE_ENV-unset}]"` exited 0:\n[unset]',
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


test('a command_run always settles: its limit kills the whole process group, and a process that left the group cannot hold it open', async () => {
  {
    const note = await runApprovedCommand('sleep 30 & echo $!; wait', 200);
    expect(note).toContain('exited 1');
    expect(note).toContain('Timed out after 0.2 s');
    const pid = Number(/stdout:\n(\d+)/.exec(note)?.[1]);
    await vi.waitFor(() => expect(alive(pid)).toBe(false));
  }

  {
    // a grandchild in a group of its own, inheriting both pipes, which outlives the shell
    const escape = `const c = require('node:child_process').spawn('sleep', ['30'], { detached: true, stdio: 'inherit' }); console.log(c.pid); c.unref();`;
    const note = await runApprovedCommand(`"${process.execPath}" -e "${escape}"`, 60_000);
    const pid = Number(/exited 0:\n(\d+)/.exec(note)?.[1]);
    try {
      expect(alive(pid)).toBe(true);
    } finally {
      process.kill(pid, 'SIGKILL');
    }
  }
});

describe('a Lead chat', () => {
/** The MCP server a runner is told to start in `session/new`, as ACP gives it. */
interface McpServer {
  readonly name: string;
  readonly command: string;
  readonly args: string[];
  readonly env: { name: string; value: string }[];
}

/** What a runner's turn can do: call the Lead tools under its own token. */
interface Turn {
  readonly tools: ToolServer;
  readonly token: string;
}

const made: { remove: () => void | Promise<void> }[] = [];
afterEach(async () => {
  for (const entry of made.splice(0).reverse()) await entry.remove();
});


const OLD = '00000000-0000-4000-8000-0000000000a1';
const SLICE = '00000000-0000-4000-8000-000000000001';


/**
 * An engine wired as `main.ts` wires it: every Lead tool served on loopback, approved cards run as the owner's message
 * is taken. Its chats run in memory, its primary Lead chat open on `opus`; the runner is scripted by `onPrompt`.
 */
async function leadEngine(onPrompt: (turn: Turn) => Promise<void>) {
  const prompts: string[] = [];
  const opened: { method: string; relayMcp: McpServer; token: string }[] = [];
  const spawnRunner = (): RunnerProcess => {
    let relayMcp: McpServer = { name: '', command: '', args: [], env: [] };
    const live = mockRunner(6000, {
      notification: () => undefined,
      request: async (method, params) => {
        if (method === 'initialize') return { agentCapabilities: { loadSession: true } };
        if (method === 'session/new' || method === 'session/load') {
          relayMcp = (params as { mcpServers: McpServer[] }).mcpServers[0] ?? relayMcp;
          // the token is read while the session is open: its token file goes with it
          opened.push({ method, relayMcp, token: toolTokenOf(relayMcp.env) });
          return { sessionId: 'thread-1', configOptions: [{ id: 'model', category: 'model' }] };
        }
        if (method !== 'session/prompt') return {};
        prompts.push((params as { prompt: { text: string }[] }).prompt[0]?.text ?? '');
        const token = toolTokenOf(relayMcp.env);
        await onPrompt({ tools, token });
        return { stopReason: 'end_turn' };
      },
    });
    return live.child;
  };
  const dir = mkdtempSync(join(tmpdir(), 'relay-lead-'));
  const conn = openProjectDatabase(join(dir, 'project.db'), () => 1);
  const blobs = new BlobStore(join(dir, 'blobs'));
  const sent: EngineToServer[] = [];
  let waiting: { type: EngineToServer['type']; resolve: (message: EngineToServer) => void }[] = [];
  const send = (message: EngineToServer): void => {
    sent.push(message);
    waiting = waiting.filter((each) => (each.type === message.type ? (each.resolve(message), false) : true));
  };
  /** The next message of `type` the engine sends to the server. */
  const next = (type: EngineToServer['type']): Promise<EngineToServer> => new Promise((resolve) => void waiting.push({ type, resolve }));
  const bridge = new HostBridge(send);
  // The runner is mocked, so relay-mcp is named but never started.
  const mcp = { get server(): ToolServer { return tools; }, url: '', mcpCommand: [process.execPath, 'relay-mcp.mjs'] };
  const runner: ChatRunner = new ChatRunner({
    conn, blobs, spawn: spawnRunner, cwd: '/project', now: () => 42, subscriptions: () => null, tools: mcp,
    executeApproval: (sessionId, only) => assembled.executeApproval(sessionId, only),
  });
  /** Each pipeline procedure an approved card reached. */
  const pipeline: string[] = [];
  const handlers: Partial<RpcHandlerMap> = { 'pipeline.retry': () => (pipeline.push('pipeline.retry'), Promise.resolve({ ok: true })) };
  const assembled = assembleLeadTools({
    hostInbox: (input) => bridge.host('host.inbox', input),
    reminders: new ReminderEngine({ conn, blobs, now: () => 42 }),
    conn, blobs, repoDir: dir, recordsDir: join(dir, 'records'), post: (sessionId, update) => runner.post(sessionId, update), 
    snapshots: () => session.snapshots, now: () => 42, bridge, projectId: 'p1', procedures: { answer: (name, input) => session.answer(name, input) },
    worktrees: { remove: () => Promise.resolve(), toolsEnv: () => Promise.resolve({}) },
  });
  const tools = new ToolServer(assembled.handlers);
  const session: EngineSession = new EngineSession({
    conn, blobs, repoDir: dir, recordsDir: join(dir, 'records'), send, runner, bridge, tools: assembled, handlers, version: '3.0.0', onClosed: () => undefined, now: () => 42,
  });
  made.push({
    remove: async () => {
      await session.drain().catch(() => undefined); // a test may have drained or closed the database already
      if (conn.db.isOpen) conn.db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  });
  const loopback = await serveLoopback(tools);
  mcp.url = loopback.url;
  made.push({ remove: () => loopback.close() });
  const engine = { session, sent };
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  await rpc(engine, 'chat.update', { set: 'option', sessionId, key: 'model', value: 'opus' });
  const lead = sessionId as SessionId;
  const sendChat = async (input: Parameters<typeof rpc<'chat.send'>>[2]): Promise<void> => {
    await rpc(engine, 'chat.send', input);
    await runner.sent(lead);
  };
  return {
    session, sent, next, conn, bridge, lead, dir, send: sendChat, stop: () => runner.stopped(lead), idle: () => runner.sent(lead), prompts, opened,
    tools: () => tools, pipeline,
    approve: (only: ReadonlySet<number>) => assembled.executeApproval(lead, only),
  };
}

test('every Lead session, new or loaded, is given relay-mcp with its own token and logs its Relay tools without it; only the fresh thread is told Lead\'s role', async () => {
  const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  try {
    const engine = await leadEngine(async () => undefined);

    await engine.send({ kind: 'message', sessionId: engine.lead, text: 'Plan the views' });
    await engine.stop();
    await engine.send({ kind: 'message', sessionId: engine.lead, text: 'And the board' });

    const logged = info.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(engine.opened.map(({ method }) => method)).toEqual(['session/new', 'session/load']);
    const tokens = engine.opened.map(({ token }) => token);
    for (const { relayMcp } of engine.opened) expect(relayMcp).toMatchObject({ name: 'relay', env: expect.arrayContaining([{ name: 'RELAY_TOOL_URL', value: expect.any(String) }]) });
    expect(new Set(tokens).size).toBe(2);
    for (const token of tokens) {
      expect(token).not.toBe('');
      expect(logged).not.toContain(token);
    }
    const lines = [...logged.matchAll(/lead session \S+ started on \S+ with relay-mcp tools: (.*)/g)].map((match) => match[1]?.split(', ') ?? []);
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).toEqual(expect.arrayContaining(['ai_tools', 'roadmap', 'ask_user']));
    const [first, second] = engine.prompts;
    expect(first).toContain(`${LEAD_INSTRUCTIONS}\n\nPlan the views`);
    expect(second).toBe('And the board');
  } finally {
    info.mockRestore();
  }
});

test('a steer while an approved card runs is folded into the turn it approved, which then prompts Lead once with both', async () => {
  let asked = false;
  const engine = await leadEngine(async ({ tools, token }) => {
    if (!asked) asked = (await tools.call(token, 'project', { action: 'remove', work: 'later', data: 'keep' })).ok;
  });
  await engine.send({ kind: 'message', sessionId: engine.lead, text: 'Remove the project' });
  const card = engine.conn.prepare("SELECT json_extract(payload_json, '$.title') AS title FROM items WHERE kind = 'question'").get() as { title: string };

  // The owner's click runs the removal on the host; while it waits, the owner steers.
  const removing = engine.next('host.call');
  await rpc(engine, 'chat.send', { kind: 'answer', sessionId: engine.lead, answers: { [card.title]: 'Remove project' } });
  const { callId } = (await removing) as { callId: number };
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: engine.lead, text: 'Also tidy up' });
  const [steer] = (await rpc(engine, 'chat.queue', { op: 'list', sessionId: engine.lead })).queued;
  await rpc(engine, 'chat.queue', { op: 'steerNow', sessionId: engine.lead, turnId: steer?.turnId ?? 0 });
  await new Promise(setImmediate); // the steer is settled before the host answers
  await engine.session.receive({ type: 'host.answer', callId, answer: { name: 'global.projects.remove', output: { ok: true } } });
  await engine.idle();

  expect(engine.prompts).toHaveLength(2);
  expect(engine.prompts[1]).toMatch(/^The owner approved, and Relay ran:\n- project remove: removed\n\n[\s\S]*Also tidy up/);
  expect(engine.conn.prepare('SELECT state FROM turns WHERE session_id = ? ORDER BY ordinal').all(engine.lead)).toEqual([{ state: 'done' }, { state: 'done' }]);
});

test('a plain owner message supersedes prior open non-approval ask_user cards as skipped while approval cards stay open through plain and dequeued messages, and answered mid-turn settle on the card and reach Lead once its turn ends', async () => {
  const OTHER = '00000000-0000-4000-8000-000000000002';
  let prompted = 0;
  let release = (): void => undefined;
  const engine = await leadEngine(async ({ tools, token }) => {
    prompted += 1;
    // An ask_user wizard is one card, the approvals of the next turn another.
    if (prompted === 1) await tools.call(token, 'ask_user', { questions: [{ question: 'Which view?', options: ['Needs', 'Board'] }, { question: 'Anything else?' }] });
    if (prompted === 2) {
      await tools.call(token, 'slice', { action: 'remove', sliceId: SLICE });
      await tools.call(token, 'slice_run', { action: 'settle', decision: 'switch', milestoneId: OLD });
    }
    // The third turn is held: what the owner does meanwhile is done while Lead is still replying.
    if (prompted === 3) await new Promise<void>((resolve) => (release = resolve));
  });
  const roadmap = new RoadmapStore(engine.conn, () => 1);
  roadmap.addMilestone({ id: OLD, title: 'Views', position: 1 });
  roadmap.addSlice({ id: SLICE, milestoneId: OLD, title: 'Board', position: 1 });
  roadmap.addSlice({ id: OTHER, milestoneId: OLD, title: 'Inbox', position: 2 });
  const { conn, lead } = engine;
  const cards = () => (conn.prepare(`SELECT json_extract(payload_json, '$.title') AS title, json_extract(payload_json, '$.state') AS state,
    json_extract(payload_json, '$.answer') AS answer, json_extract(payload_json, '$.approval.settledAt') AS settledAt FROM items WHERE kind = 'question' ORDER BY ordinal`)
    .all() as { title: string; state: string; answer: string | null; settledAt: number | null }[]);
  const slices = () => conn.prepare('SELECT id FROM slices ORDER BY id').all();
  const queued = async () => (await rpc(engine, 'chat.queue', { op: 'list', sessionId: lead })).queued.map((message) => message.text);
  const bubbles = async () => ((await rpc(engine, 'chat.transcript', { sessionId: lead })).items ?? [])
    .flatMap((item) => (item.kind === 'user_message' ? [item.text] : []));

  await engine.send({ kind: 'message', sessionId: lead, text: 'Tidy the views' });
  // A plain message supersedes prior open non-approval ask_user cards as skipped; it creates the two approval cards in its reply.
  await engine.send({ kind: 'message', sessionId: lead, text: 'Before that, what is left?' });
  const [, , removeCard = '', retryCard = ''] = cards().map(({ title }) => title);
  expect(cards().map(({ state, settledAt }) => ({ state, settledAt }))).toEqual([
    { state: 'skipped', settledAt: null },
    { state: 'skipped', settledAt: null },
    { state: 'open', settledAt: null },
    { state: 'open', settledAt: null },
  ]);
  expect(slices()).toHaveLength(2);
  expect(engine.pipeline).toEqual([]);

  const holding = rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Keep going' }).then(() => engine.idle());
  await vi.waitFor(() => expect(prompted).toBe(3));
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Never mind this' });
  const [dequeued] = (await rpc(engine, 'chat.queue', { op: 'list', sessionId: lead })).queued;
  await rpc(engine, 'chat.queue', { op: 'remove', sessionId: lead, turnId: dequeued?.turnId ?? 0 });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'And then this' });
  // Approval cards stay open through plain and queued-then-removed messages.
  expect(cards().map(({ state }) => state)).toEqual(['skipped', 'skipped', 'open', 'open']);

  // Answered while Lead's turn still runs: open approval cards settle on themselves at once, and their answers stay out of the editable queue.
  await rpc(engine, 'chat.send', { kind: 'answer', sessionId: lead, answers: { [removeCard]: 'Remove slice' } });
  await rpc(engine, 'chat.send', { kind: 'answer', sessionId: lead, answers: { [retryCard]: 'Cancel' } });
  // Already-skipped ask_user cards stay skipped when an old answer arrives.
  await rpc(engine, 'chat.send', { kind: 'answer', sessionId: lead, answers: { 'Which view?': 'Needs' } });
  await rpc(engine, 'chat.send', { kind: 'answer', sessionId: lead, answers: { 'decision-7': 'Ship the board first' } });
  expect(cards()).toEqual([
    { title: 'Which view?', state: 'skipped', answer: null, settledAt: null },
    { title: 'Anything else?', state: 'skipped', answer: null, settledAt: null },
    { title: removeCard, state: 'answered', answer: 'Remove slice', settledAt: null },
    { title: retryCard, state: 'answered', answer: 'Cancel', settledAt: null },
  ]);
  expect(await queued()).toEqual(['And then this']); // mid-turn-panel-answer-not-queued-prose
  for (const turnId of (conn.prepare("SELECT id FROM turns WHERE source = 'answer'").all() as { id: number }[]).map(({ id }) => id)) {
    await expect(rpc(engine, 'chat.queue', { op: 'edit', sessionId: lead, turnId, text: 'x', attachments: [] })).rejects.toThrow('already been sent');
    await expect(rpc(engine, 'chat.queue', { op: 'steerNow', sessionId: lead, turnId })).rejects.toThrow('already been sent');
    await expect(rpc(engine, 'chat.queue', { op: 'remove', sessionId: lead, turnId })).rejects.toThrow('already been sent');
  }
  expect(slices()).toHaveLength(2);

  // Once the turn ends: the plain message runs nothing approved; the answers then go to Lead together, the approved card run once (input-panels-remain-actionable).
  release();
  await holding;
  await engine.idle();
  expect(engine.prompts.slice(3)).toHaveLength(2);
  expect(engine.prompts[3]).toBe('And then this');
  const answered = engine.prompts[4] ?? '';
  expect(answered).toMatch(/^The owner approved, and Relay ran:\n- slice remove: removed\n\n/);
  expect(answered).toContain(`${retryCard}\nAnswer: Cancel`);
  expect(answered).toContain('Which view?\nAnswer: Needs');
  expect(answered).not.toContain('Anything else?');
  expect(answered).toContain('decision-7\nAnswer: Ship the board first');
  expect(answered).not.toContain(`${removeCard}\nAnswer`);
  expect(slices()).toEqual([{ id: OTHER }]);
  expect(engine.pipeline).toEqual([]); // the cancelled retry ran nothing
  expect(cards().map(({ state, answer }) => ({ state, answer }))).toEqual([
    { state: 'skipped', answer: null },
    { state: 'skipped', answer: null },
    { state: 'answered', answer: 'Remove slice — removed' },
    { state: 'answered', answer: 'Cancel' },
  ]);
  expect(await bubbles()).toEqual([
    'Tidy the views', 'Before that, what is left?', 'Keep going', 'And then this',
    `${removeCard}\nAnswer: Remove slice`,
    `${retryCard}\nAnswer: Cancel`,
    'Which view?\nAnswer: Needs',
    'decision-7\nAnswer: Ship the board first',
  ]);
  expect(await queued()).toEqual([]);
});

test('one click on duplicate same-title approval cards runs only the newest, once; the older one settles as its target is gone', async () => {
  let prompted = 0;
  const engine = await leadEngine(async ({ tools, token }) => {
    prompted += 1;
    if (prompted > 1) return;
    await tools.call(token, 'slice', { action: 'remove', sliceId: SLICE });
    await tools.call(token, 'slice', { action: 'remove', sliceId: SLICE });
  });
  const roadmap = new RoadmapStore(engine.conn, () => 1);
  roadmap.addMilestone({ id: OLD, title: 'Views', position: 1 });
  roadmap.addSlice({ id: SLICE, milestoneId: OLD, title: 'Board', position: 1 });
  await engine.send({ kind: 'message', sessionId: engine.lead, text: 'Tidy the views' });
  const cards = () => engine.conn.prepare(`SELECT json_extract(payload_json, '$.title') AS title, json_extract(payload_json, '$.state') AS state,
    json_extract(payload_json, '$.answer') AS answer, json_extract(payload_json, '$.approval.settledAt') IS NOT NULL AS claimed FROM items WHERE kind = 'question' ORDER BY ordinal`).all() as { title: string; state: string; answer: string | null; claimed: number }[];
  const [title, ...rest] = [...new Set(cards().map((card) => card.title))];
  expect({ cards: cards().length, rest }).toEqual({ cards: 2, rest: [] });

  // chat.send settles the newest card; the answer turn settles again (settleQuestions) and runs approvals (executeApproval).
  await engine.send({ kind: 'answer', sessionId: engine.lead, answers: { [title ?? '']: 'Remove slice' } });
  // The older card is claimed as settled (never run) once the slice it would remove is gone.
  expect(cards().map(({ state, answer, claimed }) => ({ state, answer, claimed }))).toEqual([
    { state: 'settled', answer: 'Already removed', claimed: 1 }, { state: 'answered', answer: 'Remove slice — removed', claimed: 1 },
  ]);
  expect(engine.prompts.at(-1)).toMatch(/^The owner approved, and Relay ran:\n- slice remove: removed/);
  expect(engine.prompts.join('\n').match(/slice remove: /g)).toHaveLength(1);
});
});
