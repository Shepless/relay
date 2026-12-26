import type { RunId, TriggerId } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { filterProjectFiles, formatBytes, groupFilesByType, groupFilesByWork, kindCounts, listRecent, type ProjectFile } from './files-grouping';

type Attachment = ProjectFile['attachments'][number];

const uuid = (n: number) => `${n}1111111-2222-4333-8444-555555555555`;
const trigger = (n: number) => uuid(n) as TriggerId;
const run = (n: number) => uuid(n) as RunId;

const attach = (milestoneId: string, position: number, over: Partial<Attachment> = {}): Attachment => ({
  target: 'milestone', id: milestoneId, code: `M${position}`, title: `Milestone ${position}`, milestoneId, milestoneCode: `M${position}`, milestoneTitle: `Milestone ${position}`,
  milestoneStatus: 'active', milestoneArchived: false, milestonePosition: position, note: '', ...over,
});
const file = (path: string, over: Partial<ProjectFile> = {}): ProjectFile => {
  const name = path.slice(path.indexOf('/') + 1);
  const kind = ({ docs: 'doc', reports: 'report', designs: 'design', qa: 'screenshot', uploads: 'upload' } as const)[path.slice(0, path.indexOf('/')) as 'docs'];
  return { path, kind, name, title: name, summary: null, alwaysInclude: false, bytes: 100, mtimeMs: 1000, attachments: [], origin: null, ...over };
};
const paths = (groups: readonly { readonly files: readonly { readonly file: ProjectFile }[] }[]) => groups.map((group) => group.files.map(({ file: each }) => each.path));

test('Work: docs, then active milestones newest first, trigger output, archived (collapsed), then unlinked; empty groups are left out', () => {
  const files = [
    file('docs/b.md'), file('docs/a.md'),
    file('reports/old-m.md', { attachments: [attach('m1', 1)], mtimeMs: 5 }),
    file('reports/new-m.md', { attachments: [attach('m2', 2)], mtimeMs: 6 }),
    file('reports/smoke.md', { origin: { kind: 'trigger', triggerId: trigger(1), triggerName: 'Smoke', schedule: 'daily', runId: run(1) }, mtimeMs: 7 }),
    file('reports/play.md', { origin: { kind: 'playbook', runId: run(2), workflowTitle: 'Audit' }, mtimeMs: 8 }),
    file('designs/old.html', { attachments: [attach('m0', 0, { milestoneArchived: true, milestoneStatus: 'shipped' })] }),
    file('qa/shot.png', { origin: { kind: 'visual_qa' }, mtimeMs: 9 }),
    file('uploads/x.txt', { mtimeMs: 10 }),
  ];
  const groups = groupFilesByWork(files);
  expect(groups.map((group) => [group.source, group.title, group.collapsed])).toEqual([
    ['docs', 'Living Docs', false],
    ['milestone', 'M2 · Milestone 2', false],
    ['milestone', 'M1 · Milestone 1', false],
    ['origin', 'Audit', false], // the newest file's group first
    ['origin', 'Smoke', false],
    ['archived', 'M0 · Milestone 0', true],
    ['unlinked', 'Unlinked / Scratch', false],
  ]);
  expect(paths(groups)).toEqual([['docs/a.md', 'docs/b.md'], ['reports/new-m.md'], ['reports/old-m.md'], ['reports/play.md'], ['reports/smoke.md'], ['designs/old.html'], ['uploads/x.txt', 'qa/shot.png']]);
  expect(groups[1]?.milestone).toEqual({ id: 'm2', status: 'active' });
  expect(groups.at(-1)?.page).toBe(10);
  expect(groupFilesByWork([])).toEqual([]);
});

test('Work: a file on several active milestones sits once under the newest, with the others counted; archived ones never count', () => {
  const many = file('reports/spec.md', { attachments: [attach('m1', 1), attach('m3', 3), attach('m3', 3, { target: 'slice', id: 's1' }), attach('m2', 2), attach('m0', 0, { milestoneArchived: true })] });
  const groups = groupFilesByWork([many]);
  expect(groups.map((group) => group.key)).toEqual(['milestone:m3']);
  expect(groups[0]?.files).toEqual([{ file: many, extra: 2 }]);
  // attached to archived milestones alone, a file sits under the newest of those
  const archived = file('reports/gone.md', { attachments: [attach('a1', 1, { milestoneArchived: true }), attach('a2', 2, { milestoneArchived: true })] });
  expect(groupFilesByWork([archived]).map((group) => [group.key, group.files[0]?.extra])).toEqual([['archived:a2', 1]]);
});

test('Work: standalone quick tasks\' files sit under Quick tasks, unless an active milestone holds them too', () => {
  const quick = attach('none', 0, { target: 'slice', id: 'q', code: null, title: 'Fix it', milestoneId: null, milestoneCode: null, milestoneTitle: null, milestoneStatus: null, milestonePosition: null });
  const groups = groupFilesByWork([
    file('uploads/only.txt', { attachments: [quick] }),
    file('uploads/old-too.txt', { attachments: [attach('m0', 0, { milestoneArchived: true }), quick], mtimeMs: 2000 }),
    file('uploads/both.txt', { attachments: [attach('m1', 1), quick] }),
  ]);
  expect(groups.map((group) => group.title)).toEqual(['M1 · Milestone 1', 'Quick tasks']);
  expect(paths(groups)).toEqual([['uploads/both.txt'], ['uploads/old-too.txt', 'uploads/only.txt']]);
});

test('Type groups in a fixed order and Recent is flat, newest first', () => {
  const files = [file('uploads/u.txt', { mtimeMs: 1 }), file('reports/r2.md', { mtimeMs: 4 }), file('docs/d.md', { mtimeMs: 2 }), file('reports/r1.md', { mtimeMs: 4 })];
  expect(groupFilesByType(files).map((group) => group.title)).toEqual(['Docs', 'Reports', 'Uploads']);
  expect(paths(groupFilesByType(files))).toEqual([['docs/d.md'], ['reports/r1.md', 'reports/r2.md'], ['uploads/u.txt']]);
  expect(listRecent(files).map(({ file: each }) => each.path)).toEqual(['reports/r1.md', 'reports/r2.md', 'docs/d.md', 'uploads/u.txt']);
});

test('search reads names, titles, summaries, milestones, notes and triggers; counts follow the search, not the kind', () => {
  const files = [
    file('docs/arch.md', { title: 'Architecture', summary: 'Locked runtime roles' }),
    file('reports/spec.md', { attachments: [attach('m1', 1, { note: 'Concept 3C' })] }),
    file('reports/smoke.md', { origin: { kind: 'trigger', triggerId: trigger(1), triggerName: 'Nightly Smoke', schedule: null, runId: run(1) } }),
    file('uploads/Notes.PDF'),
  ];
  const found = (query: string, kind: 'all' | 'report' = 'all') => filterProjectFiles(files, query, kind).map((each) => each.name);
  expect(found('NOTES')).toEqual(['Notes.PDF']);
  expect(found('runtime')).toEqual(['arch.md']);
  expect(found('concept 3c')).toEqual(['spec.md']);
  expect(found('milestone 1')).toEqual(['spec.md']);
  expect(found('nightly')).toEqual(['smoke.md']);
  expect(found('', 'report')).toEqual(['spec.md', 'smoke.md']);
  expect(kindCounts(files, 'md')).toEqual({ all: 3, doc: 1, report: 2, design: 0, screenshot: 0, upload: 0 });
});

test('bytes read as B, KB and MB', () => {
  expect([0, 1023, 1536, 212 * 1024, 1.4 * 1024 * 1024, 20 * 1024 ** 3].map(formatBytes)).toEqual(['0 B', '1023 B', '1.5 KB', '212 KB', '1.4 MB', '20 GB']);
});
