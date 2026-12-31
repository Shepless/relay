import { BlobStore, openProjectDatabase, RoadmapStore } from '@relay-v3/storage';
import { withinBudget } from '@relay-v3/storage/testing';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { plainConnection } from '../pipeline/fixture';
import { CardReconciler, holdGate } from './card-reconciler';

type HostTargets = ReturnType<ConstructorParameters<typeof CardReconciler>[0]['targets']>;

const made: { conn: Conn; dir: string }[] = [];
afterEach(() => {
  for (const { conn, dir } of made.splice(0)) {
    if (conn.db.isOpen) conn.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

type Conn = ReturnType<typeof openProjectDatabase>;
const tick = (): Promise<void> => new Promise(setImmediate);

/** A project with a reconciler over it, the host targets it reads (mutable), and the items each commit announced. */
function project() {
  const dir = mkdtempSync(join(tmpdir(), 'relay-cards-'));
  const conn = openProjectDatabase(join(dir, 'project.db'), () => 1);
  made.push({ conn, dir });
  const blobs = new BlobStore(join(dir, 'blobs'));
  const targets: { -readonly [K in keyof HostTargets]: HostTargets[K] } = { workflows: null };
  const items: number[] = [];
  conn.onChange(({ table, entityId }) => (table === 'items' ? void items.push(Number(entityId)) : undefined));
  const cards = new CardReconciler({ conn, bus: conn, blobs, targets: () => targets, recordsDir: join(dir, 'records'), now: () => 777 });
  return { dir, conn, blobs, targets, items, cards, roadmap: new RoadmapStore(conn, () => 1) };
}

let chats = 0;
/** A chat in `state` (waiting on the owner by default). */
function chat(conn: Conn, state = 'needs_user'): string {
  const id = `00000000-0000-4000-8000-${String(++chats).padStart(12, '0')}`;
  conn.db.prepare(`INSERT INTO sessions (id, agent_name, runner_kind, title, is_primary_lead, state, created_at, updated_at)
    VALUES (?, 'Reviewer', 'claude', 'Chat', 0, ?, 1, 1)`).run(id, state);
  return id;
}

/** An open approval card in chat `sessionId` for `tool.action`; answers its item id. */
function card(conn: Conn, sessionId: string, approval: Record<string, unknown>, payload: Record<string, unknown> = {}): number {
  const ordinal = (conn.db.prepare('SELECT coalesce(max(ordinal), 0) + 1 AS n FROM items WHERE session_id = ?').get(sessionId) as { n: number }).n;
  const body = { sessionUpdate: 'question', title: 'Go?', questionKind: 'approval', state: 'open', answer: null, approval: { args: {}, approveLabel: 'Go', ...approval }, ...payload };
  return Number(conn.db.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'question', ?, 10, 10)`).run(sessionId, `question:${ordinal}`, ordinal, JSON.stringify(body)).lastInsertRowid);
}

const payload = (conn: Conn, id: number) =>
  JSON.parse((conn.db.prepare('SELECT payload_json AS p FROM items WHERE id = ?').get(id) as { p: string }).p) as { state: string; answer: string | null; releaseOutcome?: string; approval: { settledAt?: number } };
const stateOf = (conn: Conn, sessionId: string): string => (conn.db.prepare('SELECT state FROM sessions WHERE id = ?').get(sessionId) as { state: string }).state;

/** Writes `sql` and announces `table` row `id`, as a store outside chat does. */
function change(conn: Conn, table: string, id: string, sql: string): void {
  conn.transaction(() => {
    conn.db.exec(sql);
    conn.changed(table, id);
  });
}

test('each of the 7 bound approval actions settles live once its target is settled outside chat, and its chat stops waiting', async () => {
  const { conn, targets, items, cards, roadmap } = project();
  roadmap.addMilestone({ id: 'm1', title: 'Ship', position: 1 });
  roadmap.addMilestone({ id: 'm2', title: 'Retry', position: 2 });
  roadmap.addMilestone({ id: 'm3', title: 'Drop', position: 3 });
  for (const [id, milestoneId] of [['gate', 'm1'], ['failed', 'm2'], ['planned', 'm1']] as const) roadmap.addSlice({ id, milestoneId, title: id, position: 1 });
  conn.db.exec(`UPDATE slices SET state = 'active', hold_code = 'waiting_owner', hold_message = 'gate', hold_since = 1 WHERE id = 'gate';
    UPDATE slices SET state = 'active', hold_code = 'baseline_failing', hold_message = 'red', hold_since = 1 WHERE id = 'failed';
    INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at) VALUES ('r1', 'm1', 'm1:1', 'Ship', 't', 'awaiting_gate', 5, 5);`);
  const gone = chat(conn, 'idle');
  targets.workflows = [{ id: 'w1', slug: 'fast' }];
  const cases = [
    { approval: { tool: 'milestone', action: 'release', bindings: [{ kind: 'release', id: 'm1' }], releaseId: 'r1', gate: { revision: { generation: 0 } } }, answer: 'Releasing',
      act: () => change(conn, 'releases', 'r1', "UPDATE releases SET state = 'running' WHERE id = 'r1'") },
    { approval: { tool: 'slice_run', action: 'settle', args: { sliceId: 'gate', decision: 'approve' },
      gate: { revision: { generation: 1, hold: { code: 'waiting_owner', since: 1, runId: null } } }, bindings: [{ kind: 'slice', id: 'gate' }] }, answer: 'Gate already resolved',
      act: () => change(conn, 'slices', 'gate', "UPDATE slices SET hold_code = NULL, hold_message = NULL, hold_since = NULL WHERE id = 'gate'; UPDATE slices SET hold_code = 'waiting_owner', hold_message = 'gate', hold_since = 1 WHERE id = 'gate'") },
    { approval: { tool: 'slice_run', action: 'settle', args: { milestoneId: 'm2', decision: 'switch' }, bindings: [{ kind: 'milestone', id: 'm2' }],
      retries: { slices: [{ id: 'failed', generation: 1 }], release: null } }, answer: 'Milestone failures changed',
      act: () => change(conn, 'slices', 'failed', "UPDATE slices SET hold_code = NULL, hold_message = NULL, hold_since = NULL WHERE id = 'failed'; UPDATE slices SET hold_code = 'baseline_failing', hold_message = 'red', hold_since = 1 WHERE id = 'failed'") },
    { approval: { tool: 'slice', action: 'remove', bindings: [{ kind: 'slice', id: 'planned' }] }, answer: 'Slice is no longer removable',
      act: () => change(conn, 'slices', 'planned', "UPDATE slices SET state = 'queued' WHERE id = 'planned'") },
    { approval: { tool: 'milestone', action: 'remove', bindings: [{ kind: 'milestone', id: 'm3' }] }, answer: 'Already removed',
      act: () => void roadmap.removeMilestone('m3', 1) },
    { approval: { tool: 'chat', action: 'delete', bindings: [{ kind: 'chat', id: gone }] }, answer: 'Already deleted',
      act: () => change(conn, 'sessions', gone, `DELETE FROM sessions WHERE id = '${gone}'`) },
    { approval: { tool: 'workflow', action: 'remove', bindings: [{ kind: 'workflow', id: 'fast' }], targetWorkflowId: 'w1' }, answer: 'Already removed',
      act: () => { targets.workflows = []; cards.note('workflow', '*'); } },
  ];
  const posted = cases.map(({ approval }) => {
    const sessionId = chat(conn);
    return { sessionId, id: card(conn, sessionId, approval) };
  });
  cards.reconcileAll();
  await tick();
  expect(posted.map(({ id }) => payload(conn, id).state)).toEqual(cases.map(() => 'open')); // every target still stands

  for (const [i, { act, answer }] of cases.entries()) {
    items.length = 0;
    act();
    await tick();
    const { id, sessionId } = posted[i]!;
    expect({ i, ...payload(conn, id), items: [...items] }).toMatchObject({ i, state: 'settled', answer, approval: { settledAt: 777 }, items: [id] });
    expect(stateOf(conn, sessionId)).toBe('idle');
  }
});

test('a playbook gate card stays open while its run is parked at the gate, and settles as the run is answered, stopped or ended', async () => {
  const { conn, cards } = project();
  const run = (id: string): void => void conn.db.prepare(`INSERT INTO runs (id, objective, pipeline_json, state, workflow_id, workflow_slug, workflow_kind, created_at, updated_at)
    VALUES (?, 'Pick', '{"steps":[{"step_name":"review","step_type":"gate","enabled":true}]}', 'awaiting_gate', 'wf', 'pb', 'thinking', 1, 1)`).run(id);
  const cases = [
    { id: 'parked', sql: 'UPDATE runs SET updated_at = 2 WHERE id = \'parked\'', answer: null },
    { id: 'again', sql: "UPDATE runs SET state = 'active' WHERE id = 'again'; UPDATE runs SET state = 'awaiting_gate' WHERE id = 'again'", answer: 'Gate already resolved' },
    { id: 'approved', sql: "UPDATE runs SET state = 'active' WHERE id = 'approved'", answer: 'Gate already resolved' },
    { id: 'stopped', sql: "UPDATE runs SET state = 'stopped', ended_at = 2 WHERE id = 'stopped'", answer: 'Playbook stopped' },
    { id: 'done', sql: "UPDATE runs SET state = 'completed', ended_at = 2 WHERE id = 'done'", answer: 'Playbook ended' },
  ];
  const posted = cases.map(({ id }) => {
    run(id);
    const sessionId = chat(conn);
    return { sessionId, id: card(conn, sessionId, { tool: 'workflow', action: 'settle_gate',
      gate: { revision: { generation: 0, playbook: { gateStep: 'review', revision: 0 } } }, bindings: [{ kind: 'playbook', id }] }) };
  });
  cards.reconcileAll();
  await tick();
  expect(posted.map(({ id }) => payload(conn, id).state)).toEqual(cases.map(() => 'open'));

  for (const [i, { id, sql, answer }] of cases.entries()) {
    change(conn, 'runs', id, sql);
    await tick();
    expect(payload(conn, posted[i]!.id)).toMatchObject({ state: answer === null ? 'open' : 'settled', answer });
    expect(stateOf(conn, posted[i]!.sessionId)).toBe(answer === null ? 'needs_user' : 'idle');
  }
});

test('a playbook gate card is bound to the gate and revision it was put up at: moving on to the next gate or sending a step back settles it', async () => {
  const { conn, cards } = project();
  const pipeline = JSON.stringify({ steps: ['gate_1', 'gate_2'].map((step_name) => ({ step_name, step_type: 'gate', enabled: true })) });
  conn.db.prepare(`INSERT INTO runs (id, objective, pipeline_json, state, workflow_id, workflow_slug, workflow_kind, created_at, updated_at)
    VALUES ('run', 'Pick', ?, 'awaiting_gate', 'wf', 'pb', 'thinking', 1, 1)`).run(pipeline);
  const dispatch = (step: string, attempt: number, outcome: string): string =>
    `INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, outcome, created_at, updated_at) VALUES ('${step}-${attempt}', 'run', '${step}', 'gate', ${attempt}, 'ended', '${outcome}', 1, 1)`;
  const gateCard = (gateStep: string, revision: number): number => card(conn, chat(conn), {
    tool: 'workflow', action: 'settle_gate', bindings: [{ kind: 'playbook', id: 'run' }], gate: { revision: { generation: 0, playbook: { gateStep, revision } } },
  });
  const states = (...ids: number[]) => ids.map((id) => payload(conn, id).answer ?? 'open');

  const first = gateCard('gate_1', 0);
  cards.reconcileAll();
  await tick();
  expect(states(first)).toEqual(['open']);

  change(conn, 'runs', 'run', dispatch('gate_1', 1, 'succeeded')); // approved: now parked at gate_2
  const second = gateCard('gate_2', 0);
  cards.reconcileAll();
  await tick();
  expect(states(first, second)).toEqual(['Gate already resolved', 'open']);

  // sent back from gate_2: gate_1 (approved for the output now redone) and gate_2 both run again, so both are at revision 1
  change(conn, 'runs', 'run', "UPDATE step_dispatches SET outcome = 'revised' WHERE run_id = 'run'");
  const third = gateCard('gate_1', 1);
  cards.reconcileAll();
  await tick();
  expect(states(second, third)).toEqual(['Gate already resolved', 'open']);
});

test('a legacy standalone-agent or knowledge-pack card still open when the engine starts is settled as retired, never run, and its chat stops waiting', async () => {
  const { conn, cards } = project();
  const sessionId = chat(conn);
  const removal = card(conn, sessionId, { tool: 'agent', action: 'remove', bindings: [{ kind: 'agent', id: 'Scout' }], args: { names: ['Scout'] } });
  const reset = card(conn, sessionId, { tool: 'agent', action: 'reset', args: { name: 'Reviewer' } });
  const packs = card(conn, sessionId, { tool: 'knowledge', action: 'remove_packs', bindings: [{ kind: 'knowledge_pack', id: 'old-pack' }], args: { packs: ['old-pack'] } });

  const other = chat(conn);
  conn.db.exec(`INSERT INTO slices (id, title, position, hold_code, hold_message, hold_since, created_at, updated_at)
    VALUES ('checks', 'Check', 1, 'owner_requested', 'Checks not ruled: Docs', 1, 1, 1),
           ('gate', 'Gate', 2, 'waiting_owner', 'Wait', 1, 1, 1)`);
  const settle = (sliceId: string, decision: string) => card(conn, other, {
    tool: 'slice_run', action: 'settle', args: { sliceId, decision }, gate: holdGate(conn, sliceId),
  });
  const signOff = settle('checks', 'allow');
  const retry = settle('checks', 'switch');
  const gate = settle('gate', 'approve');

  cards.reconcileAll();
  await tick();

  for (const id of [removal, reset]) {
    expect(payload(conn, id)).toMatchObject({ state: 'settled', answer: 'Standalone agents were retired', approval: { settledAt: 777 } });
  }
  expect(payload(conn, signOff)).toMatchObject({ state: 'settled', answer: 'Open the slice to approve checks' });
  expect([payload(conn, retry).state, payload(conn, gate).state, stateOf(conn, other)]).toEqual(['open', 'open', 'needs_user']);
  expect(payload(conn, packs)).toMatchObject({ state: 'settled', answer: 'Knowledge packs were retired', approval: { settledAt: 777 } });
  expect(stateOf(conn, sessionId)).toBe('idle');
});

test('a files delete card stays open while any file it names is there, then settles as already deleted and its chat stops waiting', async () => {
  const { dir, conn, cards } = project();
  mkdirSync(join(dir, 'records', 'qa'), { recursive: true });
  mkdirSync(join(dir, 'uploads'), { recursive: true });
  writeFileSync(join(dir, 'records', 'qa', 'a.png'), 'png');
  writeFileSync(join(dir, 'uploads', 'b.txt'), 'text');
  const sessionId = chat(conn);
  const paths = ['qa/a.png', 'uploads/b.txt'];
  const deletion = card(conn, sessionId, { tool: 'files', action: 'delete', args: { paths }, bindings: paths.map((id) => ({ kind: 'file', id })) });

  rmSync(join(dir, 'records', 'qa', 'a.png'));
  cards.note('file', 'qa/a.png');
  await tick();
  expect([payload(conn, deletion).state, stateOf(conn, sessionId)]).toEqual(['open', 'needs_user']);

  rmSync(join(dir, 'uploads', 'b.txt'));
  cards.note('file', 'uploads/b.txt');
  await tick();
  expect(payload(conn, deletion)).toMatchObject({ state: 'settled', answer: 'Already deleted', approval: { settledAt: 777 } });
  expect(stateOf(conn, sessionId)).toBe('idle');
});

test('a release card settles as the release goes: held back, dismissed, released; a card stranded with no release is dismissed', async () => {
  const { conn, cards, roadmap } = project();
  roadmap.addMilestone({ id: 'm1', title: 'Ship', position: 1 });
  const sessionId = chat(conn);
  const release = { tool: 'milestone', action: 'release', gate: { revision: { generation: 0 } }, bindings: [{ kind: 'release', id: 'm1' }] };
  const insert = (id: string, state: string, extra = ''): void => change(conn, 'releases', id,
    `INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at${extra ? ', version, released_at' : ''})
      VALUES ('${id}', 'm1', '${id}', 'Ship', 't', '${state}', 5, 5${extra})`);
  insert('r1', 'awaiting_gate');
  const heldBack = card(conn, sessionId, { ...release, releaseId: 'r1' });
  const dismissed = card(conn, sessionId, { ...release, releaseId: 'r1' }, { title: 'Again?' });
  change(conn, 'releases', 'r1', `UPDATE releases SET data_json = '{"notYet":true,"notYetNote":"after the demo"}' WHERE id = 'r1'`);
  await tick();
  expect(payload(conn, heldBack)).toMatchObject({ answer: 'Held back: after the demo', releaseOutcome: 'held_back' });
  expect(payload(conn, dismissed).answer).toBe('Held back: after the demo');

  const shipped = card(conn, sessionId, { ...release, releaseId: 'r1' });
  change(conn, 'releases', 'r1', "DELETE FROM releases WHERE id = 'r1'");
  await tick();
  expect(payload(conn, shipped)).toMatchObject({ answer: 'Dismissed', releaseOutcome: 'dismissed' });

  // bound by the milestone with no release open, as a stranded card is: nothing is left to approve, unless one shipped since
  const stranded = card(conn, sessionId, { ...release, releaseId: null });
  cards.note('release', '*');
  await tick();
  expect(payload(conn, stranded)).toMatchObject({ state: 'settled', answer: 'Dismissed', releaseOutcome: 'dismissed' });
  expect(stateOf(conn, sessionId)).toBe('idle');
  const late = card(conn, sessionId, { ...release, releaseId: null });
  insert('r2', 'released', ", 'v3.4.0', 20");
  await tick();
  expect(payload(conn, late)).toMatchObject({ state: 'settled', answer: 'Released v3.4.0', releaseOutcome: 'released' });
});

test('a train release card, bound by the release\'s own id, settles once the train is aborted or released', async () => {
  const { conn } = project();
  const sessionId = chat(conn);
  const insert = (id: string): void => change(conn, 'releases', id, `INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at)
    VALUES ('${id}', NULL, '${id}', 'Train', 't', 'awaiting_gate', 5, 5)`);
  const train = (id: string): number => card(conn, sessionId, { tool: 'release', action: 'decide', bindings: [{ kind: 'release', id }], releaseId: id, gate: { revision: { generation: 0 } } });
  insert('t1');
  insert('t2');
  insert('t3');
  const stale = train('t3');
  change(conn, 'releases', 't3', "UPDATE releases SET state = 'running' WHERE id = 't3'; UPDATE releases SET state = 'awaiting_gate' WHERE id = 't3'");
  const aborted = train('t1');
  const shipped = train('t2');
  change(conn, 'releases', 't1', "DELETE FROM releases WHERE id = 't1'");
  await tick();
  expect(payload(conn, stale).state).toBe('settled');
  expect([payload(conn, aborted).answer, payload(conn, shipped).state]).toEqual(['Dismissed', 'open']);
  change(conn, 'releases', 't2', "UPDATE releases SET state = 'released', version = 'v2.0.0', released_at = 20 WHERE id = 't2'");
  await tick();
  expect(payload(conn, shipped)).toMatchObject({ state: 'settled', answer: 'Released v2.0.0' });
  expect(stateOf(conn, sessionId)).toBe('idle');
});

test('a chat keeps waiting while another card is open, a running chat is left to its turn, and plain or unbound cards are never settled', async () => {
  const { conn, cards, roadmap } = project();
  roadmap.addMilestone({ id: 'm1', title: 'Drop', position: 1 });
  const waiting = chat(conn);
  const running = chat(conn, 'running');
  const remove = { tool: 'milestone', action: 'remove', bindings: [{ kind: 'milestone', id: 'm1' }] };
  const settled = [card(conn, waiting, remove), card(conn, running, remove)];
  const askUser = card(conn, waiting, {}, { questionKind: 'choice', approval: undefined });
  const command = card(conn, waiting, { tool: 'command_run', args: { command: 'ls' } });
  roadmap.removeMilestone('m1', 1);
  cards.reconcileAll();
  await tick();
  expect(settled.map((id) => payload(conn, id).state)).toEqual(['settled', 'settled']);
  expect([payload(conn, askUser).state, payload(conn, command).state]).toEqual(['open', 'open']);
  expect([stateOf(conn, waiting), stateOf(conn, running)]).toEqual(['needs_user', 'running']);
});

test('a card put up before bindings were kept on it (pre-M51) binds by what it would run', async () => {
  const { conn, roadmap } = project();
  roadmap.addMilestone({ id: 'm1', title: 'Views', position: 1 });
  roadmap.addSlice({ id: 's1', milestoneId: 'm1', title: 'Board', position: 1 });
  const sessionId = chat(conn);
  const legacy = card(conn, sessionId, { tool: 'slice', action: 'remove', args: { sliceId: 's1' } });
  change(conn, 'slices', 's1', "DELETE FROM slices WHERE id = 's1'");
  await tick();
  expect(payload(conn, legacy)).toMatchObject({ state: 'settled', answer: 'Already removed' });
});

test('reconciling 10,000 chat items seeks only the open cards through items_open_questions, never scanning items', async () => {
  const { conn, blobs, roadmap } = project();
  roadmap.addMilestone({ id: 'm1', title: 'Views', position: 1 });
  roadmap.addSlice({ id: 's1', milestoneId: 'm1', title: 'Board', position: 1 });
  const sessionId = chat(conn);
  conn.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000)
    INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    SELECT '${sessionId}', 'k' || i, i, CASE WHEN i % 10 = 0 THEN 'question' ELSE 'assistant_message' END,
      CASE WHEN i % 10 = 0 THEN '{"state":"answered"}' ELSE '{"text":"hi"}' END, 1, 1 FROM n`);
  const stands = card(conn, sessionId, { tool: 'slice', action: 'remove', bindings: [{ kind: 'slice', id: 's1' }] });
  const stale = card(conn, sessionId, { tool: 'milestone', action: 'remove', bindings: [{ kind: 'milestone', id: 'gone' }] });

  await withinBudget(conn.db, { maxQueries: 16 }, async (db) => {
    const reconciler = new CardReconciler({ conn: plainConnection(db), bus: { onChange: () => () => undefined }, blobs, targets: () => ({ workflows: null }), now: () => 9 });
    reconciler.reconcileAll();
    await tick();
    reconciler.close();
  });
  expect([payload(conn, stands).state, payload(conn, stale).state]).toEqual(['open', 'settled']);
});
