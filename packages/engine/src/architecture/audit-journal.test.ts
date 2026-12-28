import { BlobStore, openProjectDatabase } from '@relay-v3/storage';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { AuditHeader, ClaimsReply, SlotAnswer } from './audit-checkpoint';
import { AuditJournal } from './audit-journal';

const architect = { runner: 'work', model: 'opus' } as const;
const reader = { runner: 'work', model: 'sonnet' } as const;
const file = (path: string) => ({ path, digest: `digest of ${path}` });

const header: AuditHeader = {
  commitSha: 'a'.repeat(40), windowDays: 30, versions: { scanner: 1, blueprint: 1, planner: 1, prompt: 1, verifier: 1 },
  routes: { architect, reader }, profile: { sourceBytes: 100, promptBytes: 200 },
  passes: [
    { kind: 'map' },
    { kind: 'reader', partId: 'p', files: [file('a.ts')] }, { kind: 'reader', partId: 'p', files: [file('b.ts')] },
    { kind: 'structure' }, { kind: 'synthesis' },
  ],
  baseline: { findings: [], patterns: [] }, priorIds: [], changedPaths: [], candidates: [],
};

const claim = (path: string, why = 'Twice.') => ({
  kind: 'built_twice' as const, severity: 'watch' as const, path, symbol: '', quote: 'const a = 1;', quoteLine: 1,
  why, costToOwner: 'Bugs.', simplerAlternative: 'Once.', linkedFiles: [], content: ['SOURCE'],
});
const claims = (path?: string, why?: string): ClaimsReply => ({ findings: path ? [claim(path, why)] : [], approaches: [] });
const answers: readonly SlotAnswer[] = [
  { route: architect, reply: { systemSummary: 'S', parts: {}, findings: {}, tiers: [], roles: [], flows: [] } },
  { route: reader, reply: claims('a.ts') }, { route: reader, reply: claims('b.ts') },
  { route: architect, reply: claims() },
  { route: architect, reply: { keepFindings: [], keepApproaches: [], duplicates: [], reject: [] } },
];
const live = new AbortController().signal;

let root: string;
let conn: ReturnType<typeof openProjectDatabase>;
let blobs: BlobStore;
/** As a restarted engine finds things: nothing held in memory. */
const reopen = () => {
  conn?.db.close();
  conn = openProjectDatabase(join(root, 'project.db'));
  blobs = new BlobStore(join(root, 'blobs'));
  return { conn, blobs };
};
const rows = () => conn.db.prepare('SELECT blob_hash AS hash FROM architecture_audit_slots').all() as { hash: string }[];
const fill = (journal: AuditJournal) => answers.forEach((answer, index) => journal.save(index, answer, live));
const answered = (journal: AuditJournal | null) => header.passes.map((_, index) => journal?.answer(index) !== undefined);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'relay-journal-'));
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  conn.db.close();
  conn = undefined!;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

test('restores every saved answer after a restart, and asks again only for a damaged one and what builds on it', () => {
  fill(AuditJournal.start(reopen(), header));
  // A rescan that no longer finds the map due, with different rolling history, resumes the frozen plan.
  const rescanned = { ...header, passes: header.passes.slice(1), changedPaths: ['a.ts'] };
  const restored = AuditJournal.restore(reopen(), rescanned)!;
  expect(answered(restored)).toEqual([true, true, true, true, true]);
  expect(restored.header).toEqual(header);
  expect(rows().map((row) => blobs.read(row.hash)).join()).not.toContain('SOURCE');

  const hash = rows().map((row) => row.hash).find((candidate) => blobs.read(candidate).includes('"coveredPaths":["b.ts"]'))!;
  writeFileSync(join(root, 'blobs', hash.slice(0, 2), hash), 'torn');
  const damaged = AuditJournal.restore(reopen(), header)!;
  expect(answered(damaged)).toEqual([true, true, false, false, false]);
  expect(rows()).toHaveLength(3);
  expect(blobs.list()).toHaveLength(3);

  damaged.save(2, answers[2]!, live);
  const resumed = AuditJournal.restore(reopen(), header)!;
  expect(answered(resumed)).toEqual([true, true, true, false, false]);

  // Each answered prompt of a staged synthesis is kept by its exact text, so a restarted engine asks only the rest.
  resumed.save(3, answers[3]!, live);
  const batch = { keepFindings: ['F1'], keepApproaches: [], duplicates: [{ id: 'F2', into: 'F1' }], reject: [] };
  resumed.saveBatch(4, 'first prompt', { route: architect, reply: batch }, live);
  expect(() => resumed.saveBatch(4, 'other', { route: reader, reply: batch }, live)).toThrow('another model');
  const staged = AuditJournal.restore(reopen(), header)!;
  expect([staged.batchAnswer(4, 'first prompt'), staged.batchAnswer(4, 'second prompt')]).toEqual([batch, undefined]);
  staged.save(4, answers[4]!, live);
  const finished = AuditJournal.restore(reopen(), header)!;
  expect(finished.batchAnswer(4, 'first prompt')).toBeUndefined();
  expect(rows()).toHaveLength(6);
});

test('a plan of 20,000 files is frozen and restored whole', () => {
  const files = Array.from({ length: 20_000 }, (_, i) => ({ path: `src/features/area-${i % 50}/module-${String(i).padStart(5, '0')}.ts`, digest: 'f'.repeat(64) }));
  const large: AuditHeader = { ...header, passes: [{ kind: 'reader', partId: 'p', files }, { kind: 'synthesis' }], changedPaths: files.map(({ path }) => path) };
  AuditJournal.start(reopen(), large);
  expect(AuditJournal.restore(reopen(), large)?.header).toEqual(large);
});

test('a changed commit, window, route or group clears the stale plan and its blobs', () => {
  const [map, first, , ...rest] = header.passes;
  const changes: Partial<AuditHeader>[] = [
    { commitSha: 'b'.repeat(40) },
    { routes: { architect, reader: { ...reader, effort: 'high' } } },
    { passes: [map!, first!, { kind: 'reader', partId: 'p', files: [file('c.ts')] }, ...rest] },
  ];
  reopen();
  for (const change of changes) {
    fill(AuditJournal.start({ conn, blobs }, header));
    expect(AuditJournal.restore({ conn, blobs }, { ...header, ...change })).toBeNull();
    expect([rows(), blobs.list()]).toEqual([[], []]);
  }
  // Each window has its own plan.
  fill(AuditJournal.start({ conn, blobs }, header));
  expect(AuditJournal.restore({ conn, blobs }, { ...header, windowDays: 7 })).toBeNull();
  expect(rows()).toHaveLength(6);
});

test('refuses a late, cancelled or unrestorable answer, and publishes and clears in one step', () => {
  const store = reopen();
  const stale = AuditJournal.start(store, header);
  const journal = AuditJournal.start(store, { ...header, commitSha: 'b'.repeat(40) });
  expect(() => stale.save(1, answers[1]!, live)).toThrow('no longer the pending one');
  expect(() => journal.save(1, answers[1]!, AbortSignal.abort())).toThrow();
  expect(() => journal.save(1, { route: reader, reply: claims('b.ts') }, live)).toThrow('outside its files');
  expect(() => journal.save(1, { route: architect, reply: claims('a.ts') }, live)).toThrow('another model');
  expect(() => journal.save(1, { route: reader, reply: claims('a.ts', 'x'.repeat(130 * 1024)) }, live)).toThrow('larger than');
  expect(() => journal.save(3, answers[3]!, live)).toThrow('builds on');
  expect([rows().length, blobs.list().length]).toEqual([1, 1]);

  fill(journal);
  expect(() => journal.publish(() => { throw new Error('disk full'); })).toThrow('disk full');
  expect(rows()).toHaveLength(6);
  journal.publish(() => undefined);
  expect([rows(), blobs.list()]).toEqual([[], []]);
});
