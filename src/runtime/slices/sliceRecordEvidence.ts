import type { SliceCheck, SliceEvent, SliceEvidence, SliceRecord, SliceRevision } from '../../shared/contracts/slices';
import type { SliceRecordsHost } from './sliceRecordsTypes';
import { loopOf } from './sliceRecordView';

/** What happened to a slice and when, oldest first. */
export function history(host: SliceRecordsHost, project: string, specPath: string): SliceEvent[] {
  const record = host.get(project, specPath);
  return record
    ? host.deps.core.all<SliceEvent>('SELECT seq, slice_id AS sliceId, run_id AS runId, at, kind, state, text, actor FROM slice_events WHERE slice_id = ? ORDER BY seq', record.id)
    : [];
}

/** Where each check of a slice stands, as last ruled, in the order of its plan. */
export function checks(host: SliceRecordsHost, project: string, specPath: string): SliceCheck[] {
  const record = host.get(project, specPath);
  const rows = record ? host.deps.core.all<Omit<SliceCheck, 'evidence'> & { evidence: string }>('SELECT check_id AS checkId, n, status, reason, evidence, spec, ruled_by AS ruledBy, ruled_at AS ruledAt, stamp FROM slice_checks WHERE slice_id = ? ORDER BY n', record.id) : [];
  return rows.map((row) => ({ ...row, evidence: JSON.parse(row.evidence) as string[] }));
}

/** The owner opened a done slice: its dot on Home clears, for good. False when it is not done. */
export function seen(host: SliceRecordsHost, project: string, specPath: string): boolean {
  const record = host.get(project, specPath);
  if (!record || record.state !== 'done') {
    return false;
  }
  const { core } = host.deps;
  if (host.seenAt(record.id) === null) {
    core.run('INSERT OR IGNORE INTO delivered_seen (slice_id, seen_at) VALUES (?, ?)', record.id, core.clock.now());
    core.emit({ table: 'slices', op: 'update', id: record.id });
  }
  return true;
}

/** A builder ticked a task of its slice's plan. False when the job is not a slice's. */
export function taskDone(host: SliceRecordsHost, runId: string, n: number, by: string): boolean {
  const record = host.ofRun(runId);
  if (!record) {
    return false;
  }
  const { core } = host.deps;
  core.run('INSERT OR IGNORE INTO slice_tasks (slice_id, n, done_by, done_at) VALUES (?, ?, ?, ?)', record.id, n, by, core.clock.now());
  core.emit({ table: 'slices', op: 'update', id: record.id, runId });
  return true;
}

/** How big a check the slice's build gets, as its pipeline decided it (before the build, then after it). False when the job is not a slice's. */
export function tiered(host: SliceRecordsHost, runId: string, tier: NonNullable<SliceRecord['tier']>): boolean {
  const record = host.ofRun(runId);
  if (!record || host.stopped) {
    return false;
  }
  if (record.tier !== tier) {
    host.deps.core.run('UPDATE slices SET tier = ? WHERE id = ?', tier, record.id);
    host.deps.core.emit({ table: 'slices', op: 'update', id: record.id, runId });
  }
  return true;
}

/**
 * A job's checks were ruled on (after a round of reviews, or when its build was approved): each check
 * now stands as this ruling says, by its id. Checks the ruling does not name are left as they were.
 */
export function ruled(host: SliceRecordsHost, runId: string, ruling: { spec: string; verifier: string; results: { n: number; status: string; reason?: string; evidence: string[]; by?: string }[] }, idOf: (n: number) => string, stamp?: string): void {
  const record = host.ofRun(runId);
  if (!record || host.stopped) {
    return;
  }
  const { core } = host.deps;
  const now = core.clock.now();
  if (stamp) {
    core.run('UPDATE slices SET stamp = ? WHERE id = ?', stamp, record.id);
  }
  for (const row of ruling.results) {
    core.run(
      `INSERT INTO slice_checks (slice_id, check_id, n, status, reason, evidence, spec, run_id, ruled_by, ruled_at, stamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (slice_id, check_id) DO UPDATE SET n = excluded.n, status = excluded.status, reason = excluded.reason, evidence = excluded.evidence, spec = excluded.spec, run_id = excluded.run_id, ruled_by = excluded.ruled_by, ruled_at = excluded.ruled_at, stamp = excluded.stamp`,
      record.id, idOf(row.n), row.n, row.status, row.reason ?? null, JSON.stringify(row.evidence), ruling.spec, runId, row.by ?? ruling.verifier, now, stamp ?? null,
    );
    // The ruling is itself evidence for the check, on this code: what the reviewer showed, or why it is not met
    keep(host, record, { checkId: idOf(row.n), kind: 'review', result: row.status === 'met' ? 'passed' : row.status === 'not-met' ? 'failed' : 'unknown', text: row.reason ?? '', files: row.evidence, stamp: stamp ?? null, by: row.by ?? ruling.verifier, source: `ruling:${runId}:${stamp ?? now}:${idOf(row.n)}:${row.by ?? ruling.verifier}` });
  }
  core.emit({ table: 'slices', op: 'update', id: record.id, runId });
}

/** The evidence recorded for a slice, oldest first: each says whether it is on the code the slice is at now. */
export function evidence(host: SliceRecordsHost, project: string, specPath: string): SliceEvidence[] {
  const record = host.get(project, specPath);
  const rows = record
    ? host.deps.core.all<Omit<SliceEvidence, 'files' | 'current'> & { files: string; phase: string }>('SELECT id, check_id AS checkId, kind, result, text, files, stamp, phase, recorded_by AS by, at FROM slice_evidence WHERE slice_id = ? ORDER BY id', record.id)
    : [];
  // (a test run made while it was being merged is on the code as merged: it counts as now)
  return rows.map(({ phase, ...row }) => ({ ...row, files: JSON.parse(row.files) as string[], current: phase === 'merging' || (!!row.stamp && row.stamp === record?.stamp) }));
}

/** A slice's revisions, oldest first: the code put up at one commit each time its build was approved. */
export function revisions(host: SliceRecordsHost, project: string, specPath: string): SliceRevision[] {
  const record = host.get(project, specPath);
  const rows = record
    ? host.deps.core.all<{ n: number; commit: string | null; at: number; met: number; total: number; outcome: 'approved' | 'changes' | null; outcomeAt: number | null; outcomeText: string | null }>(
        'SELECT n, commit_id AS "commit", at, met, total, outcome, outcome_at AS outcomeAt, outcome_text AS outcomeText FROM slice_revisions WHERE slice_id = ? ORDER BY n',
        record.id,
      )
    : [];
  return rows.map((row, index) => ({ ...row, current: index === rows.length - 1 }));
}

/** The revision the latest approved build-and-review of a slice put up, if it has put one up. */
export function revisionOf(host: SliceRecordsHost, record: SliceRecord): { n: number; outcome: string | null } | undefined {
  const loop = record.runId ? loopOf(host, record.runId) : undefined;
  return loop ? host.deps.core.get<{ n: number; outcome: string | null }>('SELECT n, outcome FROM slice_revisions WHERE slice_id = ? AND (loop_id = ? OR (loop_id IS NULL AND run_id = ? AND at >= ?)) ORDER BY n DESC LIMIT 1', record.id, loop.id, record.runId, loop.endedAt ?? 0) : undefined;
}

/**
 * The covering test of each check proved by tests, passed in Relay's own run on this code (D.3): evidence for its check,
 * recorded by Relay, once for each piece of code.
 */
export function covered(host: SliceRecordsHost, runId: string, rows: { checkId: string; text: string; files: string[] }[], stamp: string): void {
  const record = host.ofRun(runId);
  if (!record || host.stopped) {
    return;
  }
  for (const row of rows) {
    keep(host, record, { checkId: row.checkId, kind: 'tests', result: 'passed', text: row.text, files: row.files, stamp, by: 'Relay', source: `covered:${runId}:${stamp}:${row.checkId}` });
  }
  host.deps.core.emit({ table: 'slices', op: 'update', id: record.id, runId });
}

export function keep(host: SliceRecordsHost, record: SliceRecord, input: { checkId: string | null; kind: SliceEvidence['kind']; result: SliceEvidence['result']; text: string; files: string[]; stamp: string | null; by: string; source: string | null }): number {
  const { core } = host.deps;
  core.run(
    'INSERT OR IGNORE INTO slice_evidence (slice_id, check_id, kind, result, text, files, stamp, phase, recorded_by, run_id, source, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    record.id, input.checkId, input.kind, input.result, input.text, JSON.stringify(input.files), input.stamp, record.state, input.by, record.runId, input.source, core.clock.now(),
  );
  return core.get<{ id: number }>('SELECT max(id) AS id FROM slice_evidence WHERE slice_id = ?', record.id)?.id ?? 0;
}

/** Each run of the tests Relay made for a slice's job is evidence for the slice as a whole, on exactly the code it ran on. */
export function testRuns(host: SliceRecordsHost, record: SliceRecord): void {
  const { core, store } = host.deps;
  for (const check of store.listChecks(record.runId as string).filter((candidate) => candidate.state === 'passed' || candidate.state === 'failed' || candidate.state === 'errored')) {
    const counts = check.passCount !== null ? `${check.passCount} passed${check.failCount ? `, ${check.failCount} failed` : ''}` : check.state === 'passed' ? 'passed' : check.state === 'failed' ? 'failed' : 'could not run';
    const before = core.get<{ n: number }>('SELECT count(*) AS n FROM slice_evidence WHERE slice_id = ?', record.id)?.n ?? 0;
    keep(host, record, { checkId: null, kind: 'tests', result: check.state === 'passed' ? 'passed' : 'failed', text: `${check.command}: ${counts}`, files: [], stamp: check.treeStamp || null, by: 'Relay', source: `check:${check.id}` });
    // (while it is being built, tested and reviewed, the code it was last tested on is the code it is at)
    if ((core.get<{ n: number }>('SELECT count(*) AS n FROM slice_evidence WHERE slice_id = ?', record.id)?.n ?? 0) > before && check.treeStamp && record.state !== 'merging') {
      core.run('UPDATE slices SET stamp = ? WHERE id = ?', check.treeStamp, record.id);
    }
  }
}

/** A slice's build was approved: the code as it is, at its commit, is a revision (R1, the next time R2…). */
export function revise(host: SliceRecordsHost, record: SliceRecord): void {
  const { core } = host.deps;
  const runId = record.runId as string;
  const next = (core.get<{ n: number }>('SELECT coalesce(max(n), 0) AS n FROM slice_revisions WHERE slice_id = ?', record.id)?.n ?? 0) + 1;
  // (the same approval, seen again after a restart, is not a second revision; changes the owner asked for,
  // built on the same job and approved again, are one)
  const loop = loopOf(host, runId);
  if (revisionOf(host, record)) {
    return;
  }
  const checks = core.all<{ status: string }>('SELECT status FROM slice_checks WHERE slice_id = ?', record.id);
  const stamp = (host.get(record.project, record.specPath) as SliceRecord).stamp ?? null;
  core.run('INSERT INTO slice_revisions (slice_id, n, commit_id, stamp, run_id, loop_id, met, total, at) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?)', record.id, next, stamp, runId, loop?.id ?? null, checks.filter((check) => check.status === 'met').length, checks.length, core.clock.now());
  void host.deps
    .headOf?.(runId)
    .then((commit) => commit && core.run('UPDATE slice_revisions SET commit_id = ? WHERE slice_id = ? AND n = ? AND commit_id IS NULL', commit, record.id, next))
    .catch(() => undefined);
}
