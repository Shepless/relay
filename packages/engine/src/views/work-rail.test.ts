import { viewPatch, type EngineToServer, type MilestoneId, type RunId, type SliceId, type ViewPatch } from '@relay-v3/contract';
import { withinBudget } from '@relay-v3/storage/testing';
import { afterEach, expect, test } from 'vitest';
import { saveNoticeCard } from '../pipeline/notice-card';
import { checkedTemplate, scriptedAdapters, testClock, testRunner, workflow } from '../pipeline/fixture';
import { RuntimeStore } from '../pipeline/runtime';
import { testEngine } from './fixture';
import { projectHandlers } from './project-handlers';
import { workRailSource } from './work-rail';

const made: ReturnType<typeof testEngine>[] = [];
afterEach(async () => {
  for (const engine of made.splice(0)) await engine.remove();
});

const slice = (n: number) => `00000000-0000-4000-8001-${String(n).padStart(12, '0')}` as SliceId;
const [M1, M2] = [1, 2].map((n) => `00000000-0000-4000-8003-${String(n).padStart(12, '0')}` as MilestoneId) as [MilestoneId, MilestoneId];

type Rail = Extract<ViewPatch['view'], { name: 'workRail' }>['value'];
const settle = (): Promise<void> => new Promise(setImmediate);
const rails = (sent: EngineToServer[]): Rail[] => sent.flatMap((message) => {
  const view = message.type === 'view.patch' ? viewPatch.parse(message).view : null;
  return view?.name === 'workRail' ? [view.value] : [];
});
const ids = (list: readonly { sliceId: SliceId }[]): SliceId[] => list.map((row) => row.sliceId);

interface Row { n: number; state: string; updatedAt: number; queuedSeq?: number; hold?: string; milestone?: MilestoneId | null }

function engineWith(rows: readonly Row[]): ReturnType<typeof testEngine> {
  const engine = testEngine();
  made.push(engine);
  engine.conn.db.exec(`INSERT INTO milestones (id, code, title, position, created_at, updated_at) VALUES
    ('${M1}', 'M1', 'Rail', 1, 1, 1), ('${M2}', NULL, 'Later', 2, 1, 1);`);
  const insert = engine.conn.db.prepare(`INSERT INTO slices (id, milestone_id, title, position, state, workflow_slug, queued_seq,
    hold_code, hold_message, hold_since, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'feature', ?, ?, ?, ?, 1, ?)`);
  engine.conn.db.exec('BEGIN');
  for (const { n, state, updatedAt, queuedSeq, hold, milestone } of rows) {
    insert.run(slice(n), milestone === undefined ? M1 : milestone, `Slice ${n}`, n, state, queuedSeq ?? null, hold ?? null, hold ? 'held' : null, hold ? 5 : null, updatedAt);
  }
  engine.conn.db.exec('COMMIT');
  return engine;
}

test('the rail lists running and held slices, the queue in queue order and no finished one, each with its milestone', () => {
  const engine = engineWith([
    { n: 1, state: 'active', updatedAt: 30 },
    { n: 2, state: 'active', updatedAt: 20, hold: 'waiting_owner', milestone: M2 },
    { n: 3, state: 'queued', updatedAt: 10, hold: 'stopped' },
    { n: 4, state: 'planned', updatedAt: 40, hold: 'stopped' },
    { n: 5, state: 'planned', updatedAt: 50 },
    { n: 6, state: 'queued', updatedAt: 60, queuedSeq: 2 },
    { n: 7, state: 'queued', updatedAt: 70, queuedSeq: 1 },
    ...[8, 9, 10, 11, 12].map((n) => ({ n, state: n % 2 ? 'completed' : 'released', updatedAt: n })),
  ]);
  const rail = workRailSource(engine.conn).load();
  expect(ids(rail.active)).toEqual([slice(3), slice(2), slice(1), slice(4)]);
  expect(rail.queued.map(row => row.sliceCode)).toEqual(['M1-6', 'M1-5']);
  expect(ids(rail.queued)).toEqual([slice(7), slice(6)]);
  expect(rail.active[1]).toEqual({
    sliceId: slice(2), milestoneId: M2, milestoneCode: null, milestoneTitle: 'Later', title: 'Slice 2', state: 'active',
    hold: { code: 'waiting_owner', reason: 'held', since: 5 }, nextRetryAt: null, currentStep: null, workflowSlug: 'feature', queuedSeq: null, updatedAt: 20, runStartedAt: 20,
  });
});

test('standalone quick tasks show on the rail while active, queued and held, with no milestone', () => {
  const engine = engineWith([
    { n: 1, state: 'active', updatedAt: 1, milestone: null },
    { n: 2, state: 'queued', updatedAt: 2, queuedSeq: 1, milestone: null },
    { n: 3, state: 'planned', updatedAt: 3, hold: 'stopped', milestone: null },
    { n: 4, state: 'completed', updatedAt: 4, milestone: null },
  ]);
  const rail = workRailSource(engine.conn).load();
  expect([ids(rail.active), ids(rail.queued)]).toEqual([[slice(1), slice(3)], [slice(2)]]);
  for (const row of [...rail.active, ...rail.queued]) {
    expect(row).toMatchObject({ milestoneId: null, milestoneCode: null, milestoneTitle: null });
    expect(row).not.toHaveProperty('sliceCode');
  }
});

/** Active slices 1..n, each with a run started at `starts[n]` and a runtime row, so the rail orders them by that start. */
function runningEngine(starts: Readonly<Record<number, number>>) {
  const engine = engineWith(Object.keys(starts).map((n) => ({ n: Number(n), state: 'active', updatedAt: 1 })));
  const { conn } = engine;
  for (const [n, start] of Object.entries(starts)) {
    conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, workflow_kind, created_at, updated_at)
      VALUES ('${RUN(Number(n))}', '${slice(Number(n))}', 'o', '{"steps":[]}', 'active', 'delivery', ${start}, ${start});
      INSERT INTO pipeline_runtime (slice_id, run_id, updated_at) VALUES ('${slice(Number(n))}', '${RUN(Number(n))}', ${start})`);
  }
  return { engine, source: workRailSource(conn) };
}

test('active slices keep their order by run start through step changes, heartbeats and repairs', () => {
  const { engine, source } = runningEngine({ 1: 30, 2: 10, 3: 20 });
  expect(ids(source.load().active)).toEqual([slice(2), slice(3), slice(1)]);
  engine.conn.db.exec(`UPDATE slices SET current_step = 'review', updated_at = 500 WHERE id = '${slice(2)}';
    UPDATE slices SET current_step = 'repair', updated_at = 600 WHERE id = '${slice(3)}';
    UPDATE pipeline_runtime SET updated_at = 700 WHERE slice_id = '${slice(1)}'`);
  expect(ids(source.load().active)).toEqual([slice(2), slice(3), slice(1)]);
});

/** Three active slices at the merge step, queued 1..3 (slice 1 the head, with an open dispatch in `phase` and its batch), checks per `checkBeforeMerge`. */
function mergingEngine(head: { phase: string | null; batch: number[] | null }, checkBeforeMerge?: boolean) {
  const engine = engineWith([1, 2, 3].map((n) => ({ n, state: 'active', updatedAt: 1 })));
  const pipeline = JSON.stringify({ steps: [{ step_name: 'merge', step_type: 'merge', enabled: true, ...(checkBeforeMerge === undefined ? {} : { checkBeforeMerge }) }] });
  for (const n of [1, 2, 3]) {
    engine.conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, workflow_kind, created_at, updated_at)
      VALUES ('${RUN(n)}', '${slice(n)}', 'o', '${pipeline}', 'active', 'delivery', ${n}, ${n});
      INSERT INTO pipeline_runtime (slice_id, run_id, merge_queue_seq, updated_at) VALUES ('${slice(n)}', '${RUN(n)}', ${n}, 1);
      UPDATE slices SET current_step = 'merge' WHERE id = '${slice(n)}'`);
  }
  if (head.phase !== null) {
    const config = JSON.stringify({ mergePhase: head.phase, ...(head.batch ? { mergeCheck: { basis: 'rebased', slices: head.batch.map(slice) } } : {}) });
    engine.conn.db.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, workflow_slug, workflow_kind, state, config_json, created_at, updated_at)
      VALUES ('d1', ?, 'merge', 'merge', 1, 'feature', 'delivery', 'running', ?, 5, 5)`).run(RUN(1), config);
  }
  return workRailSource(engine.conn).load().active;
}

test('slices at the merge step show the queue ahead, and batch heads and followers show batch checking', () => {
  const idle = mergingEngine({ phase: null, batch: null });
  expect(idle.map((row) => row.mergeActivity)).toEqual([{ phase: 'queued', count: 0 }, { phase: 'queued', count: 1 }, { phase: 'queued', count: 2 }]);
  expect(idle[0]).not.toHaveProperty('checksOff');

  const batching = mergingEngine({ phase: 'batch_checking', batch: [1, 2] });
  expect(batching.map((row) => row.mergeActivity)).toEqual([
    { phase: 'batch_checking', count: 2 }, { phase: 'batch_checking', count: 2 }, { phase: 'queued', count: 2 },
  ]);
  expect(mergingEngine({ phase: 'landing', batch: null })[0]?.mergeActivity).toEqual({ phase: 'landing' });
  // Past its batch check the head keeps `mergeCheck.slices`, but neither it nor its former follower shows a batch count.
  for (const phase of ['landing', 'pushing']) {
    expect(mergingEngine({ phase, batch: [1, 2] }).map((row) => row.mergeActivity)).toEqual([
      { phase }, { phase: 'queued', count: 1 }, { phase: 'queued', count: 2 },
    ]);
  }
});

test('a merge step with checks off is marked, and a slice waiting for a test slot shows no merge phase', () => {
  expect(mergingEngine({ phase: null, batch: null }, false).every((row) => row.checksOff === true)).toBe(true);
  expect(mergingEngine({ phase: null, batch: null }, true)[0]).not.toHaveProperty('checksOff');
});

test('a slice that starts joins the end of the active list and one that finishes leaves the others in place', () => {
  const { engine, source } = runningEngine({ 1: 10, 2: 20, 3: 30 });
  engine.conn.db.exec(`UPDATE slices SET state = 'completed', updated_at = 900 WHERE id = '${slice(2)}'`);
  expect(ids(source.load().active)).toEqual([slice(1), slice(3)]);
  engine.conn.db.exec(`INSERT INTO slices (id, milestone_id, title, position, state, workflow_slug, created_at, updated_at)
      VALUES ('${slice(4)}', '${M1}', 'Slice 4', 4, 'active', 'feature', 1, 1);
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, workflow_kind, created_at, updated_at)
      VALUES ('${RUN(4)}', '${slice(4)}', 'o', '{"steps":[]}', 'active', 'delivery', 40, 40);
    INSERT INTO pipeline_runtime (slice_id, run_id, updated_at) VALUES ('${slice(4)}', '${RUN(4)}', 40)`);
  expect(ids(source.load().active)).toEqual([slice(1), slice(3), slice(4)]);
});

test('runs starting together tie-break by slice id', () => {
  const { source } = runningEngine({ 2: 10, 1: 10 });
  expect(ids(source.load().active)).toEqual([slice(1), slice(2)]);
});

test('at 100x history the rail loads in 4 indexed statements under 5 ms, at most 50 queued and no finished slice read', async () => {
  const rows: Row[] = Array.from({ length: 10_000 }, (_, i) => {
    const n = i + 1;
    if (n <= 3) return { n, state: 'active', updatedAt: n };
    if (n <= 200) return { n, state: 'queued', updatedAt: n, queuedSeq: n };
    if (n <= 2_000) return { n, state: 'planned', updatedAt: n };
    return { n, state: n % 2 ? 'completed' : 'released', updatedAt: n };
  });
  const engine = engineWith(rows);
  const allowScans = {
    g: 'only open releases, through the partial index releases_open',
    r: 'only open runs (runs_open) and the finished arm walking runs_playbook_recent in order, stopping at its LIMIT (asserted in the playbook test)',
  };
  const statements: string[] = [];
  const rail = await withinBudget(engine.conn.db, { maxQueries: 4, allowScans }, (db) => workRailSource({
    prepare: (sql) => {
      statements.push(sql);
      return db.prepare(sql);
    },
  }).load());
  const plan = statements.flatMap((sql) => (engine.conn.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail));
  expect(plan.filter((detail) => /^SCAN s\b/.test(detail))).toEqual([]);
  expect(plan.filter((detail) => detail.includes('TEMP B-TREE'))).toEqual([]);
  expect(plan.filter((detail) => /^SCAN (ahead|pr|pipeline_runtime)\b/.test(detail))).toEqual([]);
  expect([rail.active.length, rail.queued.length]).toEqual([3, 50]);

  const source = workRailSource(engine.conn);
  let best = Infinity;
  for (let run = 0; run < 5; run++) {
    const started = performance.now();
    source.load();
    best = Math.min(best, performance.now() - started);
  }
  expect(best).toBeLessThan(5);
});

test('a release at its gate appears on the rail and clears once decided, unchanged lists keeping their identity', () => {
  const engine = engineWith([{ n: 1, state: 'active', updatedAt: 1 }]);
  const { conn } = engine;
  const source = workRailSource(conn);
  const before = source.load();
  expect(before.gates).toEqual([]);
  conn.db.exec(`INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, version, created_at, updated_at)
    VALUES ('rel-1', '${M1}', 'k1', 'Ship', 'none', 'awaiting_gate', 'v1', 1, 7)`);
  const gated = source.update(before, new Map([['releases', new Set(['rel-1'])]]));
  expect(gated.gates).toEqual([{ releaseId: 'rel-1', milestoneCode: 'M1', milestoneTitle: 'Rail', version: 'v1', updatedAt: 7 }]);
  expect(gated.active).toBe(before.active);
  expect(source.update(gated, new Map([['releases', new Set(['rel-1'])]]))).toBe(gated);

  conn.db.exec(`UPDATE releases SET state = 'running' WHERE id = 'rel-1'`);
  expect(source.update(gated, new Map([['releases', new Set(['rel-1'])]])).gates).toEqual([]);
});

test('editing a planned slice pushes nothing; a shown slice changing pushes the rail once', async () => {
  const engine = engineWith([{ n: 1, state: 'active', updatedAt: 1 }, { n: 2, state: 'planned', updatedAt: 2 }]);
  await engine.session.receive({ type: 'view.sub', subId: 'rail', view: { name: 'workRail', projectId: 'p' } });
  expect(rails(engine.sent)).toHaveLength(1);

  const { conn } = engine;
  const edit = (sql: string): void => conn.transaction(() => {
    conn.prepare(sql).run(slice(2));
    conn.changed('slices', slice(2));
  });
  edit(`UPDATE slices SET title = 'Renamed', updated_at = 3 WHERE id = ?`);
  await settle();
  expect(rails(engine.sent)).toHaveLength(1);

  edit(`UPDATE slices SET state = 'queued', queued_seq = 1, updated_at = 4 WHERE id = ?`);
  await settle();
  const pushed = rails(engine.sent);
  expect(pushed).toHaveLength(2);
  expect(ids(pushed[1]?.queued ?? [])).toEqual([slice(2)]);

  edit(`UPDATE slices SET state = 'planned', queued_seq = NULL, position = 0 WHERE id = ?`);
  await settle();
  expect(rails(engine.sent).at(-1)?.active[0]?.sliceCode).toBe('M1-2');
  edit(`DELETE FROM slices WHERE id = ?`);
  await settle();
  expect(rails(engine.sent).at(-1)?.active[0]?.sliceCode).toBe('M1-1');
});

const CHAT = '00000000-0000-4000-8000-000000000001';
const STEP_SESSION = '00000000-0000-4000-8000-000000000002';
const RUN = (n: number): string => `00000000-0000-4000-8002-${String(n).padStart(12, '0')}`;
const SNAPSHOT = JSON.stringify({
  slug: 'research', title: 'Research', kind: 'thinking',
  steps: [
    { step_name: 'investigate', step_type: 'agent', adapter: null, enabled: true },
    { step_name: 'approve', step_type: 'gate', adapter: 'owner-gate', enabled: true },
    { step_name: 'skipped', step_type: 'agent', adapter: null, enabled: false },
  ],
});

/** An engine with a Lead chat, whose playbook runs `addRun` adds (a run of `kind` with a card in the chat, unless `card` is false). */
function playbookEngine() {
  const engine = engineWith([{ n: 1, state: 'active', updatedAt: 1 }]);
  engine.conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES ('${CHAT}', 'Lead', 'claude', 1, 'open', 1, 1)`);
  const card = (n: number, state: string, status: string, gateNote?: string) => JSON.stringify({
    runId: RUN(n), workflowSlug: 'research', title: 'Research', objective: `Question ${n}`, initiatedBy: 'lead', state, error: null,
    steps: [{ name: 'investigate', type: 'agent', output: 'report', status, artifacts: [{ type: 'report', title: 'Findings', path: 'reports/f.md' }], sessionId: STEP_SESSION, startedAt: 5, endedAt: null },
      { name: 'approve', type: 'gate', output: 'none', status: 'pending', artifacts: [], sessionId: null, startedAt: null, endedAt: null, ...(gateNote ? { gateNote } : {}) }],
  });
  const cardState = (state: string): string => (state === 'active' ? 'running' : state);
  const addRun = (n: number, { kind = 'thinking', state = 'active', endedAt = null, withCard = true, sliceLess = true }: { kind?: string; state?: string; endedAt?: number | null; withCard?: boolean; sliceLess?: boolean } = {}) =>
    engine.conn.transaction(() => {
      engine.conn.prepare(`INSERT INTO runs (id, slice_id, lead_session_id, objective, pipeline_json, state, workflow_kind, created_at, updated_at, ended_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(RUN(n), sliceLess ? null : slice(1), CHAT, `Question ${n}`, SNAPSHOT, state, kind, n, n + 1, endedAt);
      engine.conn.changed('runs', RUN(n));
      if (withCard) saveNoticeCard(engine.conn, CHAT, `playbook:${RUN(n)}`, { noticeKind: 'playbook_run', state, text: card(n, cardState(state), 'running') }, n);
    });
  const setState = (n: number, state: string, status: string, gateNote?: string) => engine.conn.transaction(() => {
    engine.conn.prepare('UPDATE runs SET state = ?, updated_at = 99 WHERE id = ?').run(state, RUN(n));
    engine.conn.changed('runs', RUN(n));
    saveNoticeCard(engine.conn, CHAT, `playbook:${RUN(n)}`, { noticeKind: 'playbook_run', state: cardState(state), text: card(n, cardState(state), status, gateNote) }, 99);
  });
  return { engine, addRun, setState };
}

test('the rail lists every open playbook run and the 4 newest finished, from their cards, else from the run and its dispatches', () => {
  const { engine, addRun } = playbookEngine();
  addRun(1, { state: 'awaiting_gate' });
  addRun(2, { withCard: false });
  addRun(3, { kind: 'delivery' });
  addRun(4, { sliceLess: false });
  for (const n of [5, 6, 7, 8, 9]) addRun(n, { state: 'completed', endedAt: n + 2 });
  engine.conn.db.exec(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, outcome, created_at, updated_at, ended_at)
    VALUES ('d1', '${RUN(2)}', 'investigate', 'agent', 'ended', 'succeeded', 3, 4, 4)`);

  const { playbooks } = workRailSource(engine.conn).load();
  expect(playbooks.map((playbook) => [playbook.runId, playbook.state])).toEqual([
    [RUN(2), 'running'], [RUN(1), 'awaiting_gate'], [RUN(9), 'completed'], [RUN(8), 'completed'], [RUN(7), 'completed'], [RUN(6), 'completed'],
  ]);
  expect(playbooks[1]).toEqual({
    runId: RUN(1), workflowSlug: 'research', title: 'Research', objective: 'Question 1', state: 'awaiting_gate', error: null, createdAt: 1, updatedAt: 2,
    steps: [
      { name: 'investigate', type: 'agent', output: 'report', status: 'running', sessionId: STEP_SESSION, artifacts: [{ type: 'report', title: 'Findings', path: 'reports/f.md' }], startedAt: 5, endedAt: null },
      { name: 'approve', type: 'gate', output: 'none', status: 'pending', sessionId: null, artifacts: [], startedAt: null, endedAt: null },
    ],
  });
  expect(playbooks[0]?.steps).toEqual([
    { name: 'investigate', type: 'agent', output: 'report', status: 'succeeded', sessionId: null, artifacts: [], startedAt: 3, endedAt: 4 },
    { name: 'approve', type: 'gate', output: 'none', status: 'pending', sessionId: null, artifacts: [], startedAt: null, endedAt: null },
  ]);
});

test('a named run is read by id however old, with its card or else with its sessions and kept records, and follows its own changes', async () => {
  const { engine, addRun, setState } = playbookEngine();
  addRun(1, { state: 'awaiting_gate', endedAt: null });
  addRun(2, { state: 'failed', endedAt: 4, withCard: false, sliceLess: true });
  addRun(3, { kind: 'delivery' });
  for (const n of [5, 6, 7, 8]) addRun(n, { state: 'completed', endedAt: n + 2 });
  engine.conn.db.exec(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, outcome, summary, created_at, updated_at, ended_at)
    VALUES ('d1', '${RUN(2)}', 'investigate', 'agent', 'ended', 'failed', 'Kept report "Findings": reports/f.md', 3, 4, 4)`);
  engine.conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, dispatch_id, state, created_at, updated_at) VALUES ('${STEP_SESSION}', 'step', 'claude', 'd1', 'ended', 3, 4)`);
  const named = (n: number) => workRailSource(engine.conn, undefined, RUN(n) as RunId).load();

  const old = named(2);
  expect(old.playbooks.map((playbook) => playbook.runId)).not.toContain(RUN(2));
  expect(old.run).toMatchObject({ runId: RUN(2), state: 'failed', error: 'Kept report "Findings": reports/f.md' });
  expect(old.run?.steps[0]).toMatchObject({ sessionId: STEP_SESSION, artifacts: [{ type: 'report', title: 'Findings', path: 'reports/f.md' }] });
  expect(named(3).run).toBeNull();
  expect(workRailSource(engine.conn).load()).not.toHaveProperty('run');

  await engine.session.receive({ type: 'view.sub', subId: 'rail', view: { name: 'workRail', projectId: 'p', runId: RUN(1) as RunId } });
  setState(1, 'active', 'running', 'Go ahead');
  await settle();
  expect(rails(engine.sent).at(-1)?.run).toMatchObject({ runId: RUN(1), state: 'running' });
});

test('the playbooks read costs one statement over open rows and a bounded finished walk, with no sort, even beside many slice runs', () => {
  const { engine, addRun } = playbookEngine();
  addRun(1);
  engine.conn.db.exec('BEGIN');
  const insert = engine.conn.db.prepare(`INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, created_at, updated_at, ended_at)
    VALUES (?, 'o', '{}', 'completed', 'delivery', ?, ?, ?)`);
  for (let n = 2; n <= 300; n++) insert.run(RUN(n), n, n, n);
  engine.conn.db.exec('COMMIT');
  const statements: string[] = [];
  workRailSource({ prepare: (text) => (statements.push(text), engine.conn.db.prepare(text)) }).load();
  const playbooks = statements.find((text) => text.includes('INDEXED BY runs_open')) ?? '';
  const plan = (engine.conn.db.prepare(`EXPLAIN QUERY PLAN ${playbooks}`).all() as { detail: string }[]).map((row) => row.detail);
  expect(plan.some((detail) => detail.includes('USING INDEX runs_open'))).toBe(true);
  expect(plan.some((detail) => detail.includes('USING INDEX runs_playbook_recent'))).toBe(true);
  expect(plan.filter((detail) => detail.includes('TEMP B-TREE'))).toEqual([]);
});

test('a gate approval pushes the playbook once; other chat items and slice runs push nothing', async () => {
  const { engine, addRun, setState } = playbookEngine();
  addRun(1, { state: 'awaiting_gate' });
  await engine.session.receive({ type: 'view.sub', subId: 'rail', view: { name: 'workRail', projectId: 'p' } });
  expect(rails(engine.sent)).toHaveLength(1);

  engine.conn.transaction(() => {
    saveNoticeCard(engine.conn, CHAT, 'playbook:somebody-elses', { noticeKind: 'playbook_run', state: 'x', text: '{}' }, 3);
    engine.conn.db.exec(`INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, created_at, updated_at) VALUES ('${RUN(50)}', 'o', '{}', 'active', 'delivery', 50, 50)`);
    engine.conn.changed('runs', RUN(50));
  });
  await settle();
  expect(rails(engine.sent)).toHaveLength(1);

  setState(1, 'active', 'running', 'Go ahead');
  await settle();
  const pushed = rails(engine.sent);
  expect(pushed).toHaveLength(2);
  expect(pushed[1]?.playbooks[0]?.steps[1]).toMatchObject({ name: 'approve', gateNote: 'Go ahead' });
  expect(pushed[1]?.playbooks[0]).toMatchObject({ runId: RUN(1), state: 'running', updatedAt: 99 });
});

/** Adds a dispatch of run `n`'s step, ended at `endedAt` (open when null), and reports it changed. */
const dispatch = (engine: ReturnType<typeof playbookEngine>['engine'], id: string, n: number, step: string, outcome: string | null, endedAt: number | null, attempt = 1): void => engine.conn.transaction(() => {
  engine.conn.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, outcome, created_at, updated_at, ended_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 3, 4, ?)`).run(id, RUN(n), step, step === 'approve' ? 'gate' : 'agent', attempt, endedAt === null ? 'running' : 'ended', outcome, endedAt);
  engine.conn.changed('step_dispatches', id);
});

test('a run sent back from its gate reads pending while redone, then waiting (never failed) at the re-parked gate, from its dispatches', () => {
  const { engine, addRun } = playbookEngine();
  addRun(1, { state: 'awaiting_gate', withCard: false });
  dispatch(engine, 'd1', 1, 'investigate', 'revised', 4);
  dispatch(engine, 'd2', 1, 'approve', 'revised', 4);
  const statuses = () => workRailSource(engine.conn).load().playbooks[0]?.steps.map((step) => [step.name, step.status]);
  // the redo is under way (the run is unparked)
  engine.conn.db.exec(`UPDATE runs SET state = 'active' WHERE id = '${RUN(1)}'`);
  expect(statuses()).toEqual([['investigate', 'pending'], ['approve', 'pending']]);
  // the redone step succeeded again and the run parked at its gate once more
  engine.conn.db.exec(`UPDATE runs SET state = 'awaiting_gate' WHERE id = '${RUN(1)}'`);
  dispatch(engine, 'd3', 1, 'investigate', 'succeeded', 5, 2);
  expect(statuses()).toEqual([['investigate', 'succeeded'], ['approve', 'waiting']]);
});

test("an open playbook run's step dispatches push the rail when they change what it shows; an idle slice run's push nothing", async () => {
  const { engine, addRun } = playbookEngine();
  addRun(1, { withCard: false });
  addRun(2);
  engine.conn.db.exec(`INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, created_at, updated_at) VALUES ('${RUN(50)}', 'o', '{}', 'active', 'delivery', 50, 50)`);
  await engine.session.receive({ type: 'view.sub', subId: 'rail', view: { name: 'workRail', projectId: 'p' } });
  expect(rails(engine.sent)).toHaveLength(1);

  dispatch(engine, 'd-card', 2, 'investigate', 'succeeded', 4);
  engine.conn.transaction(() => {
    engine.conn.db.exec(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at) VALUES ('d-slice', '${RUN(50)}', 'build', 'agent', 'running', 3, 4)`);
    engine.conn.changed('step_dispatches', 'd-slice');
  });
  await settle();
  expect(rails(engine.sent)).toHaveLength(1);

  dispatch(engine, 'd1', 1, 'investigate', 'succeeded', 4);
  await settle();
  const pushed = rails(engine.sent);
  expect(pushed).toHaveLength(2);
  expect(pushed[1]?.playbooks.find((playbook) => playbook.runId === RUN(1))?.steps[0]).toMatchObject({ name: 'investigate', status: 'succeeded' });
});

test('a playbook step carries its latest dispatch\'s runner, model and summary, and the run keeps its whole objective over a clipped card', () => {
  const { engine, addRun } = playbookEngine();
  addRun(1);
  engine.conn.db.exec(`UPDATE runs SET objective = 'Question 1 in full, which the card clipped' WHERE id = '${RUN(1)}';
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, runner_kind, model_id, summary, state, created_at, updated_at, ended_at) VALUES
    ('d1', '${RUN(1)}', 'investigate', 'agent', 1, 'claude', 'old-model', 'first try', 'ended', 3, 4, 4),
    ('d2', '${RUN(1)}', 'investigate', 'agent', 2, 'codex', 'new-model', 'found it', 'ended', 5, 6, 6)`);
  const [playbook] = workRailSource(engine.conn).load().playbooks;
  expect(playbook?.objective).toBe('Question 1 in full, which the card clipped');
  expect(playbook?.steps[0]).toMatchObject({ runner: 'codex', model: 'new-model', summary: 'found it' });
  expect(playbook?.steps[1]).not.toHaveProperty('model');
});

test('an active slice carries its running dispatch and its step\'s place among its workflow\'s enabled steps', () => {
  const { engine, addRun } = playbookEngine();
  addRun(1, { sliceLess: false, withCard: false });
  engine.conn.db.exec(`UPDATE slices SET current_step = 'approve' WHERE id = '${slice(1)}';
    INSERT INTO pipeline_runtime (slice_id, run_id, updated_at) VALUES ('${slice(1)}', '${RUN(1)}', 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, runner_kind, model_id, effort, state, created_at, updated_at) VALUES
    ('d1', '${RUN(1)}', 'approve', 'gate', 'claude', 'live-model', 'medium', 'running', 7, 8)`);
  expect(workRailSource(engine.conn).load().active[0]).toMatchObject({
    activeRunner: 'claude', activeModel: 'live-model', activeEffort: 'medium', stepNames: ['investigate', 'approve'], stepStartedAt: 7, stepIndex: 2, stepTotal: 2,
  });
  expect(workRailSource(engine.conn).load().active[0]).not.toHaveProperty('activeWorkerId');
  engine.conn.db.exec("UPDATE step_dispatches SET worker_id = 'w1' WHERE id = 'd1'");
  expect(workRailSource(engine.conn).load().active[0]).toMatchObject({ activeWorkerId: 'w1' });
});

test('during retry backoff the rail keeps the latest start for the current step without showing a live runner', () => {
  const { engine, addRun } = playbookEngine();
  addRun(1, { kind: 'delivery', sliceLess: false, withCard: false });
  const { conn } = engine;
  conn.db.exec(`UPDATE slices SET current_step = 'investigate' WHERE id = '${slice(1)}';
    INSERT INTO pipeline_runtime (slice_id, run_id, next_retry_at, updated_at) VALUES ('${slice(1)}', '${RUN(1)}', 20, 8);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, runner_kind, state, outcome, created_at, updated_at, ended_at) VALUES
    ('d1', '${RUN(1)}', 'investigate', 'agent', 1, 'claude', 'ended', 'failed', 3, 4, 4),
    ('d2', '${RUN(1)}', 'investigate', 'agent', 2, 'codex', 'ended', 'failed', 5, 8, 8)`);
  const source = workRailSource(conn);
  const [retrying] = source.load().active;
  expect(retrying).toMatchObject({ nextRetryAt: 20, stepStartedAt: 5 });
  expect(retrying).not.toHaveProperty('activeRunner');

  conn.prepare('UPDATE pipeline_runtime SET next_retry_at = NULL WHERE slice_id = ?').run(slice(1));
  expect(source.load().active[0]).not.toHaveProperty('stepStartedAt');
});

test.each([
  {
    scenario: 'a clean merge',
    currentStep: 'merge',
    attempts: [['build', 1, 'succeeded'], ['test', 1, 'succeeded'], ['review', 1, 'succeeded', 'approve']],
    stepNames: ['build', 'test', 'review', 'merge'], stepIndex: 4,
    stepOutcomes: { build: 'succeeded', test: 'succeeded', review: 'succeeded' },
  },
  {
    scenario: 'a merge after an approved human gate (no dispatch of its own)',
    currentStep: 'merge', gated: true,
    attempts: [['build', 1, 'succeeded'], ['test', 1, 'succeeded'], ['review', 1, 'succeeded', 'approve']],
    stepNames: ['build', 'test', 'review', 'human_gate', 'merge'], stepIndex: 5,
    stepOutcomes: { build: 'succeeded', test: 'succeeded', review: 'succeeded', human_gate: 'succeeded' },
  },
  {
    scenario: 'repair after a failed check',
    currentStep: 'repair',
    attempts: [['build', 1, 'failed'], ['build', 2, 'succeeded'], ['test', 1, 'failed'], ['test', 2, 'failed']],
    stepNames: ['build', 'test', 'review', 'repair', 'merge'], stepIndex: 4,
    stepOutcomes: { build: 'succeeded', test: 'failed' },
  },
  {
    scenario: 'repair after a blocking dual review',
    currentStep: 'repair',
    attempts: [
      ['build', 1, 'succeeded'], ['test', 1, 'succeeded'],
      ['review', 1, 'succeeded', 'changes_needed', '{"round":"r1","merged":1}'],
      ['review', 2, 'succeeded', 'approve', '{"round":"r1"}'],
    ],
    stepNames: ['build', 'test', 'review', 'repair', 'merge'], stepIndex: 4,
    stepOutcomes: { build: 'succeeded', test: 'succeeded', review: 'failed' },
  },
  {
    scenario: 'a live replan before review and human approval (the failed repair is off the track)',
    currentStep: 'replan', gated: true,
    attempts: [['build', 1, 'succeeded'], ['test', 2, 'failed'], ['repair', 3, 'failed']],
    stepNames: ['build', 'test', 'review', 'human_gate', 'merge', 'replan'], stepIndex: 6,
    stepOutcomes: { build: 'succeeded', test: 'failed' },
  },
  {
    scenario: 'Test re-running after merge failed and repair succeeded (only repair survives downstream)',
    currentStep: 'test',
    attempts: [['build', 1, 'succeeded'], ['test', 1, 'succeeded'], ['review', 1, 'succeeded', 'approve'], ['merge', 1, 'failed'], ['repair', 1, 'succeeded']],
    stepNames: ['build', 'test', 'review', 'repair', 'merge'], stepIndex: 2,
    stepOutcomes: { build: 'succeeded', repair: 'succeeded' },
  },
  {
    scenario: 'Test running a third time after two changes_needed reviews and two repairs',
    currentStep: 'test',
    attempts: [['build', 1, 'succeeded'], ['test', 1, 'succeeded'], ['review', 1, 'succeeded', 'changes_needed'], ['repair', 1, 'succeeded'],
      ['test', 2, 'succeeded'], ['review', 2, 'succeeded', 'changes_needed'], ['repair', 2, 'succeeded']],
    stepNames: ['build', 'test', 'review', 'repair', 'merge'], stepIndex: 2,
    stepOutcomes: { build: 'succeeded', repair: 'succeeded' },
  },
  {
    scenario: 'Merge after repeated repair',
    currentStep: 'merge',
    attempts: [['repair', 1, 'succeeded'], ['repair', 2, 'succeeded'], ['review', 2, 'succeeded']],
    stepNames: ['build', 'test', 'review', 'repair', 'merge'], stepIndex: 5,
    stepOutcomes: { review: 'succeeded', repair: 'succeeded' },
  },
] as const)('the built-in Feature track shows actual attempts during $scenario', async ({ currentStep, attempts, stepNames, stepIndex, stepOutcomes, ...rest }) => {
  const { engine, addRun } = playbookEngine();
  addRun(1, { kind: 'delivery', sliceLess: false, withCard: false });
  const feature = checkedTemplate('feature');
  const workflow = 'gated' in rest ? { ...feature, steps: feature.steps.map((step) => (step.step_type === 'gate' ? { ...step, enabled: true } : step)) } : feature;
  const { conn } = engine;
  conn.prepare('UPDATE runs SET pipeline_json = ? WHERE id = ?').run(JSON.stringify(workflow), RUN(1));
  conn.prepare('UPDATE slices SET current_step = ? WHERE id = ?').run(currentStep, slice(1));
  conn.prepare('INSERT INTO pipeline_runtime (slice_id, run_id, updated_at) VALUES (?, ?, 1)').run(slice(1), RUN(1));
  const insert = conn.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, outcome, verdict, config_json, created_at, updated_at, ended_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 3, 4, ?)`);
  for (const [name, attempt, outcome, verdict = null, config = null] of [...attempts, [currentStep, 1 + Math.max(0, ...attempts.filter(([step]) => step === currentStep).map(([, attempt]) => attempt)), null]] as const) {
    const type = workflow.steps.find((step) => step.step_name === name)?.step_type ?? 'agent';
    insert.run(`${name}-${attempt}`, RUN(1), name, type, attempt, outcome === null ? 'running' : 'ended', outcome, verdict, config, outcome === null ? null : 3 + attempt);
  }
  const live = workRailSource(conn).load().active[0];
  expect(live?.stepOutcomes).toEqual(stepOutcomes);
  expect(live?.stepTypes).toMatchObject({ test: 'command', review: 'review' });
  expect(live?.stepDurationsMs).toEqual(stepNames.map(name => name in stepOutcomes ? attempts.findLast(([step]) => step === name)?.[1] ?? null : null));
  expect(live).toMatchObject({ currentStep, stepNames, stepIndex, stepTotal: stepNames.length });
  await expectReviewOutcome(conn, stepOutcomes);
});

async function expectReviewOutcome(conn: ReturnType<typeof testEngine>['conn'], outcomes: Readonly<Record<string, string>>) {
  if (outcomes.review === undefined) return;
  const detail = await projectHandlers(conn, () => 10)['pipeline.slice']({ sliceId: slice(1) });
  expect(detail.steps.find(step => step.name === 'review')?.status).toBe(outcomes.review);
}

async function expectTracks(engine: ReturnType<typeof testEngine>, currentStep: string, origin: string) {
  const { conn } = engine;
  const rail = workRailSource(conn).load().active[0];
  const detail = await projectHandlers(conn, () => 10)['pipeline.slice']({ sliceId: slice(1), limit: 1 });
  expect(rail).toMatchObject({ currentStep, stepOutcomes: { [origin]: 'succeeded' } });
  expect(detail.stepNames).toEqual(rail?.stepNames);
  expect(detail.stepOutcomes).toEqual(rail?.stepOutcomes);
  expect(detail.loopBack).toEqual(rail?.loopBack);
  return { rail, detail };
}

test('Replan carries across the runner’s restart and sits before Merge after re-verification', async () => {
  const engine = engineWith([{ n: 1, state: 'queued', updatedAt: 1 }]);
  const { conn } = engine;
  const id = slice(1);
  const clock = testClock();
  const { adapters } = scriptedAdapters({
    test: [{ outcome: 'failed', summary: '1 test failed', failureKind: 'tests_failed' }],
  });
  const runner = testRunner(conn, adapters, clock);
  runner.start(id, workflow('feature', {}, { test: { max_retries: 0 }, repair: { enabled: false } }));

  for (const step of ['build', 'test', 'replan']) {
    expect(workRailSource(conn).load().active[0]?.currentStep).toBe(step);
    clock.add(10);
    expect(await runner.advance(id)).toEqual({ status: 'progressed' });
  }
  expect(conn.prepare(`SELECT d.step_name, d.outcome FROM pipeline_runtime AS pr
    JOIN step_dispatches AS d ON d.id = pr.replan_dispatch_id WHERE pr.slice_id = ? AND d.run_id <> pr.run_id`).get(id))
    .toEqual({ step_name: 'replan', outcome: 'succeeded' });
  const { rail, detail } = await expectTracks(engine, 'build', 'replan');
  expect(rail?.stepOutcomes).toEqual({ replan: 'succeeded' });
  expect(detail.steps.map(step => step.name)).toEqual(['replan']);
  expect(conn.prepare('SELECT state FROM runs WHERE slice_id = ? ORDER BY created_at').all(id))
    .toEqual([{ state: 'replanned' }, { state: 'active' }]);

  for (const step of ['test', 'review', 'merge']) {
    clock.add(10);
    await runner.advance(id);
    const { rail } = await expectTracks(engine, step, 'replan');
    expect(rail?.stepNames).toEqual(['build', 'test', 'review', 'replan', 'merge']);
  }
});

test('a successful review Repair supersedes the Replan carried into this run', async () => {
  const engine = engineWith([{ n: 1, state: 'queued', updatedAt: 1 }]);
  const clock = testClock();
  const { adapters } = scriptedAdapters({ test: ['fail', 'fail'], review: ['changes_needed'] });
  const runner = testRunner(engine.conn, adapters, clock);
  const id = slice(1);
  runner.start(id, workflow('feature', {}, { repair: { max_retries: 0 } }));
  for (const step of ['build', 'test', 'repair', 'test', 'replan', 'build', 'test', 'review', 'repair']) {
    expect(workRailSource(engine.conn).load().active[0]?.currentStep).toBe(step);
    clock.add(10);
    await runner.advance(id);
  }
  const { rail, detail } = await expectTracks(engine, 'test', 'repair');
  expect(rail?.stepOutcomes?.replan).toBeUndefined();
  expect(detail.steps.find(step => step.name === 'replan')?.status).toBe('pending');

  await runner.run(id);
  const completed = await projectHandlers(engine.conn, clock.now)['pipeline.slice']({ sliceId: id });
  expect(completed).toMatchObject({ state: 'completed', currentStep: null, stepNames: ['build', 'test', 'review', 'repair', 'replan', 'merge'] });
  expect(completed.steps.filter(step => step.status === 'succeeded' && step.durationMs != null)).toHaveLength(6);
});

test.each([false, true])('a revised gate yields to the latest return with Repair enabled = %s', async enabled => {
  const engine = engineWith([{ n: 1, state: 'queued', updatedAt: 1 }]);
  const { conn } = engine;
  const id = slice(1);
  const runner = testRunner(conn, scriptedAdapters().adapters);
  runner.start(id, workflow('feature', {}, { human_gate: { enabled: true }, repair: { enabled } }));
  expect(await runner.run(id)).toEqual({ status: 'held' });
  runner.resolveGate(id, false, 'Revise the build', true);

  for (const step of [enabled ? 'repair' : 'build', 'test', 'review']) {
    const repaired = enabled && step !== 'repair';
    const { rail, detail } = await expectTracks(engine, step, repaired ? 'repair' : 'human_gate');
    expect(detail.steps.some(entry => entry.name === 'human_gate')).toBe(false);
    if (repaired) expect(rail?.stepOutcomes?.human_gate).toBeUndefined();
    expect(rail?.stepOutcomes?.merge).toBeUndefined();
    await runner.advance(id);
  }
  expect(await runner.advance(id)).toEqual({ status: 'held' });
  expect(workRailSource(conn).load().active[0]?.stepOutcomes?.human_gate).toBeUndefined();
  const detail = await projectHandlers(conn, () => 10)['pipeline.slice']({ sliceId: id });
  expect(detail.steps.some(step => step.name === 'human_gate')).toBe(false);
  expect(conn.prepare("SELECT count(*) AS n FROM step_dispatches WHERE step_type = 'gate'").get()).toEqual({ n: 0 });
});

test("stamping a running slice step's route pushes its runner and model live, though none of the slice's own columns changed", async () => {
  const { engine, addRun } = playbookEngine();
  addRun(1, { sliceLess: false, withCard: false });
  engine.conn.db.exec(`UPDATE slices SET current_step = 'investigate' WHERE id = '${slice(1)}';
    INSERT INTO pipeline_runtime (slice_id, run_id, updated_at) VALUES ('${slice(1)}', '${RUN(1)}', 1)`);
  dispatch(engine, 'd1', 1, 'investigate', null, null);
  await engine.session.receive({ type: 'view.sub', subId: 'rail', view: { name: 'workRail', projectId: 'p' } });
  expect(rails(engine.sent)[0]?.active[0]).not.toHaveProperty('activeModel');

  new RuntimeStore(engine.conn).stampRoute('d1', { runner: 'codex', model: 'live-model' });
  await settle();
  const pushed = rails(engine.sent);
  expect(pushed).toHaveLength(2);
  expect(pushed[1]?.active[0]).toMatchObject({ activeRunner: 'codex', activeModel: 'live-model', stepStartedAt: 3, stepIndex: 1, stepTotal: 2 });
});

test('workRail and pipeline.slice share merge-recovery ordering, scope warnings, and stopped loopBack omission', async () => {
  const engine = engineWith([{ n: 1, state: 'active', updatedAt: 1 }]);
  const { conn } = engine;
  const id = slice(1);
  conn.prepare('INSERT INTO runs (id, slice_id, objective, pipeline_json, state, workflow_kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 1)')
    .run(RUN(1), id, 'o', JSON.stringify(checkedTemplate('feature')), 'active', 'delivery');
  conn.prepare('INSERT INTO pipeline_runtime (slice_id, run_id, updated_at) VALUES (?, ?, 1)').run(id, RUN(1));
  conn.db.exec(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, outcome, verdict, created_at, updated_at, ended_at) VALUES
    ('b1', '${RUN(1)}', 'build', 'agent', 1, 'ended', 'succeeded', NULL, 1, 2, 2),
    ('t1', '${RUN(1)}', 'test', 'command', 1, 'ended', 'succeeded', NULL, 2, 3, 3),
    ('v1', '${RUN(1)}', 'review', 'review', 1, 'ended', 'succeeded', 'approve', 3, 4, 4),
    ('r1', '${RUN(1)}', 'repair', 'repair', 1, 'ended', 'succeeded', NULL, 4, 5, 5),
    ('m1', '${RUN(1)}', 'merge', 'merge', 1, 'ended', 'failed', NULL, 5, 6, 6),
    ('rb1', '${RUN(1)}', 'rebase_repair', 'repair', 1, 'ended', 'succeeded', NULL, 6, 9, 9),
    ('t2', '${RUN(1)}', 'test', 'command', 2, 'running', NULL, NULL, 9, 9, NULL)`);
  conn.prepare("INSERT INTO pipeline_events (slice_id, run_id, dispatch_id, kind, at) VALUES (?, ?, 'rb1', 'dispatch', 9)").run(id, RUN(1));
  conn.prepare("UPDATE slices SET current_step = 'test' WHERE id = ?").run(id);

  // In-scope rebase_repair keeps review succeeded and loops back from rebase_repair to test.
  const inScope = await expectTracks(engine, 'test', 'rebase_repair');
  expect(inScope.rail?.stepNames).toEqual(['build', 'test', 'review', 'repair', 'rebase_repair', 'merge']);
  expect(inScope.rail?.stepOutcomes).toEqual({ build: 'succeeded', review: 'succeeded', repair: 'succeeded', rebase_repair: 'succeeded' });
  expect(inScope.rail?.loopBack).toEqual({ from: 'rebase_repair', to: 'test' });

  // Scope warning on rebase_repair drops review's surviving outcome identically in both views.
  conn.prepare("INSERT INTO pipeline_events (slice_id, run_id, dispatch_id, kind, data_json, at) VALUES (?, ?, 'rb1', 'repair_scope_warning', '{\"files\":[\"other.ts\"]}', 10)").run(id, RUN(1));
  const warned = await expectTracks(engine, 'test', 'rebase_repair');
  expect(warned.rail?.stepOutcomes).toEqual({ build: 'succeeded', repair: 'succeeded', rebase_repair: 'succeeded' });
  expect(warned.detail.steps.find(step => step.name === 'review')?.status).toBe('pending');
  expect(warned.rail?.loopBack).toEqual({ from: 'rebase_repair', to: 'test' });

  // The new merge repairs warn the same way: a scope warning on either sends the review back to pending.
  for (const repair of ['check_repair', 'post_rebase_repair']) {
    conn.prepare("UPDATE step_dispatches SET step_name = ? WHERE id = 'rb1'").run(repair);
    const renamed = await expectTracks(engine, 'test', repair);
    expect(renamed.rail?.stepOutcomes).not.toHaveProperty('review');
    expect(renamed.detail.steps.find(step => step.name === 'review')?.status).toBe('pending');
  }
  conn.prepare("UPDATE step_dispatches SET step_name = 'rebase_repair' WHERE id = 'rb1'").run();

  // Stopping the slice omits loopBack in both views.
  conn.prepare("UPDATE slices SET hold_code = 'stopped', hold_message = 'Stopped', hold_since = 11 WHERE id = ?").run(id);
  const stopped = await expectTracks(engine, 'test', 'rebase_repair');
  expect(stopped.rail?.loopBack).toBeUndefined();
  expect(stopped.detail.loopBack).toBeUndefined();
});

test('a run snapshot with no step list leaves the slice without step progress', () => {
  const { engine, addRun } = playbookEngine();
  addRun(1, { sliceLess: false, withCard: false });
  engine.conn.db.exec(`UPDATE runs SET pipeline_json = '{}' WHERE id = '${RUN(1)}'; UPDATE slices SET current_step = 'build' WHERE id = '${slice(1)}';
    INSERT INTO pipeline_runtime (slice_id, run_id, updated_at) VALUES ('${slice(1)}', '${RUN(1)}', 1)`);
  expect(workRailSource(engine.conn).load().active[0]).not.toHaveProperty('stepIndex');
});

test('the Architecture review under way rides the rail from memory, and leaves it when the review ends', async () => {
  const engine = engineWith([]);
  let live: ReturnType<NonNullable<Parameters<typeof workRailSource>[1]>> = null;
  const source = await withinBudget(engine.conn.db, { maxQueries: 4, allowScans: { g: 'releases_open', r: 'runs_open' } },
    (db) => workRailSource(db, () => live));
  const idle = source.load();
  expect(idle.architecture).toBeNull();
  live = { runId: 'run', depth: 'deep', label: 'Auditing web…', progressPct: 50, startedAt: 1, sessionId: null };
  const changes = new Map([['architecture_checking', new Set(['1'])]]);
  const running = source.update(idle, changes);
  expect(running.architecture).toEqual(live);
  expect(source.update(running, changes)).toBe(running);
  live = null;
  expect(source.update(running, changes).architecture).toBeNull();
});

test('open A/B tests ride the rail with their trial progress, every session their trials opened, and only a change to their run or a new session re-reads them', () => {
  const { engine, addRun } = playbookEngine();
  addRun(1);
  const { conn } = engine;
  const challenger = { runner: 'codex', model: 'gpt-5', effort: 'high' };
  const trial = (title: string, status: string, arm: object | null) => ({ title, status, challenger: arm });
  const card = (...trials: object[]) => JSON.stringify({ workflow: {}, card: { runId: RUN(2), workflowSlug: 'feature', workflowTitle: 'Feature', stepName: 'build', challenger, trials } });
  const source = workRailSource(conn);
  const before = source.load();
  expect(before.abTests).toEqual([]);

  conn.db.prepare(`INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, created_at, updated_at) VALUES (?, 'ab', ?, 'active', 'delivery', 7, 7)`)
    .run(RUN(2), card(trial('One', 'completed', { passed: true }), trial('Two', 'failed', { passed: false }),
      { ...trial('Three', 'running', { passed: false, sessionId: STEP_SESSION }), startedAt: 8 }, trial('Four', 'pending', null)));
  const changes = new Map([['runs', new Set([RUN(2)])]]);
  const running = source.update(before, changes);
  expect(running.abTests).toEqual([{
    runId: RUN(2), workflowSlug: 'feature', workflowTitle: 'Feature', stepName: 'build', challenger, completedTrials: 2, totalTrials: 4, passedTrials: 1, failedTrials: 1,
    currentTrialTitle: 'Three', currentTrialStartedAt: 8, currentSessionId: STEP_SESSION, sessionIds: [], startedAt: 7,
  }]);
  expect(running.playbooks).toBe(before.playbooks);
  expect(source.update(running, changes)).toBe(running);

  // A trial's session is stored before the run's card names it, and stays listed once its dispatch ends.
  const [ended, starting, other] = [1, 2, 3].map((n) => `00000000-0000-4000-8009-${String(n).padStart(12, '0')}`) as [string, string, string];
  const openSession = (id: string, dispatchId: string | null) => {
    conn.db.prepare(`INSERT INTO sessions (id, agent_name, runner_kind, dispatch_id, state, created_at, updated_at) VALUES (?, 'challenger', 'codex', ?, 'running', 8, 8)`).run(id, dispatchId);
    return new Map([['sessions', new Set([id])]]);
  };
  conn.db.exec(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, outcome, created_at, updated_at, ended_at) VALUES
    ('ab1', '${RUN(2)}', 'build', 'agent', 1, 'ended', 'failed', 8, 9, 9), ('ab2', '${RUN(2)}', 'build', 'agent', 2, 'running', NULL, 9, 9, NULL)`);
  const first = source.update(running, openSession(ended, 'ab1'));
  expect(first.abTests?.[0]?.sessionIds).toEqual([ended]);
  const second = source.update(first, openSession(starting, 'ab2'));
  expect(second.abTests?.[0]?.sessionIds).toEqual([ended, starting]);
  expect(source.update(second, openSession(other, null))).toBe(second);

  conn.db.exec(`UPDATE runs SET state = 'completed', ended_at = 9 WHERE id = '${RUN(2)}'`);
  expect(source.update(second, changes).abTests).toEqual([]);
});

test('a live step queued for a slot says which, until the wait is cleared', () => {
  const { engine, source } = runningEngine({ 1: 10 });
  const { conn } = engine;
  conn.db.exec(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, state, config_json, created_at, updated_at)
    VALUES ('d1', '${RUN(1)}', 'test', 'command', 'tester', 1, 'running', '{"waitingFor":"test_slot"}', 1, 1)`);
  const waiting = source.load();
  expect(waiting.active[0]?.waitingFor).toBe('test_slot');

  conn.db.exec(`UPDATE step_dispatches SET config_json = '{}' WHERE id = 'd1'`);
  expect(source.update(waiting, new Map([['step_dispatches', new Set(['d1'])]])).active[0]).not.toHaveProperty('waitingFor');
});

test.each([['d1', 'd2'], ['d2', 'd1']])('a dual review keeps its slot wait until its last queued lane is through (%s granted first)', (first, last) => {
  const { engine, source } = runningEngine({ 1: 10 });
  const { conn } = engine;
  for (const [n, id] of ['d1', 'd2'].entries()) {
    conn.db.exec(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, state, config_json, created_at, updated_at)
      VALUES ('${id}', '${RUN(1)}', 'review', 'review', 'reviewer', ${n + 1}, 'running', '{"waitingFor":"agent_slot"}', 1, 1)`);
  }
  const grant = (before: ReturnType<typeof source.load>, id: string) => {
    conn.db.exec(`UPDATE step_dispatches SET config_json = '{}', updated_at = updated_at + 1 WHERE id = '${id}'`);
    return source.update(before, new Map([['step_dispatches', new Set([id])]]));
  };
  const one = grant(source.load(), first);
  expect(one.active[0]?.waitingFor).toBe('agent_slot');
  expect(grant(one, last).active[0]).not.toHaveProperty('waitingFor');
});

test('a playbook step with parallel lanes reads succeeded when a peer did, lists every lane, and adds no statement', () => {
  const { engine, addRun } = playbookEngine();
  addRun(2, { withCard: false });
  const insert = engine.conn.db.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, outcome, summary, config_json, attempt, created_at, updated_at, ended_at)
    VALUES (?, ?, 'investigate', 'agent', 'ended', ?, ?, ?, ?, 3, 4, 4)`);
  insert.run('l0', RUN(2), 'succeeded', 'Kept report "Findings": reports/a.md', '{"round":"r","lane":0}', 1);
  insert.run('l1', RUN(2), 'failed', 'timed out', '{"round":"r","lane":1}', 2);
  const statements: string[] = [];
  const { playbooks } = workRailSource({ prepare: (text) => (statements.push(text), engine.conn.db.prepare(text)) }).load();
  const [investigate] = playbooks[0]!.steps;
  expect(investigate?.status).toBe('succeeded');
  expect([investigate?.summary, investigate?.artifacts.map(({ path }) => path)]).toEqual(['Kept report "Findings": reports/a.md', ['reports/a.md']]);
  expect(investigate?.lanes?.map(({ lane, state }) => [lane, state])).toEqual([[0, 'succeeded'], [1, 'failed']]);
  expect(investigate?.lanes?.[0]?.artifacts).toEqual([{ type: 'report', title: 'Findings', path: 'reports/a.md' }]);
  expect(statements.filter((text) => text.includes('FROM step_dispatches AS d WHERE run_id IN'))).toHaveLength(1);
});
