import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { addSlice, testProject } from './fixture';
import { attachmentsSection, buildSliceTask } from './slice-prompt';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const slice = { id: 's1', title: 'Slice s1', plan: '  Build the thing.\n' };

function project() {
  const conn = testProject();
  addSlice(conn, 's1');
  const dataDir = mkdtempSync(join(tmpdir(), 'relay-slice-prompt-'));
  dirs.push(dataDir);
  const recordsDir = join(dataDir, 'records'); // `uploads/` is its sibling in the project's data folder
  mkdirSync(join(recordsDir, 'designs'), { recursive: true });
  writeFileSync(join(recordsDir, 'designs', 'home.html'), '<p>home</p>');
  const attach = (owner: 'slice_id' | 'milestone_id', id: string, path: string, note = ''): void => {
    conn.prepare(`INSERT INTO record_attachments (${owner}, path, note, created_at) VALUES (?, ?, ?, 1)`).run(id, path, note);
  };
  return { conn, recordsDir, attach };
}

test('with nothing attached, or no records folder, the prompt is the plain slice-and-step text', async () => {
  const { conn, recordsDir, attach } = project();
  const plain = '# Slice: Slice s1\n\nBuild the thing.\n\n# Step\n\nDo it.';
  expect(await buildSliceTask(conn, recordsDir, slice, 'build', 'Do it.')).toBe(plain);
  expect(await attachmentsSection(conn, recordsDir, 's1', 'build')).toBe('');
  attach('slice_id', 's1', 'designs/home.html');
  expect(await buildSliceTask(conn, undefined, slice, 'build', 'Do it.')).toBe(plain);
});

test('attached records are named by absolute path, kind, source and note, a missing file marked and never failing, and left out for a conflict resolution', async () => {
  const { conn, recordsDir, attach } = project();
  attach('slice_id', 's1', 'designs/home.html', 'Match the header');
  attach('slice_id', 's1', 'qa/gone.png');
  attach('milestone_id', 'm1', 'reports/spec.md', 'Rules');
  attach('milestone_id', 'm1', 'docs/rules.md');
  attach('milestone_id', 'm1', 'uploads/brief.pdf', 'Client brief');
  mkdirSync(join(recordsDir, 'reports'));
  mkdirSync(join(recordsDir, '..', 'uploads'));
  writeFileSync(join(recordsDir, '..', 'uploads', 'brief.pdf'), 'pdf');
  writeFileSync(join(recordsDir, 'reports', 'spec.md'), '# Spec');

  const task = await buildSliceTask(conn, recordsDir, slice, 'build', 'Do it.');
  expect(task).toBe([
    '# Slice: Slice s1', '', 'Build the thing.', '',
    '# Attached records', '',
    'Work from these saved records (open them from disk; an HTML design is a mock-up to match):',
    `- Design: ${join(recordsDir, 'designs/home.html')} (from slice) — Match the header`,
    `- Screenshot: ${join(recordsDir, 'qa/gone.png')} (from slice) (missing on disk)`,
    `- Doc: ${join(recordsDir, 'docs/rules.md')} (from milestone) (missing on disk)`,
    `- Spec: ${join(recordsDir, 'reports/spec.md')} (from milestone) — Rules`,
    `- Upload: ${join(recordsDir, '..', 'uploads', 'brief.pdf')} (from milestone) — Client brief`,
    '', '# Step', '', 'Do it.',
  ].join('\n'));
  expect(await buildSliceTask(conn, recordsDir, slice, 'review', 'Review.')).toContain('check it against them');
  expect(await buildSliceTask(conn, recordsDir, slice, 'none', 'Resolve.')).toBe('# Slice: Slice s1\n\nBuild the thing.\n\n# Step\n\nResolve.');
});

test('a boxed step is told, in one line, that stash and extra branches are unavailable; an unboxed one is not', async () => {
  const { conn, recordsDir } = project();
  const boxed = await buildSliceTask(conn, recordsDir, slice, 'build', 'Do it.', undefined, true);
  expect(boxed).toMatch(/safety box.*git stash.*branches/);
  expect(boxed.endsWith('# Step\n\n' + boxed.split('# Step\n\n')[1])).toBe(true);
  expect(await buildSliceTask(conn, recordsDir, slice, 'build', 'Do it.')).not.toContain('safety box');
});
