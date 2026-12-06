import type { Run } from '../../shared/contracts/orchestration';
import type { SliceRecord, SliceState } from '../../shared/contracts/slices';
import { revise, testRuns } from './sliceRecordEvidence';
import { COLUMNS, markedLine, norm, plain, type Marked, type SliceRecordsHost } from './sliceRecordsTypes';
import { loopOf, sentBackText, where } from './sliceRecordView';

/**
 * Forgets a slice the owner deleted: its record and its history go with its plan, so a new slice written later under
 * the same name starts fresh (not failed with the old reason, nor done and never to be built).
 */
export function forget(host: SliceRecordsHost, project: string, specPath: string): void {
  const record = host.raw(project, specPath);
  // (its cards end with it, record or none: nothing is left to answer them for)
  host.deps.questionsEnd?.({ specPath: norm(specPath) }, 'the slice was deleted');
  if (!record) {
    return;
  }
  const { core } = host.deps;
  core.transaction(() => {
    for (const table of ['slice_events', 'slice_checks', 'slice_tasks', 'slice_evidence', 'slice_revisions', 'file_changes', 'slice_log']) {
      core.run(`DELETE FROM ${table} WHERE slice_id = ?`, record.id);
    }
    core.run('DELETE FROM slices WHERE id = ?', record.id);
  });
  core.emit({ table: 'slices', op: 'update', id: record.id });
}

/**
 * A slice of the new core put back to Planned (`Pipeline.putBack`): its record keeps its id and its history, and no
 * longer stands for a build, so every screen reads it as Planned until it is built again (`attach` takes it up).
 */
export function putBack(host: SliceRecordsHost, sliceId: string): void {
  const record = host.byId(sliceId);
  if (!record?.runId) {
    return;
  }
  const { core } = host.deps;
  host.note(record, 'state', null, 'put back to Planned');
  core.run('UPDATE slices SET run_id = NULL, state = ?, reason = NULL, marked_json = NULL, updated_at = ? WHERE id = ?', 'planned', core.clock.now(), record.id);
  core.emit({ table: 'slices', op: 'update', id: record.id });
  host.deps.log.info('slice.put_back', { sliceId: record.id, runId: record.runId });
  host.deps.questionsEnd?.(record, 'the slice was put back to Planned');
}

/** A clash between a job's work and work merged before it was settled by its builder, or could not be. */
export function clashed(host: SliceRecordsHost, runId: string, files: string[], settled: boolean): void {
  const record = host.ofRun(runId);
  if (!record || host.stopped) {
    return;
  }
  const named = `${files.slice(0, 3).join(', ')}${files.length > 3 ? ` and ${files.length - 3} more` : ''}`;
  host.note(record, 'clash', null, settled ? `a clash in ${named} was settled by its builder` : `a clash in ${named} could not be settled`);
  host.deps.core.emit({ table: 'slices', op: 'update', id: record.id, runId });
}

/** A job for a slice's spec has begun: the slice is being built by it (built again, when it was built before). */
export function attach(host: SliceRecordsHost, run: Run): SliceRecord | undefined {
  const { core, journal } = host.deps;
  const project = journal.getSession(run.coordinatorSessionId)?.cwd;
  if (!run.specPath || !project) {
    return undefined;
  }
  const specPath = norm(run.specPath);
  const now = core.clock.now();
  const existing = host.raw(project, specPath);
  if (existing?.runId === run.id) {
    return existing;
  }
  if (existing) {
    // (built again: what was ruled of its checks was ruled of other code)
    // (its evidence and its revisions are kept: evidence from older code is shown as older, and the next approval is the next revision;
    // the code stamp goes, so none of the old build's evidence reads as current before the new build is first checked)
    core.run('DELETE FROM slice_checks WHERE slice_id = ?', existing.id);
    core.run('DELETE FROM slice_tasks WHERE slice_id = ?', existing.id);
    core.run('UPDATE slices SET run_id = ?, state = ?, reason = NULL, marked_json = NULL, tier = NULL, stamp = NULL, updated_at = ? WHERE id = ?', run.id, 'building', now, existing.id);
  } else {
    core.run('INSERT INTO slices (id, project, spec_path, state, run_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', core.ids.next(), project, specPath, 'building', run.id, now, now);
  }
  const record = host.get(project, specPath) as SliceRecord;
  // (built again after it was merged: a follow-up to what is already in, said with what it is for)
  host.note(record, 'state', 'building', existing ? (existing.state === 'done' ? `a follow-up after it was merged: ${run.objective.split('\n')[0].slice(0, 100)}` : 'built again') : '');
  core.emit({ table: 'slices', op: existing ? 'update' : 'insert', id: record.id, runId: run.id });
  host.deps.log.info('slice.building', { sliceId: record.id, runId: run.id, again: !!existing });
  return record;
}

/**
 * Brings every slice that is not done in step with what the engine knows of its job. Safe to call at any time, any number of times.
 * `settled`: the done slices (by id and job) whose earlier builds were already set aside, kept by the caller across syncs.
 */
export function sync(host: SliceRecordsHost, settled: Set<string>): void {
  if (host.stopped) {
    return;
  }
  const { core } = host.deps;
  // A done slice's earlier builds are set aside once, when it is first seen done: at engine start `settled` is empty, so
  // a slice that finished just before a restart is caught by this first pass; after that only one just done is new here
  const recent = core.all<{ id: string; runId: string }>(`SELECT id, run_id AS runId FROM slices WHERE state = 'done' AND run_id IS NOT NULL AND marked_json IS NULL AND updated_at > ?`, core.clock.now() - 7 * 24 * 60 * 60_000);
  const fresh = recent.filter((done) => !settled.has(`${done.id}:${done.runId}`)).map((done) => done.id);
  // A second build of a slice that is done, still at work when the first was merged, is cleared away once it has come to rest:
  // the done slices that still have another, unmerged build holding a copy (as `supersede` finds them, in one query)
  const leftover = core.all<{ id: string }>(`SELECT DISTINCT s.id FROM runs r
    CROSS JOIN worktrees w ON w.id = r.worktree_id
    CROSS JOIN sessions se ON se.id = r.coordinator_session_id
    CROSS JOIN slices s ON s.project = se.cwd AND s.spec_path = replace(r.spec_path, '\\', '/') AND s.run_id != r.id
    WHERE r.worktree_id IS NOT NULL AND r.spec_path IS NOT NULL AND r.landed_at IS NULL AND w.state = 'ready' AND s.state = 'done' AND s.marked_json IS NULL`);
  for (const id of new Set([...fresh, ...leftover.map((row) => row.id)])) {
    const done = core.get<SliceRecord>(`SELECT ${COLUMNS} FROM slices WHERE id = ?`, id) as SliceRecord;
    host.deps.supersede(done.project, done.specPath, done.runId as string);
    settled.add(`${done.id}:${done.runId}`);
  }
  for (const record of core.all<SliceRecord>(`SELECT ${COLUMNS} FROM slices WHERE state != 'done' AND run_id IS NOT NULL`)) {
    testRuns(host, record);
    const next = where(host, record);
    if (next.state !== record.state || next.reason !== record.reason) {
      set(host, record, next.state, next.reason);
    }
  }
}

/** How merging a job's work went (said by Runtime.land, whoever asked for it): a merged slice records its commit. */
export function landed(host: SliceRecordsHost, runId: string, result: { state: string; commit?: string; into?: string }): void {
  const record = host.ofRun(runId);
  if (!record) {
    return;
  }
  if (host.stopped) {
    return;
  }
  if ((result.state === 'added' || result.state === 'nothing') && host.deps.store.landedAt(runId) !== null) {
    host.deps.core.run('UPDATE slices SET merge_commit = ?, merged_into = ?, merged_at = ? WHERE id = ?', result.commit ?? null, result.into ?? null, host.deps.store.landedAt(runId), record.id);
  } else if (host.deps.store.landingOf(runId) === null) {
    // Not merged, and nothing recorded against it (an agent was still at work in its worktree)
    return;
  }
  host.sync();
}

/** An agent in a chat asked Relay for something to be done with a slice (built, tried again, sent back): kept in its history, with who. */
export function asked(host: SliceRecordsHost, project: string, specPath: string, text: string): void {
  const record = host.get(project, specPath);
  if (record) {
    host.note(record, 'asked', null, text);
    host.deps.core.emit({ table: 'slices', op: 'update', id: record.id, ...(record.runId ? { runId: record.runId } : {}) });
  }
}

/** What a slice was marked as by hand, for the job it has now. */
export function markOf(host: SliceRecordsHost, record: SliceRecord): Marked | undefined {
  const row = host.deps.core.get<{ marked: string | null }>('SELECT marked_json AS marked FROM slices WHERE id = ?', record.id);
  if (!row?.marked) {
    return undefined;
  }
  try {
    const marked = JSON.parse(row.marked) as Marked;
    return marked.runId === record.runId ? marked : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Marks a slice by hand, with who says so and why. Done: for one that failed although its work is in (it was
 * finished outside its job). Not done: for one that is done although what was merged does not work; trying it
 * again then builds it again. Nothing else can be marked: a slice at work says where it is by itself.
 * Returns why it was refused, or null.
 */
export function mark(host: SliceRecordsHost, project: string, specPath: string, input: { as: 'done' | 'failed'; reason: string; by: string }): string | null {
  const record = host.get(project, specPath);
  if (!record?.runId) {
    return 'it has never been built, so it has no status to mark';
  }
  if (input.as === 'done' ? record.state !== 'failed' : record.state !== 'done') {
    return input.as === 'done' ? `only a slice that failed can be marked done, and this one is ${record.state}` : `only a slice that is done can be marked not done, and this one is ${record.state}`;
  }
  const marked: Marked = { as: input.as, reason: plain(input.reason), by: input.by, at: host.deps.core.clock.now(), runId: record.runId };
  host.deps.core.run('UPDATE slices SET marked_json = ? WHERE id = ?', JSON.stringify(marked), record.id);
  set(host, record, input.as, input.as === 'failed' ? markedLine(marked) : null);
  return null;
}

/**
 * The owner stops a slice's build: the job it is building with now, for the caller to stop. Its work stays in its
 * copy, and it is recorded as stopped, not failed: building it again carries on from that work. Only a build under
 * way can be stopped; one being merged, or waiting for the owner, cannot. Returns why it was refused, or the job.
 */
export function stopBuild(host: SliceRecordsHost, project: string, specPath: string): { runId: string } | { problem: string } {
  const record = host.get(project, specPath);
  // (one its check and its builder could not settle is the owner's to stop too: its copy is kept until they delete the slice)
  const unsettled = record?.state === 'failed' && !!record.runId && loopOf(host, record.runId)?.endedReason === 'unsettled';
  if (!record?.runId || (!unsettled && !['building', 'checking', 'reviewing'].includes(record.state))) {
    return { problem: record?.state === 'merging' ? 'It is being merged now, so it cannot be stopped.' : 'It is not being built, so there is nothing to stop.' };
  }
  const marked: Marked = { as: 'stopped', reason: 'stopped by you; its work is kept', by: 'you', at: host.deps.core.clock.now(), runId: record.runId };
  host.deps.core.run('UPDATE slices SET marked_json = ? WHERE id = ?', JSON.stringify(marked), record.id);
  set(host, record, 'stopped', null);
  return { runId: record.runId };
}

/**
 * Relay restarted part-way through a slice's build and could not pick it up again (an agent's conversation would
 * not resume): it failed, with its work kept in its copy, and trying it again carries on there. Cut off a second
 * time (it was already carried on once by itself), it says so. The job is the caller's to stop.
 */
export function cutOff(host: SliceRecordsHost, project: string, specPath: string, runId: string): void {
  const record = host.get(project, specPath);
  if (!record || record.runId !== runId) {
    return;
  }
  const again = !!host.deps.core.get<{ n: number }>(`SELECT COUNT(*) AS n FROM slice_events WHERE slice_id = ? AND state = 'failed' AND text LIKE 'Relay restarted part-way%'`, record.id)?.n;
  const reason = again
    ? 'Relay restarted part-way through its build, and could not pick it up again, even after carrying it on once by itself. Its work so far is kept'
    : 'Relay restarted part-way through its build, and could not pick it up again. Its work so far is kept';
  const marked: Marked = { as: 'cutoff', reason, by: 'Relay', at: host.deps.core.clock.now(), runId };
  host.deps.core.run('UPDATE slices SET marked_json = ? WHERE id = ?', JSON.stringify(marked), record.id);
  set(host, record, 'failed', reason);
}

export function set(host: SliceRecordsHost, record: SliceRecord, state: SliceState, reason: string | null): void {
  const { core } = host.deps;
  core.run('UPDATE slices SET state = ?, reason = ?, updated_at = ? WHERE id = ?', state, reason, core.clock.now(), record.id);
  if (state !== record.state) {
    // (its tests ran and passed faster than this looked: the step is in its history all the same)
    if (record.state === 'building' && state === 'reviewing' && record.runId && host.deps.store.listChecks(record.runId).length) {
      host.note(record, 'state', 'checking', '');
    }
    const now = host.get(record.project, record.specPath) as SliceRecord;
    const merged = state === 'done' && now.mergeCommit ? `merged into ${now.mergedInto ?? 'your branch'} as ${now.mergeCommit}` : '';
    const marked = state === 'done' ? host.markOf(now) : undefined;
    // (marked by hand: by whoever said so; stopped: by the owner; anything else Relay moved)
    const by = host.markOf(now);
    host.note(record, 'state', state, reason ?? (marked ? markedLine(marked) : merged || sentBackText(host, record, state)), by && (state === 'stopped' || by.as === state) ? (by.by === 'you' ? 'owner' : by.by || 'relay') : 'relay');
  }
  // (what it does now, in its builder's own sentence, kept on the record once its build is approved: the done card's "Does now")
  if ((state === 'merging' || state === 'done') && record.runId) {
    const said = host.deps.store.listTasks(record.runId).filter((task) => task.role === 'build' && typeof (task.result as { doesNow?: unknown } | null)?.doesNow === 'string').at(-1);
    const doesNow = said ? String((said.result as { doesNow: string }).doesNow).trim() : '';
    if (doesNow && doesNow !== record.doesNow) {
      core.run('UPDATE slices SET does_now = ? WHERE id = ?', doesNow, record.id);
    }
  }
  // (a revision is put up the moment its build is approved, to be merged)
  if (state === 'merging' && record.state !== 'merging' && record.state !== 'awaiting' && record.runId) {
    revise(host, record);
  }
  core.emit({ table: 'slices', op: 'update', id: record.id, ...(record.runId ? { runId: record.runId } : {}) });
  host.deps.log.info('slice.state', { sliceId: record.id, runId: record.runId, from: record.state, to: state, ...(reason ? { reason } : {}) });
  // (marked done by hand: nothing was merged, so no earlier build's work is replaced by it)
  if (state === 'done' && record.runId && !host.markOf(record)) {
    host.deps.supersede(record.project, record.specPath, record.runId);
  }
  if (state === 'done' || state === 'failed') {
    // (as it stands now: with its merge, when it has one)
    host.deps.ended?.(host.get(record.project, record.specPath) as SliceRecord);
  }
  if (state !== record.state && (state === 'stopped' || state === 'done')) {
    host.deps.questionsEnd?.(record, state === 'stopped' ? 'the slice was stopped' : 'the slice was merged');
  }
}
