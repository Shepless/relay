import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { architectureAuditReadOutput, type AuditIssueDetail, type AuditLayer, type AuditModule, type AuditProgress } from '@relay-v3/contract';
import { openProjectDatabase } from '@relay-v3/storage';
import { expect, onTestFinished, test } from 'vitest';
import { systemAuditMigration } from '@relay-v3/storage/testing';
import { AuditStore } from './audit-store';

const id = (n: number) => n.toString(16).padStart(64, '0');
const commitSha = 'a'.repeat(40);
const page = <T>(...items: T[]) => ({ items, total: items.length, nextCursor: null });
const overlay = { issueCount: 0, issueIds: page<string>(), boundaryBreakCount: 0, pureViolationCount: 0 };
const ref = { type: 'module', id: id(1) } as const;
const layers: AuditLayer[] = (['interface','core','data','external','unknown'] as const).map((key, order) => ({
  id: key, label: ['UI / Interface','Logic / Core','Storage / Data','Infrastructure / External','Unclassified'][order]!,
  order, moduleCount: order === 1 ? 2 : 0,
}));
const summary = { layers, moduleCount: 2, edgeCount: 1, concernCount: 1, rootId: null };
const node = (order: number): AuditModule => ({
  id: id(order), order, parentId: null, kind: 'folder', label: 'Code', role: 'Source', roleSource: 'path', layerId: 'core',
  ownerIds: page<string>(), paths: page<string>(), fileCount: 1, childCount: 0, uncovered: true, overlap: false,
  missingPath: false, coverage: { knownSyntax: 1, generic: 0, unread: 0, unresolved: 0 }, overlay,
});
const progress: AuditProgress = {
  runId: 'one', rev: 1, source: 'manual', state: 'reviewing', startedAt: 1, commitSha,
  checkedAreas: 0, totalAreas: 1, checkedFiles: 1, totalFiles: 1, completedChunks: 0, remainingChunks: 1,
  starts: 1, inputBytes: 0, outputBytes: 0, interval: { deadline: 100, inputRemaining: 10, outputRemaining: 10 },
  usage: null, route: null, reason: null, message: null, canResume: false, mayHaveSpent: true,
};
const git = { id: id(5), source: 'git' as const, path: 'a.ts', commitSha, blob: commitSha, docHash: null,
  startLine: 1, startColumn: 1, endLine: 1, endColumn: 2, snippet: 'x' };
function finding(n: number) {
  const issue: AuditIssueDetail = {
    id: id(n), title: 'Two rules', kind: 'Duplicate logic', status: 'open', needsRecheck: false, rev: 1,
    commitSha, expiresAt: null, problem: 'Two decisions', where: page(git), howToFix: 'Share the rule', verify: 'Test both',
    moduleIds: page(ref.id), edgeIds: page<string>(), concernIds: page<string>(), proposal: null,
    details: { responsibility: 'Reports', anchor: id(n), canonicalHome: 'Reports', preserve: 'Both',
      counterEvidence: 'None', commitSha, reason: null, fixRef: null },
  };
  return { issue, materialDigest: id(n), expectedRev: 0, refs: [ref,ref], citations: [git] };
}

function stage(store: AuditStore, run: string) {
  store.begin(run, 'digest');
  store.stage(run, [
    { family: 'module', value: { ...node(1), paths: { items: ['a'], total: 2, nextCursor: null } } },
    { family: 'membership', ref, relation: 'paths', value: 'a' },
    { family: 'membership', ref, relation: 'paths', value: 'b' }, { family: 'module', value: node(2) },
    { family: 'edge', scopeId: null, value: { id: id(3), fromId: id(1), toId: id(2), kind: 'bypass', label: 'Skips',
      siteCount: 1, memberCount: 0, ruleId: id(1), actualTargetId: null, overlay: { ...overlay, boundaryBreakCount: 1 } } },
    { family: 'concern', value: { id: id(4), label: 'Reports', responsibility: 'Outputs', state: 'split',
      explanation: 'Two rules', ownerModuleIds: page<string>(), moduleIds: page(id(1)), edgeIds: page(id(3)),
      checkedModules: 1, totalModules: 1, overlay } },
    { family: 'membership', ref: { type: 'concern', id: id(4) }, relation: 'moduleIds', value: id(1) },
    { family: 'membership', ref: { type: 'concern', id: id(4) }, relation: 'edgeIds', value: id(3) },
    { family: 'area', value: { id: id(7), label: 'Reports', state: 'pending', done: 0, total: 2, reason: null } },
    { family: 'range', scope: id(7), id: id(8), value: { start: 1 } },
    { family: 'range', scope: id(7), id: id(9), value: { start: 2 } },
    { family: 'fact', refs: [ref], value: { id: id(6), group: 'bypass', label: 'Skipped', reason: null, ruleId: null,
      fromId: id(1), toId: id(2), resolution: 'resolved', syntax: null, operation: null, ownerModuleId: null,
      actualTargetId: null, where: page(git) } },
    { family: 'citation', factId: id(6), value: git },
  ]);
}

function fixture(inMemory = false) {
  const dir = inMemory ? null : mkdtempSync(join(tmpdir(), 'audit-store-'));
  const conn = openProjectDatabase(dir ? join(dir, 'project.db') : ':memory:');
  onTestFinished(() => {
    conn.db.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  conn.transaction(() => conn.db.exec(systemAuditMigration));
  const store = new AuditStore(conn, 'project');
  stage(store, 'one');
  store.publish('one', 'digest', summary);
  return { conn, store, snapshot: store.head(1).snapshot };
}

test('same-tick edits fence delayed milestone deliveries and stale changes', () => {
  const { store } = fixture();
  const on = { op: 'configure', enabled: true, afterMilestone: true, expectedRev: 0 } as const;
  expect(store.configure(on, 10)).toBe(10);
  expect(store.configure({ ...on, afterMilestone: false, expectedRev: 10 }, 10)).toBe(11);
  expect(() => store.configure(on, 10)).toThrow('stale_config');
  store.configure({ ...on, expectedRev: 11 }, 10);
  expect(store.settings()).toEqual({ configRev: 12, enabled: true, afterMilestone: true, upgradeNotice: null });
});

test('published graph stays readable during staging and graph cursors survive issue changes only', () => {
  const { store, snapshot } = fixture();
  const map = { op: 'map', scopeId: null, focusId: null, snapshot, limit: 1 } as const;
  const first = store.read(map, 1);
  expect(first.nodes.map(m => m.id)).toEqual([id(1), id(2)]);
  expect(store.read({ op: 'links', ref, relation: 'paths', snapshot, cursor: first.nodes[0]!.paths.nextCursor! }, 1))
    .toEqual({ items: ['b'], total: 2, nextCursor: null });
  expect(first.ports[0]).toMatchObject({ direction: 'out', edgeCount: 1, drawnCount: 1, boundaryBreakCount: 1 });
  expect(store.read({ ...map, focusId: ref.id }, 1).edges[0]?.id).toBe(id(3));
  expect(store.read({ op: 'edges', snapshot, scopeId: null, projection: 'direct', direction: 'out',
    moduleId: ref.id, violation: 'bypass' }, 1).total).toBe(1);
  expect(store.read({ op: 'facts', snapshot, group: 'bypass', ref }, 1).total).toBe(1);
  expect(store.read({ op: 'concerns', snapshot }, 1).total).toBe(1);
  store.commitChunk(progress, [finding(10)], 1);
  expect(store.read({ ...map, cursor: first.nextCursor! }, 2).nextCursor).toBeNull();
  store.begin('abandoned', 'digest');
  store.stage('abandoned', [{ family: 'inventory', scope: 'root', id: 'a', value: { blob: commitSha } }]);
  expect(store.staged('abandoned', 'inventory', 'root').items[0]?.value).toEqual({ blob: commitSha });
  store.discard('abandoned');
  expect(store.prune('abandoned')).toBeGreaterThan(0);
  stage(store, 'two');
  expect(() => store.publish('two', 'wrong', summary)).toThrow('stale_run');
  expect(store.read(map, 2).nodes[0]?.overlay.issueCount).toBe(1);
  store.publish('two', 'digest', summary);
  expect(() => store.read(map, 2)).toThrow('stale_snapshot');
  expect(() => store.prune('one')).toThrow();
  stage(store, 'three');
  store.publish('three', 'digest', summary);
  expect(store.head(2)).toMatchObject({ issues: 1, needsRecheck: 1 });
  store.checkpoint({ ...progress, runId: 'three' }, null);
  expect(store.prune('one')).toBeGreaterThan(0);
  const detail = store.read({ op: 'detail', snapshot: store.head(2).snapshot, id: id(10) }, 2);
  expect(detail).toMatchObject({ needsRecheck: true, where: page(git), moduleIds: page(ref.id) });
});

test('a failed chunk keeps the spend fence and rolls back findings, links and progress', () => {
  const { store, conn, snapshot } = fixture();
  const marker = { runId: 'one', areaId: id(7), rangeId: id(8), sessionId: 'paid', deadline: 9, remaining: 1, attempt: 1, digest: id(1) };
  store.checkpoint(progress, marker);
  const restarted = new AuditStore(conn, 'project');
  expect(() => restarted.checkpoint(progress, marker)).toThrow('interrupted');
  const done = { ...progress, completedChunks: 1, remainingChunks: 0 };
  expect(() => restarted.commitChunk(done, [finding(1), finding(1)], 2, { marker, outcome: 'issue' })).toThrow('stale_issue');
  expect(restarted.head(2)).toMatchObject({ marker, progress });
  expect(restarted.read({ op: 'issues', ref, snapshot }, 2)).toEqual(page());
  restarted.commitChunk(done, [finding(1), finding(2)], 3, { marker, outcome: 'issue' });
  expect(restarted.head(3)).toMatchObject({ marker: null, progress: done });
  const badge = restarted.read({ op: 'entity', ref, snapshot }, 3).value.overlay;
  expect(badge.issueCount).toBe(2);
  expect(restarted.read({ op: 'issueIds', snapshot, ref, cursor: badge.issueIds.nextCursor! }, 3).items).toEqual([id(2)]);
});

test('expiry equality changes all populations and invalidates decisions and bound cursors', () => {
  const { store, snapshot, conn } = fixture();
  store.commitChunk(progress, [finding(1), finding(2), finding(3)], 1);
  const expected = { rev: 1, snapshot, status: 'open' as const };
  store.decide({ op: 'ignore', expected, id: id(1), reason: 'Later', expiresOn: '1970-01-02' }, 'owner', 10);
  const query = { op: 'issues', snapshot, ref, limit: 1 } as const;
  const first = store.read(query, 11);
  expect(first.total).toBe(2);
  const next = { ...query, cursor: first.nextCursor! };
  expect(store.read(next, 12).items[0]?.id).toBe(id(3));
  expect(() => store.read({ ...next, status: 'ignored' }, 12)).toThrow('stale_snapshot');
  expect(() => new AuditStore(conn, 'other').read(next, 12)).toThrow('stale_snapshot');
  const at = 86400000;
  expect(store.read({ ...query, status: 'ignored' }, at - 1).total).toBe(1);
  expect(() => store.read(next, at)).toThrow('stale_snapshot');
  expect(() => store.decide({ op: 'reopen', id: id(1), expected: { rev: 2, status: 'ignored', snapshot } }, 'owner', at)).toThrow();
  expect(store.read(query, at).total).toBe(3);
  expect(store.read({ op: 'issues', snapshot }, at).total).toBe(3);
  expect(store.read({ op: 'modules', snapshot, parentId: null }, at).items[0]?.overlay.issueCount).toBe(3);
  store.decide({ op: 'resolve', id: id(2), expected, reason: 'Fixed', fixRef: commitSha }, 'owner', at);
  expect(store.read({ ...query, status: 'resolved' }, at).items[0]?.id).toBe(id(2));
});

test('first and deep issue pages seek past 100,000 ignored links', { timeout: 30000 }, () => {
  const { store, snapshot, conn } = fixture(true);
  const target = 'module:' + ref.id;
  conn.transaction(() => {
    conn.db.exec(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<100020)
      INSERT INTO architecture_issues(id,kind,responsibility,anchor,rev,material_digest,first_seen,last_seen,last_verified_run,
        verified_sha,proof,decision,reason,expires_at)
      SELECT printf('%064x',n),'No owner','Reports',printf('%064x',n),1,printf('%064x',n),1,1,'one',printf('%040x',1),
        '{"title":"Reports"}',iif(n<=100000,'ignored','open'),iif(n<=100000,'Later',NULL),iif(n<=100000,100,NULL) FROM seq`);
    conn.prepare(`INSERT INTO architecture_run_records SELECT '@links','membership',?,id,available_at,?,'available',1,1,'{}'
      FROM architecture_issues`).run(target, target);
  });
  const base = { op: 'issues', ref, snapshot } as const;
  const first = store.read(base, 2);
  expect(first.total).toBe(20);
  measure(() => store.read(base, 2));
  expect(first.items[0]?.id).toBe(id(100001));
  expect(store.read({ ...base, cursor: first.nextCursor! }, 2).items.at(-1)?.id).toBe(id(100020));
  expect(store.head(2)).toMatchObject({ issues: 20, needsRecheck: 0 });
  expect(store.read(base, 100).total).toBe(100020);
  for (const [status, asOf, total, last] of [['ignored', 2, 100000, 99951], ['open', 100, 100020, 99931]] as const) {
    const input = { ...base, status };
    const cursor = lateCursor(c => store.read({ ...input, limit: 50, ...(c ? { cursor: c } : {}) }, asOf));
    const deep = { ...input, cursor };
    const rows = explainSeek(conn, s => s.read(deep, asOf), 'architecture_target_state');
    expect(rows.total).toBe(total);
    expect(rows.items.map(row => row.id)).toEqual(Array.from({ length: 10 }, (_, n) => id(last + n)));
    measure(() => store.read(input, asOf));
    measure(() => store.read(deep, asOf));
  }
  // Existing shared target has 100,020 links. Only the changed issue is staged.
  conn.db.exec(`INSERT INTO architecture_run_records SELECT '@links','membership','edge:'||id,printf('%064x',100001),
    0,'edge:'||id,'available',1,1,'{}' FROM architecture_issues LIMIT 100`);
  const command = { op: 'ignore', expected: { snapshot, status: 'open', rev: 1 }, id: id(100001),
    reason: 'Later', expiresOn: '1970-01-02' } as const;
  expect(store.prepareLinks('@links:change', command)).toBe(false);
  expect(store.prepareLinks('@links:change', command)).toBe(true);
  expect(conn.prepare(`SELECT count(*) AS n FROM architecture_run_records
    WHERE generation='@links:change' AND family='membership'`).get()?.n).toBe(101);
  store.decide(command, 'owner', 2, '@links:change');
  expect(store.read(base, 2).total).toBe(19);
});

function lateCursor(read: (cursor: string | undefined) => { nextCursor: string | null }) {
  let cursor: string | undefined;
  for (let i = 0; i < 1999; i++) {
    const next = read(cursor).nextCursor;
    if (!next) throw new Error('Missing continuation');
    cursor = next;
  }
  return cursor!;
}

function measure(read: () => unknown) {
  const start = performance.now();
  for (let i = 0; i < 50; i++) read();
  expect((performance.now() - start) / 50).toBeLessThan(1);
}

function explainSeek<T>(conn: ReturnType<typeof openProjectDatabase>, read: (store: AuditStore) => T, index: string) {
  const plans: string[] = [];
  const result = read(new AuditStore({
    db: conn.db, transaction: work => conn.transaction(work), changed: () => {},
    prepare: query => {
      if (/^SELECT (rank,id|0 AS rank,substr|rank,id,body)/.test(query))
        plans.push(...conn.prepare('EXPLAIN QUERY PLAN ' + query).all().map(row => String(row.detail)));
      return conn.prepare(query);
    },
  }, 'project'));
  expect(plans.join(' ')).toContain(index);
  expect(plans.join(' ')).not.toMatch(/SCAN|TEMP B-TREE/);
  return result;
}

test('first and late inverse pages seek within a 100,000-target issue', () => {
  const { store, snapshot, conn } = fixture(true);
  store.commitChunk(progress, [finding(1)], 1);
  conn.db.exec(`WITH RECURSIVE seq(n) AS (VALUES(2) UNION ALL SELECT n+1 FROM seq WHERE n<100000)
    INSERT INTO architecture_run_records SELECT '@links','membership','module:'||printf('%064x',n),printf('%064x',1),
      0,'module:'||printf('%064x',n),'available',1,1,'{}' FROM seq`);
  const input = { op: 'affected', snapshot, type: 'module', id: id(1) } as const;
  const cursor = lateCursor(c => store.read({ ...input, limit: 50, ...(c ? { cursor: c } : {}) }, 1));
  const deep = { ...input, cursor };
  const rows = explainSeek(conn, s => s.read(deep, 1), 'architecture_inverse');
  expect(rows.total).toBe(100000);
  expect(rows.items).toEqual(Array.from({ length: 10 }, (_, n) => id(99951 + n)));
  expect(store.read(input, 1).items[0]).toBe(id(1));
  measure(() => store.read(input, 1));
  measure(() => store.read(deep, 1));
});

test('large link sets publish only when complete and recheck the decision revision', () => {
  const { store, snapshot } = fixture();
  const issue = { ...finding(1), refs: [], citations: [], chunk: '@links:first', stagedTargetCount: 105, stagedCitationCount: 1 };
  const refs = Array.from({ length: 105 }, (_, index) => ({ ...ref, id: id(index + 1) }));
  expect(store.prepareLinks('@links:first', issue)).toBe(true);
  store.stageTargets('@links:first', issue, refs.slice(0, 80), 1);
  store.stageCitations('@links:first', issue, [git], 1);
  expect(store.read({ op: 'issues', ref, snapshot }, 1).total).toBe(0);
  expect(() => store.commitChunk(progress, [issue], 1)).toThrow('inventory_incomplete');
  store.stageTargets('@links:first', issue, refs.slice(80), 1);
  store.commitChunk(progress, [issue], 2);
  const inverse = { op: 'affected', snapshot, type: 'module', id: id(1), limit: 50 } as const;
  const first = store.read(inverse, 2);
  expect(first.total).toBe(105);
  expect(store.read({ ...inverse, cursor: first.nextCursor! }, 2).items[0]).toBe(id(51));
  const command = { op: 'ignore', expected: { snapshot, status: 'open', rev: 1 }, id: id(1),
    reason: 'Defer', expiresOn: '1970-01-02' } as const;
  fold(store);
  expect(store.prepareLinks('@links:second', command)).toBe(false);
  expect(() => store.decide(command, 'owner', 3, '@links:second')).toThrow('stale_issue');
  expect(store.prepareLinks('@links:second', command)).toBe(true);
  store.commitChunk(progress, [finding(2)], 3);
  store.decide(command, 'owner', 5, '@links:second');
  expect(store.read({ op: 'issues', snapshot, ref, status: 'ignored' }, 5).total).toBe(1);
  expect(store.read({ op: 'issues', snapshot, ref }, 5).total).toBe(1);
  expect(store.read({ op: 'entity', ref, snapshot }, 5).value.overlay.issueCount).toBe(1);
  fold(store);
  expect(store.read({ op: 'issues', snapshot, ref, status: 'ignored' }, 5).total).toBe(1);
  expect(store.read(inverse, 5).total).toBe(105);
  expect(store.prune('@links:first')).toBeGreaterThan(0);
});

function fold(store: AuditStore) {
  for (let i = 0; i < 100; i++) if (store.foldChunk()) return;
  throw new Error('Pending index work');
}

const attempt = (n: number) => ({
  runId: 'one', areaId: id(7), rangeId: id(n), sessionId: 'turn-' + n, digest: id(n), attempt: 1, deadline: 9, remaining: 1,
});

test('restart retains independent spend blocks, range outcomes and split children', () => {
  const { store, conn, snapshot } = fixture();
  const a = attempt(8);
  const b = attempt(9);
  store.checkpoint(progress, a);
  const recovered = new AuditStore(conn, 'project');
  recovered.interrupt(a);
  recovered.checkpoint(progress, b);
  for (const mismatch of [{ attempt: 2 }, { rangeId: a.rangeId }, { digest: a.digest }, { runId: 'two' }])
    expect(() => recovered.commitChunk(progress, [], 2, { marker: { ...b, ...mismatch }, outcome: 'clear' })).toThrow('stale_run');
  recovered.commitChunk(progress, [], 2, { marker: b, outcome: 'clear' },
    { id: id(7), label: 'Reports', state: 'running', done: 1, total: 2, reason: null });
  const restarted = new AuditStore(conn, 'project');
  const retry = { ...a, attempt: 2, sessionId: 'retry' };
  expect(restarted.blockedAttempt(a.digest)).toEqual(a);
  expect(restarted.blockedAttempt(b.digest)).toBeNull();
  expect(() => restarted.checkpoint(progress, retry)).toThrow('interrupted');
  expect(() => restarted.checkpoint(progress, retry, b)).toThrow('interrupted');
  expect(() => restarted.checkpoint(progress, { ...b, attempt: 2 })).toThrow('stale_run');
  restarted.checkpoint(progress, retry, a);
  const children = [10, 11].map(rank => ({ rank, id: id(rank), value: { start: rank } }));
  restarted.commitChunk(progress, [], 3, { marker: retry, outcome: 'split', children });
  const ledger = new AuditStore(conn, 'project').staged('one', 'range', id(7));
  expect(ledger.total).toBe(4);
  expect(ledger.items.find(r => r.id === a.rangeId)?.value).toMatchObject({ outcome: 'split', marker: retry });
  expect(ledger.items.find(r => r.id === b.rangeId)?.value).toMatchObject({ outcome: 'clear', marker: b });
  expect(ledger.items).toEqual(expect.arrayContaining(children));
  expect(restarted.read({ op: 'areas', runId: 'one', snapshot, state: 'pending' }, 3).total).toBe(0);
  expect(restarted.read({ op: 'areas', runId: 'one', snapshot, state: 'running' }, 3).total).toBe(1);
  const child = attempt(10);
  restarted.checkpoint(progress, child);
  restarted.commitChunk(progress, [], 4, { marker: child, outcome: 'uncertain' });
  expect(restarted.staged('one', 'range', id(7)).items.find(r => r.id === child.rangeId)?.value)
    .toMatchObject({ outcome: 'uncertain' });
});

test('failed companion write rolls back publication, progress and findings together', () => {
  const { store, conn, snapshot } = fixture();
  stage(store, 'two');
  expect(() => conn.transaction(() => {
    const tx = store.withinTransaction();
    tx.publish('two', 'digest', summary);
    tx.commitChunk({ ...progress, runId: 'two' }, [finding(1)], 2);
    conn.db.exec('INSERT INTO standing_consents(key) VALUES (NULL)');
  })).toThrow(/constraint/i);
  expect(store.head(2)).toMatchObject({ current: 'one', staging: 'two', issues: 0, progress: null, snapshot });
  expect(store.read({ op: 'issues', ref, snapshot }, 2)).toEqual(page());
});

test('missing relations and wrong endpoint types cannot replace the published map', () => {
  const { store, snapshot } = fixture();
  store.begin('bad', 'digest');
  store.stage('bad', [{ family: 'module', value: { ...node(1), paths: page('missing') } }]);
  expect(() => store.stage('bad', [{ family: 'membership', ref: { type: 'concern', id: ref.id },
    relation: 'moduleIds', value: id(1) }])).toThrow('inventory_incomplete');
  expect(() => store.publish('bad', 'digest', { ...summary, moduleCount: 1, edgeCount: 0, concernCount: 0,
    layers: layers.map(l => ({ ...l, moduleCount: Number(l.id === 'core') })) }))
    .toThrow('inventory_incomplete');
  const concern = store.read({ op: 'concerns', snapshot }, 1).items[0]!;
  for (const relation of ['moduleIds', 'edgeIds'] as const) {
    expect(store.read({ op: 'links', ref: { type: 'concern', id: concern.id }, relation, snapshot }, 1))
      .toEqual(concern[relation]);
  }
  expect(store.read({ op: 'map', snapshot, scopeId: null, focusId: null }, 1).nodes).toHaveLength(2);
});

test('a repeated target cannot stand in for a missing one', () => {
  const { store, snapshot } = fixture();
  const concern = store.read({ op: 'concerns', snapshot }, 1).items[0]!;
  store.begin('repeat', 'digest');
  store.stage('repeat', [{ family: 'module', value: node(1) }, { family: 'module', value: node(2) },
    { family: 'concern', value: { ...concern, moduleIds: page(id(1), id(2)), edgeIds: page<string>() } }]);
  const link = (value: string) => [{ family: 'membership', ref: { type: 'concern', id: concern.id },
    relation: 'moduleIds', value }] as const;
  store.stage('repeat', link(id(1)));
  expect(() => store.stage('repeat', link(id(1)), 1)).toThrow(/constraint/i);
  const next = { ...summary, edgeCount: 0 };
  expect(() => store.publish('repeat', 'digest', next)).toThrow('inventory_incomplete');
  expect(store.read({ op: 'map', snapshot, scopeId: null, focusId: null }, 1).nodes).toHaveLength(2);
  store.stage('repeat', link(id(2)), 1);
  store.publish('repeat', 'digest', next);
  expect(store.read({ op: 'links', ref: { type: 'concern', id: concern.id }, relation: 'moduleIds',
    snapshot: store.head(1).snapshot }, 1)).toEqual(page(id(1), id(2)));
});

test('36 staged findings publish together, survive a failed final write and read the same while folding', () => {
  const { store, conn, snapshot } = fixture();
  const day = 86400000;
  store.commitChunk(progress, [1, 2, 3, 40].map(finding), 1);
  const expected = { rev: 1, snapshot, status: 'open' as const };
  for (const n of [1, 2]) store.decide({ op: 'ignore', expected, id: id(n), reason: 'Later', expiresOn: '1970-01-02' }, 'owner', 2);
  store.decide({ op: 'resolve', expected, id: id(3), reason: 'Fixed', fixRef: commitSha }, 'owner', 2);
  const marker = attempt(8);
  store.checkpoint(progress, marker);
  const chunk = '@links:answer';
  // One returns after an ignore, one keeps its ignore and one keeps its fix. The rest are new.
  const findings = Array.from({ length: 36 }, (_, i) => ({ ...finding(i + 1), chunk, refs: [], citations: [],
    expectedRev: i < 3 ? 2 : 0, stagedTargetCount: 1, stagedCitationCount: 1,
    ...(i === 0 ? { recurrence: true, materialDigest: id(99) } : {}) }));
  for (const f of findings) {
    expect(store.prepareLinks(chunk, f)).toBe(true);
    store.stageTargets(chunk, f, [ref], 3);
    store.stageCitations(chunk, f, [git], 3);
  }
  const view = () => ({
    head: store.head(4),
    lists: (['open', 'ignored', 'resolved'] as const).flatMap(status => [undefined, ref].map(target =>
      store.read({ op: 'issues', snapshot, status, limit: 50, ...(target ? { ref: target } : {}) }, 4))),
    details: [1, 2, 3, 36, 40].map(n => {
      try { return store.read({ op: 'detail', snapshot, id: id(n) }, 4); } catch (error) { return String(error); }
    }),
  });
  const before = view();
  expect(before.head).toMatchObject({ issues: 1, marker, nextExpiry: day });
  const done = { ...progress, completedChunks: 1, remainingChunks: 0 };
  const commit = () => store.commitChunk(done, findings, 4, { marker, outcome: 'issue' });
  conn.db.exec(`CREATE TEMP TRIGGER fail BEFORE UPDATE ON architecture_run_records WHEN NEW.id='head'
    BEGIN SELECT RAISE(ABORT,'disk full'); END`);
  expect(commit).toThrow('disk full');
  conn.db.exec('DROP TRIGGER fail');
  expect(view()).toEqual(before);
  expect(store.blockedAttempt(marker.digest)).toEqual(marker);
  const changes = () => Number(conn.prepare('SELECT total_changes() AS n').get()!.n);
  const start = changes();
  commit();
  expect(changes() - start).toBeLessThan(12);
  const after = view();
  expect(after.head).toMatchObject({ issues: 35, needsRecheck: 0, marker: null, progress: done, nextExpiry: day });
  expect(after.lists.map(list => list.total)).toEqual([35, 35, 1, 1, 1, 1]);
  expect(after.lists[0]!.items.map(row => row.id)).toEqual([1, ...Array.from({ length: 33 }, (_, i) => i + 4), 40].map(id));
  expect(after.lists[0]!.items[0]).toMatchObject({ rev: 4, status: 'open' });
  expect(after.lists[0]).toEqual(after.lists[1]);
  expect(after.details[3]).toMatchObject({ title: 'Two rules', where: page(git), moduleIds: page(ref.id) });
  const first = store.read({ op: 'issues', snapshot }, 4);
  expect(() => store.decide({ op: 'ignore', expected, id: id(36), reason: 'Later', expiresOn: '1970-01-02' }, 'owner', 4))
    .toThrow('Finish indexing');
  const stable = ({ head, ...rest }: ReturnType<typeof view>) => ({ head: { ...head, overlay: null }, ...rest });
  for (let i = 0, folded = false; !folded; i++) {
    if (i > 20) throw new Error('Pending index work');
    const from = changes();
    folded = store.foldChunk();
    expect(changes() - from).toBeLessThanOrEqual(256);
    expect(stable(view())).toEqual(stable(after));
    expect(store.read({ op: 'issues', snapshot, cursor: first.nextCursor! }, 4).items).toHaveLength(10);
  }
  expect(conn.prepare('SELECT count(*) AS n FROM architecture_issues').get()?.n).toBe(37);
});

test('successive ranges union original witnesses and links across staging and history pruning', () => {
  const { store } = fixture();
  const first = finding(1);
  const extra = { ...git, id: id(50) };
  store.checkpoint(progress, attempt(8));
  const edge = { type: 'edge', id: id(3) } as const;
  store.commitChunk(progress, [{ ...first, refs: [ref, edge], citations: [git, extra] }], 1,
    { marker: attempt(8), outcome: 'issue' });
  store.checkpoint(progress, attempt(9));
  const chunk = '@links:refresh';
  const next = { ...first, expectedRev: 1, chunk, refs: [], citations: [], stagedTargetCount: 2, stagedCitationCount: 2 };
  store.prepareLinks(chunk, next);
  store.stageTargets(chunk, next, [ref, { ...ref, id: id(2) }], 2);
  store.stageCitations(chunk, next, [{ ...extra, snippet: 'different' }, { ...git, id: id(51) }], 2);
  store.commitChunk(progress, [next], 2, { marker: attempt(9), outcome: 'issue' });
  const check = () => {
    const snapshot = store.head(3).snapshot;
    const detail = store.read({ op: 'detail', snapshot, id: first.issue.id }, 3);
    expect(detail.moduleIds).toEqual(page(id(1), id(2)));
    expect(detail.edgeIds).toEqual(page(edge.id));
    expect(store.read({ op: 'issueIds', snapshot, ref: edge }, 3)).toEqual(page(first.issue.id));
    expect(detail.where.total).toBe(3);
    expect(detail.where.items).toContainEqual(extra);
    for (const key of detail.moduleIds.items)
      expect(store.read({ op: 'issueIds', snapshot, ref: { ...ref, id: key } }, 3)).toEqual(page(first.issue.id));
  };
  check();
  fold(store);
  store.prune(chunk);
  store.commitChunk(progress, [{ ...first, expectedRev: 2, refs: [ref] }], 3);
  check();
  for (const run of ['two', 'three']) {
    stage(store, run);
    store.publish(run, 'digest', summary);
  }
  store.checkpoint({ ...progress, runId: 'three' }, null);
  for (let i = 0; i < 10; i++) if (!store.prune('one')) break;
  expect(store.prune('one')).toBe(0);
  check();
});

test('two large proofs activate together and Git evidence leads a decodable, complete continuation', () => {
  const { store, snapshot, conn } = fixture();
  const chunk = '@links:proofs';
  const pinned = { ...git, id: id(999) };
  const findings = [1, 2].map(n => ({ ...finding(n), chunk, refs: [], citations: [], stagedTargetCount: 105,
    stagedCitationCount: 301 }));
  const docs = Array.from({ length: 300 }, (_, i) => ({ ...git, id: id(i + 100), source: 'livingDoc' as const,
    commitSha: null, blob: null, docHash: id(i) }));
  for (const f of findings) {
    store.prepareLinks(chunk, f);
    for (let i = 0; i < 300; i += 100) store.stageCitations(chunk, f, docs.slice(i, i + 100), 1);
    for (let i = 0; i < 105; i += 35)
      store.stageTargets(chunk, f, Array.from({ length: 35 }, (_, j) => ({ ...ref, id: id(i + j + 1) })), 1);
  }
  store.stageCitations(chunk, findings[0]!, [pinned], 1);
  store.stageCitations(chunk, findings[1]!, [docs[0]!], 1);
  expect(() => store.commitChunk(progress, findings, 2)).toThrow('inventory_incomplete');
  expect(store.head(2).issues).toBe(0);
  expect(store.read({ op: 'issues', snapshot, ref }, 2)).toEqual(page());
  store.stageCitations(chunk, findings[1]!, [pinned], 1);
  store.commitChunk(progress, findings, 2);
  expect(store.read({ op: 'entity', snapshot, ref }, 2).value.overlay.issueCount).toBe(2);
  const coverage = { state: 'complete', checked: 1, total: 1, unresolved: 0, excluded: 0 };
  const head = { snapshot, rev: 2, asOf: 2, nextExpiry: null, ...store.settings(),
    budget: { seconds: 300, inputBytes: 10, outputBytes: 10 }, branch: 'main', mapRunId: 'one', commitSha,
    scannedAt: 1, lastCompleteRunId: null, ownersConfigured: true, ownersRev: 1, ownerBase: commitSha,
    currentTarget: null, stale: null, counts: { issues: 2, boundaryBreaks: null, uncoveredFolders: null },
    needsRecheck: 0, progress,
    coverage: { inventory: coverage, references: coverage, rules: coverage, folders: coverage, docs: coverage, history: coverage } };
  for (const f of findings) {
    const data = store.read({ op: 'detail', snapshot, id: f.issue.id }, 2);
    expect(data.moduleIds.total).toBe(105);
    architectureAuditReadOutput.parse({ head, op: 'detail', data });
    const all = [...data.where.items];
    let cursor = data.where.nextCursor;
    for (let i = 0; cursor && i < 31; i++) {
      const result = store.read({ op: 'evidence', subject: 'issue', snapshot, id: f.issue.id, cursor }, 2);
      all.push(...result.items);
      cursor = result.nextCursor;
    }
    expect(cursor).toBeNull();
    expect(all).toEqual([pinned, ...docs]);
    fold(new AuditStore(conn, 'project'));
  }
});

test('high fan-out graph relations use exact staged totals on first and late pages', () => {
  const { store, conn } = fixture();
  store.begin('many', 'digest');
  store.stage('many', [{ family: 'module', value: { ...node(1), paths: { ...page('obsolete'), total: 10000 } } }]);
  for (let start = 0; start < 10000; start += 100) {
    store.stage('many', Array.from({ length: 100 }, (_, i) => ({
      family: 'membership' as const, ref, relation: 'paths' as const, value: 'src/' + (start + i),
    })), start);
  }
  store.publish('many', 'digest', { ...summary, moduleCount: 1, edgeCount: 0, concernCount: 0,
    layers: layers.map(l => ({ ...l, moduleCount: Number(l.id === 'core') })) });
  const snapshot = store.head(1).snapshot;
  const input = { op: 'links', ref, relation: 'paths', snapshot } as const;
  const preview = store.read({ op: 'modules', snapshot }, 1).items[0]!.paths;
  expect(preview.items).toEqual(['src/0']);
  expect(preview.total).toBe(10000);
  const first = store.read(input, 1);
  expect(first.total).toBe(10000);
  let cursor = first.nextCursor!;
  for (let i = 0; i < 199; i++) cursor = store.read({ ...input, cursor, limit: 50 }, 1).nextCursor!;
  const deep = { ...input, cursor };
  const last = explainSeek(conn, s => s.read(deep, 1), 'architecture_target');
  expect(last.total).toBe(10000);
  expect(last.items[0]).toBe('src/9960');
  measure(() => store.read(input, 1));
  measure(() => store.read(deep, 1));
});

test('a partially reclaimed chunk cannot publish missing postings', () => {
  const { store } = fixture();
  const chunk = '@links:abandoned';
  const issue = { ...finding(1), refs: [], citations: [], chunk, stagedTargetCount: 40, stagedCitationCount: 1 };
  store.prepareLinks(chunk, issue);
  const refs = Array.from({ length: 40 }, (_, i) => ({ ...ref, id: id(i + 1) }));
  store.stageTargets(chunk, issue, refs, 1);
  store.stageCitations(chunk, issue, [git], 1);
  store.prune(chunk);
  expect(() => store.commitChunk(progress, [issue], 1)).toThrow('stale_issue');
  expect(store.head(1).issues).toBe(0);
});
