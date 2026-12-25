import { BlobStore } from '@relay-v3/storage';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import {
  planIdOf, readCheckpoint, serializeCheckpoint, slotKey, type AuditCheckpoint, type AuditHeader,
} from './audit-checkpoint';

const root = mkdtempSync(join(tmpdir(), 'relay-checkpoint-'));
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

const identity = { commitSha: 'a'.repeat(40), windowDays: 30, scannerVersion: 3, blueprintVersion: 4 };

test('a saved answer keeps only what was claimed, and is refused once anything it depends on has changed', () => {
  const verified = {
    kind: 'built_twice' as const, severity: 'watch' as const, path: 'a.ts', symbol: '', quote: 'const a = 1;', quoteLine: 1,
    why: 'Twice.', costToOwner: 'Bugs.', simplerAlternative: 'Once.', linkedFiles: [],
    support: [{ path: 'b.ts', quote: 'const b = 1;', quoteLine: 2, content: ['SOURCE'] }],
    content: ['SOURCE'], endLine: 1, occurrence: 1,
  };
  const checkpoint: AuditCheckpoint = {
    ...identity, plan: ['one', 'two'], baseline: { findings: [], patterns: [] },
    slots: [{ index: 1, model: 'claude/opus', reply: { findings: [verified], approaches: [] } }],
  };
  const blobs = new BlobStore(root);
  const { hash } = blobs.put(serializeCheckpoint(checkpoint));
  expect(blobs.read(hash)).not.toContain('SOURCE');
  expect(readCheckpoint(blobs, hash, identity)?.slots[0]).toMatchObject({ index: 1, reply: { findings: [{ quote: 'const a = 1;' }] } });

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  for (const changed of [{ commitSha: 'b'.repeat(40) }, { windowDays: 7 }, { scannerVersion: 9 }, { blueprintVersion: 9 }]) {
    expect(readCheckpoint(blobs, hash, { ...identity, ...changed })).toBeNull();
  }
  expect(readCheckpoint(blobs, blobs.put('not json').hash, identity)).toBeNull();
  expect(readCheckpoint(blobs, 'f'.repeat(64), identity)).toBeNull();
  expect(warn).toHaveBeenCalledTimes(6);
});

test('names a plan and its slots by what they are given, never by place or the order objects were built in', () => {
  const route = { runner: 'work', model: 'opus' } as const;
  const own = (path: string, digest = 'd') => ({ kind: 'reader' as const, partId: null, files: [{ path, digest }] });
  const header: AuditHeader = {
    commitSha: identity.commitSha, windowDays: 30, versions: { scanner: 1, blueprint: 1, planner: 1, prompt: 1, verifier: 1 },
    routes: { architect: route, reader: route }, profile: { sourceBytes: 1, promptBytes: 2 },
    passes: [own('a.ts'), own('b.ts'), { kind: 'structure' }], baseline: { findings: [], patterns: [] },
    priorIds: [], changedPaths: [], candidates: [],
  };
  expect(planIdOf({ ...header, routes: { reader: { model: 'opus', runner: 'work' }, architect: route } })).toBe(planIdOf(header));
  expect(planIdOf({ ...header, priorIds: ['k'] })).not.toBe(planIdOf(header));
  const key = slotKey(header, 0, []);
  expect(slotKey({ ...header, passes: [own('b.ts'), own('a.ts')] }, 1, [])).toBe(key);
  expect(slotKey({ ...header, passes: [own('a.ts', 'changed')] }, 0, [])).not.toBe(key);
  expect(slotKey({ ...header, versions: { ...header.versions, prompt: 2 } }, 0, [])).not.toBe(key);
  const reply = (why: string) => ({ route, reply: { findings: [], approaches: [], receipts: [why] } });
  expect(slotKey(header, 2, [reply('a')])).toBeNull();
  expect(slotKey(header, 2, [reply('a'), reply('b')])).not.toBe(slotKey(header, 2, [reply('a'), reply('c')]));
});
