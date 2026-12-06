import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { openProjectDatabase, RoadmapExporter, RoadmapStore } from '../index';
import { seedRoadmap } from './fixture';

let dir = '';
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Every file under `records`, relative to it, sorted; then the folder is emptied so the next edit's writes stand alone. */
function writtenSince(records: string): string[] {
  const files = readdirSync(records, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(records.length + 1))
    .sort();
  rmSync(records, { recursive: true, force: true });
  return files;
}

test('editing one slice exports only its file, and its milestone index only when the index changes', async () => {
  dir = mkdtempSync(join(tmpdir(), 'relay-records-'));
  const records = join(dir, 'records');
  // The 300-slice roadmap on a real connection, whose change bus drives the exporter.
  const conn = openProjectDatabase(':memory:');
  seedRoadmap(conn.db);
  const store = new RoadmapStore(conn);
  const errors: unknown[] = [];
  const exporter = new RoadmapExporter(conn, records, (error) => errors.push(error));
  conn.onChange(exporter.noteChange);

  // A plan edit rewrites the slice's file alone.
  let revision = store.updateSlice('s001', 1, { specMarkdown: '## Outcome\n\nOne file.' });
  await exporter.flush();
  expect(writtenSince(records)).toEqual(['slices/s001.md']);

  // A task ticked: still only the slice's file.
  revision = store.updateChecklistItem('s001', revision, 1, { done: true });
  await exporter.flush();
  expect(writtenSince(records)).toEqual(['slices/s001.md']);

  // A rename changes what the index shows, so the index is written beside the slice.
  revision = store.updateSlice('s001', revision, { title: 'Renamed' });
  await exporter.flush();
  expect(readFileSync(join(records, 'slices/s001.md'), 'utf8')).toContain('# Renamed\n\nKind: feature · State: planned\n\n## Outcome\n\nOne file.');
  expect(readFileSync(join(records, 'slices/s001.md'), 'utf8')).toContain('## Tasks\n\n- [x] Build Slice 1');
  const index = readFileSync(join(records, 'milestones/m01.md'), 'utf8').split('\n');
  expect(index.filter((line) => line.startsWith('- '))).toHaveLength(30);
  expect(index).toContain('- [ ] [Renamed](../slices/s001.md) · planned');
  expect(writtenSince(records)).toEqual(['milestones/m01.md', 'slices/s001.md']);

  // Many edits before a flush are written once each.
  store.updateSlice('s002', 1, { specMarkdown: 'a' });
  const dependent = store.updateSlice('s002', 2, { specMarkdown: 'b' });
  await exporter.flush();
  expect(writtenSince(records)).toEqual(['slices/s002.md']);

  // A removed slice's file goes, and a slice that depended on it is rewritten without the dependency.
  store.addDependency('s002', dependent, 's001');
  revision = store.updateSlice('s001', revision, { specMarkdown: 'Doomed' });
  await exporter.flush();
  expect(existsSync(join(records, 'slices/s001.md'))).toBe(true);
  expect(readFileSync(join(records, 'slices/s002.md'), 'utf8')).toContain('Depends on: s001');
  store.removeSlice('s001', revision);
  await exporter.flush();
  expect(existsSync(join(records, 'slices/s001.md'))).toBe(false);
  expect(readFileSync(join(records, 'slices/s002.md'), 'utf8')).not.toContain('Depends on');
  expect(writtenSince(records)).toEqual(['milestones/m01.md', 'slices/s002.md']);

  // A change nobody flushed is not written on the write path, but by the export it schedules: by the next turn of
  // the event loop that export has read everything it needs, so the database can close before its files land.
  store.updateSlice('s003', 1, { specMarkdown: 'later' });
  expect(existsSync(join(records, 'slices/s003.md'))).toBe(false);
  await new Promise<void>((resolve) => setImmediate(resolve));
  conn.db.close();
  await exporter.flush();
  expect(writtenSince(records)).toEqual(['slices/s003.md']);
  expect(errors).toEqual([]);
});
