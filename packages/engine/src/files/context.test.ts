import { EngineeringStandardsStore, OwnersStore } from '@relay-v3/storage';
import { expect, test } from 'vitest';
import { GUIDE_INDEX } from '../guardrails/guides';
import { testProject } from '../pipeline/fixture';
import { readCompactContext } from './context';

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
