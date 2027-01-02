import { ExternalLinksStore, openProjectDatabase, RoadmapStore } from '@relay-v3/storage';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { previewCleanup, runCleanup } from './cleanup';
import { saveExternalSnapshot } from './external-record';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const MILESTONE = '00000000-0000-4000-8000-0000000000a1';
const link = { provider: 'github', scopeId: 'o/r', kind: 'issue', remoteId: '7', externalKey: 'o/r#7', url: 'https://github.com/o/r/issues/7', titleCache: 'Bug', milestoneId: MILESTONE } as const;

function project() {
  const dir = mkdtempSync(join(tmpdir(), 'relay-external-'));
  dirs.push(dir);
  const conn = openProjectDatabase(join(dir, 'project.db'), () => 1);
  new RoadmapStore(conn, () => 1).addMilestone({ id: MILESTONE, code: 'M1', title: 'Live', position: 1 });
  return { conn, recordsDir: join(dir, 'records'), links: new ExternalLinksStore(conn, () => 1) };
}

test('a snapshot is written sanitized under a collision-proof name, linked, and survives bulk clean-up', async () => {
  const p = project();
  const path = await saveExternalSnapshot(p.conn, p.recordsDir, p.links, link, '# Bug\r\nbody\u0000\u001b[31m red');
  expect(path).toMatch(/^reports\/external_[0-9a-f-]{36}\.md$/);
  expect(readFileSync(join(p.recordsDir, path), 'utf8')).toBe('# Bug\nbody[31m red');
  expect(p.links.byRecordPath(path)).toMatchObject({ remoteId: '7', milestoneId: MILESTONE });
  const second = await saveExternalSnapshot(p.conn, p.recordsDir, p.links, link, 'again');
  const long = await saveExternalSnapshot(p.conn, p.recordsDir, p.links, link, 'x'.repeat(250_000));
  expect(readFileSync(join(p.recordsDir, long), 'utf8')).toHaveLength(250_000);
  expect(second).not.toBe(path);

  // an unlinked report beside them is cleaned; the linked snapshots are neither counted nor deleted
  const { writeFileSync } = await import('node:fs');
  writeFileSync(join(p.recordsDir, 'reports', 'loose.md'), 'x');
  expect((await previewCleanup(p.conn, p.recordsDir, () => 1)).buckets.unlinkedReportsDesigns.count).toBe(1);
  await runCleanup(p.conn, p.recordsDir, ['unlinkedReportsDesigns'], () => 1);
  expect(readdirSync(join(p.recordsDir, 'reports')).sort()).toEqual([path, second, long].map((each) => each.slice('reports/'.length)).sort());
  p.links.remove(p.links.byRecordPath(path)!.id);
  await runCleanup(p.conn, p.recordsDir, ['unlinkedReportsDesigns'], () => 1);
  expect(existsSync(join(p.recordsDir, path))).toBe(false);
});

test('a link that cannot be stored leaves no snapshot file behind', async () => {
  const p = project();
  await expect(saveExternalSnapshot(p.conn, p.recordsDir, p.links, { ...link, milestoneId: 'missing' }, 'text')).rejects.toThrow();
  expect(readdirSync(join(p.recordsDir, 'reports'))).toEqual([]);
});
