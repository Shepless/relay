import type { EngineToServer } from '@relay-v3/contract';
import { BlobStore, openProjectDatabase, RoadmapStore } from '@relay-v3/storage';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { SessionRecords } from '../acp/records';
import { LEAD_CHAT } from '../views/fixture';
import { approvalTools, executeApproval } from './approval-tools';
import { settleQuestions } from './lead-tools';
import { HostBridge } from './preview';
import type { ToolCaller } from './server';

const MILESTONE = '00000000-0000-4000-8000-0000000000a1';
const SLICE = '00000000-0000-4000-8000-0000000000b1';
const OTHER = '00000000-0000-4000-8000-0000000000b9';
const LEAD: ToolCaller = { role: 'lead', readOnly: false, sessionId: LEAD_CHAT, dispatchId: null };
const now = (): number => 42;

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/**
 * A project folder with a milestone, a slice held on a failure, a knowledge topic and a repository folder; a Lead chat
 * whose turn posts what the tools put up, as `ChatRunner.post` does; a host that answers each call; and the
 * pipeline's procedures, recorded.
 */
function project(dir = mkdtempSync(join(tmpdir(), 'relay-approvals-'))) {
  if (!dirs.includes(dir)) dirs.push(dir);
  const conn = openProjectDatabase(join(dir, 'project.db'), now);
  const blobs = new BlobStore(join(dir, 'blobs'));
  const records = new SessionRecords(conn, blobs, {
    sessionId: LEAD_CHAT, agentName: 'Lead', runner: 'claude', model: 'opus', effort: null, speed: null, dispatchId: null,
  }, now);
  const hostCalls: unknown[] = [];
  const pipelineCalls: unknown[] = [];
  const bridge: HostBridge = new HostBridge((message: EngineToServer) => {
    if (message.type !== 'host.call') return;
    hostCalls.push(message.call);
    const output = message.call.name === 'global.projects.backups' ? { backups: [{ id: 'b1', at: 0, bytes: 9 }] } : { ok: true };
    queueMicrotask(() => bridge.receive({ type: 'host.answer', callId: message.callId, answer: { name: message.call.name, output } as never }));
  });
  const record = (name: string) => (input: unknown) => (pipelineCalls.push({ name, input }), Promise.resolve({ ok: true as const }));
  let turnId = records.startTurn('user');
  let segment = 0;
  const places = {
    conn, blobs, bridge, projectId: 'p1', repoDir: join(dir, 'repo'), knowledgeDir: join(dir, 'knowledge'), now,
    pipeline: { 'pipeline.resolve': record('pipeline.resolve'), 'pipeline.retry': record('pipeline.retry'), 'release.decide': record('release.decide') },
    post: (_: string, update: Readonly<Record<string, unknown>>) => (records.item(turnId, `question:${turnId}:${++segment}`, 'question', update), true),
    snapshots: () => ({ workflows: null, quota: null, config: null, agents: [{ name: 'Coder', role: 'coder', instructions: 'Code.', readOnly: false, tools: [], knowledgePacks: [] }] }),
  };
  /** The owner's next message: `answers` by each question's wording, as their card sends them. */
  const answer = (answers: Record<string, string>): void => {
    turnId = records.startTurn('user');
    records.item(turnId, `user:${turnId}`, 'user_message', { text: 'answered', answers });
    settleQuestions(conn, blobs, LEAD_CHAT, turnId, now);
    turnId = records.startTurn('user');
  };
  const cards = () => (conn.prepare("SELECT payload_json AS p FROM items WHERE kind = 'question' ORDER BY ordinal").all() as { p: string }[])
    .map(({ p }) => JSON.parse(p) as { title: string; questionKind: string; state: string; answer: string | null; options: { label: string }[] });
  const chatState = () => (conn.prepare('SELECT state FROM sessions WHERE id = ?').get(LEAD_CHAT) as { state: string }).state;
  return { dir, conn, places, tools: approvalTools(places), answer, cards, chatState, hostCalls, pipelineCalls };
}

function seed(conn: ReturnType<typeof openProjectDatabase>, dir: string): void {
  const roadmap = new RoadmapStore(conn, now);
  roadmap.addMilestone({ id: MILESTONE, title: 'Views', position: 1 });
  roadmap.addSlice({ id: SLICE, milestoneId: MILESTONE, title: 'Board', position: 1 });
  conn.db.exec(`UPDATE slices SET hold_kind = 'owner', hold_reason = 'failed' WHERE id = '${SLICE}'`);
  mkdirSync(join(dir, 'knowledge', 'old-notes'), { recursive: true });
  mkdirSync(join(dir, 'repo', 'web'), { recursive: true });
}

test('each approval tool refuses a missing target, else asks on an approval card, and runs its action on the approve click', async () => {
  const p = project();
  seed(p.conn, p.dir);
  const cases = [
    { tool: 'milestone_remove', missing: { milestoneId: OTHER }, args: { milestoneId: MILESTONE }, approve: 'Remove milestone' },
    { tool: 'slice_remove', missing: { sliceId: OTHER }, args: { sliceId: SLICE }, approve: 'Remove slice' },
    { tool: 'failure_settle', missing: { action: 'allow', sliceId: OTHER }, args: { action: 'allow', sliceId: SLICE }, approve: 'Accept it' },
    { tool: 'backup_restore', missing: { backup: 'b0' }, args: { backup: 'b1' }, approve: 'Restore backup' },
    { tool: 'release_go', missing: { milestoneId: OTHER }, args: { milestoneId: MILESTONE }, approve: 'Release' },
    { tool: 'project_remove', missing: null, args: { work: 'later', data: 'keep' }, approve: 'Remove project' },
    { tool: 'command_run', missing: { command: 'true', summary: 'Escape', cwd: '../..' }, args: { command: 'true', summary: 'Check', cwd: 'web' }, approve: 'Run command' },
    { tool: 'topic_remove', missing: { topics: ['../repo'] }, args: { topics: ['old-notes'] }, approve: 'Remove topics' },
    { tool: 'agent_remove', missing: { agents: ['Nobody'] }, args: { agents: ['Coder'] }, approve: 'Remove agents' },
    { tool: 'agent_reset', missing: { name: 'Nobody' }, args: { name: 'Coder' }, approve: 'Reset agent' },
  ];
  // The removals run last, as the slice and its milestone must still be there for the others.
  for (const { tool, missing, args, approve } of [...cases.slice(2), ...cases.slice(0, 2).reverse()]) {
    if (missing) await expect(p.tools[tool]?.(missing, LEAD)).rejects.toThrow();
    const before = p.cards().length;
    await p.tools[tool]?.(args, LEAD);
    const card = p.cards().at(-1);
    expect({ tool, posted: p.cards().length - before, kind: card?.questionKind, options: card?.options.map((o) => o.label) })
      .toEqual({ tool, posted: 1, kind: 'approval', options: [approve, 'Cancel'] });
    expect(p.chatState()).toBe('needs_user');
    p.answer({ [card?.title ?? '']: approve });
    expect(await executeApproval(p.places, LEAD_CHAT)).toContain(`${tool}: `);
  }

  expect(p.pipelineCalls).toEqual([
    { name: 'pipeline.resolve', input: { of: 'failure', sliceId: SLICE, settle: 'accept' } },
    { name: 'release.decide', input: { milestoneId: MILESTONE, decision: 'go' } },
  ]);
  // The backups are listed to check the one named, refused and approved alike.
  expect(p.hostCalls).toEqual([
    { name: 'global.projects.backups', input: { op: 'list', projectId: 'p1' } },
    { name: 'global.projects.backups', input: { op: 'list', projectId: 'p1' } },
    { name: 'global.projects.backups', input: { op: 'restore', projectId: 'p1', backupId: 'b1' } },
    { name: 'global.projects.remove', input: { projectId: 'p1', deleteFiles: false } },
    { name: 'global.agents.change', input: { op: 'remove', name: 'Coder' } },
    { name: 'global.agents.change', input: { op: 'reset', name: 'Coder' } },
  ]);
  expect(p.cards().find((card) => card.title.includes('Run `true`'))?.answer).toBe('Run command — exited 0');
  expect(existsSync(join(p.dir, 'knowledge', 'old-notes'))).toBe(false);
  expect(p.conn.prepare('SELECT count(*) AS n FROM milestones').get()).toEqual({ n: 0 });
});

test('milestone_remove refuses a milestone that still has slices, before any card is put up', async () => {
  const p = project();
  seed(p.conn, p.dir);
  await expect(p.tools.milestone_remove?.({ milestoneId: MILESTONE }, LEAD)).rejects.toThrow('only an empty milestone can be removed');
  expect(p.cards()).toEqual([]);
});

test('only the exact approve answer runs, once: Cancel, a skip or other words run nothing, and settling again runs nothing', async () => {
  const p = project();
  seed(p.conn, p.dir);
  const titles: string[] = [];
  for (const args of [{ sliceId: SLICE }, { name: 'Coder' }, { milestoneId: MILESTONE }, { agents: ['Coder'] }]) {
    const tool = 'sliceId' in args ? 'slice_remove' : 'name' in args ? 'agent_reset' : 'milestoneId' in args ? 'release_go' : 'agent_remove';
    titles.push(((await p.tools[tool]?.(args, LEAD)) as { card: string }).card);
  }
  const [slice, reset, release, remove] = titles as [string, string, string, string];
  // The release card is skipped: the owner's message sends nothing for it.
  p.answer({ [slice]: 'Remove slice', [reset]: 'Cancel', [remove]: 'Remove agents please' });

  expect(await executeApproval(p.places, LEAD_CHAT)).toBe('The owner approved, and Relay ran:\n- slice_remove: removed');
  expect(await executeApproval(p.places, LEAD_CHAT)).toBe('');
  expect(p.conn.prepare('SELECT count(*) AS n FROM slices').get()).toEqual({ n: 0 });
  expect({ host: p.hostCalls, pipeline: p.pipelineCalls }).toEqual({ host: [], pipeline: [] });
  expect(p.cards().map(({ title, state, answer }) => ({ title, state, answer }))).toEqual([
    { title: slice, state: 'answered', answer: 'Remove slice — removed' },
    { title: reset, state: 'answered', answer: 'Cancel' },
    { title: release, state: 'skipped', answer: null },
    { title: remove, state: 'answered', answer: 'Remove agents please' },
  ]);
});

test('a card put up before an engine restart runs once when approved after it, however often it is settled', async () => {
  const first = project();
  seed(first.conn, first.dir);
  const { card } = (await first.tools.command_run?.({ command: 'echo ran >> ran.txt', summary: 'Mark it' }, LEAD)) as { card: string };
  first.conn.db.close();

  const restarted = project(first.dir);
  restarted.answer({ [card]: 'Run command' });
  const [once, again] = await Promise.all([executeApproval(restarted.places, LEAD_CHAT), executeApproval(restarted.places, LEAD_CHAT)]);

  expect([once, again]).toEqual(['The owner approved, and Relay ran:\n- command_run: exited 0', '']);
  expect(await executeApproval(restarted.places, LEAD_CHAT)).toBe('');
  expect(readFileSync(join(first.dir, 'repo', 'ran.txt'), 'utf8')).toBe('ran\n');
});
