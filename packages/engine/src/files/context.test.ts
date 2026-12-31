import { EngineeringStandardsStore, OwnersStore } from '@relay-v3/storage';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { GUIDE_INDEX } from '../guardrails/guides';
import { testProject } from '../pipeline/fixture';
import { readCompactContext, readProjectContext } from './context';
import { saveLivingDoc } from './docs';

test('compact-context-builder combines the latest standards, guide lookups and approved job paths only', async () => {
  const conn = testProject();
  const empty = await readCompactContext(conn, async () => ({ rev: 0, rows: [] }));
  expect(empty.text).toBe(`# Practice guides (read when relevant)\n\n${GUIDE_INDEX}`);

  const pending = readCompactContext(conn, async () => ({ rev: 4, rows: [{ do: 'A | B', dont: 'Copy' }] }));
  new EngineeringStandardsStore(conn, 'project').save(0, [{ do: 'Reuse', dont: '<raw>' }]);
  new OwnersStore(conn).saveApproved(0, 'main', [{
    id: 'io', job: 'Read `files`', paths: ['src/io/', 'lib/read.ts'], protectedPatterns: ['read('], pureRoots: [],
  }], new Map([['io', new Map([['read(', 17]])]]));

  const context = await pending;
  expect(context.revisions).toEqual({ format: 1, host: 4, project: 1, owners: 1 });
  expect(context.text).toBe([
    '# Engineering standards',
    '| Do | Don’t |\n| --- | --- |\n| A \\| B | Copy |\n| Reuse | \\<raw\\> |',
    empty.text,
    '# Subsystem Owner List\n\n- `` Read `files` `` — `src/io/`, `lib/read.ts`',
  ].join('\n\n'));
});

test('a project snapshot reads both scopes, the saved owner baseline and on-demand docs without writes', async ({ onTestFinished }) => {
  const conn = testProject();
  const dir = mkdtempSync(join(tmpdir(), 'relay-context-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  await saveLivingDoc(dir, { title: 'Guide', summary: '', alwaysInclude: false, body: 'Use the shared reader.' });
  const project = new EngineeringStandardsStore(conn, 'project').save(0, [{ do: 'Reuse', dont: 'Copy' }]);
  const store = new OwnersStore(conn);
  const counts = (n: number) => new Map([['io', new Map([['read(', n]])]]);
  const approved = store.saveApproved(0, 'first', [{
    id: 'io', job: 'Read files', paths: ['src/io/'], protectedPatterns: ['read('], pureRoots: [],
  }], counts(2));
  const host = { rev: 5, rows: [{ do: 'Test', dont: 'Guess' }] };
  const readHost = async () => ({ ...host, onSnapshot: () => { throw new Error('Unexpected chat callback'); } });
  const changes = () => conn.prepare('SELECT total_changes() AS n').get()?.['n'];
  const before = changes();
  const bodies: string[] = [];
  const first = await readProjectContext(conn, readHost, dir, batch => {
    for (const doc of batch) bodies.push(doc.body);
  });
  expect(first).toMatchObject({ host, project, owners: approved, docs: { entries: [{ path: 'docs/guide.md' }] } });
  expect(bodies).toEqual(['Use the shared reader.']);
  expect(changes()).toBe(before);

  const advanced = store.advance(approved.rev, 'first', 'second', counts(3));
  const next = await readProjectContext(conn, readHost, dir);
  expect(next.owners).toEqual(advanced);
  expect(next.owners.rev).toBe(first.owners.rev);
  expect(first.owners.base).toBe('first');
  expect(next.owners.rows[0]?.counts).toEqual([{ pattern: 'read(', current: 3, ceiling: 2 }]);
});

test('host read failures cannot become empty standards in a snapshot', async () => {
  await expect(readProjectContext(testProject(), async () => { throw new Error('Host unavailable'); }, 'records'))
    .rejects.toThrow('Host unavailable');
});
