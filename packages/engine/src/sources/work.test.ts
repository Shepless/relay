import { startSchema, type Detail, type Key, type Row, type WorkResult, type WorkSourceAdapter } from '@relay-v3/contract';
import { createLocalItem, openConnection, migrate, PROJECT_MIGRATIONS, type SqlConnection } from '@relay-v3/storage';
import { expect, test } from 'vitest';
import { LocalWorkSource } from './local-work';
import { WorkService } from './work';

const ok = <T>(result: WorkResult<T>): T => {
  if (!result.ok) throw new Error(result.fault.message);
  return result.value;
};

/** A source that only lists and reads, like a tracker the owner may not edit here. */
class ReadOnlySource implements WorkSourceAdapter {
  readonly capabilities = { edit: false } as const;
  private readonly rows: Row[] = [1, 2, 3].map((n) => ({ key: { source: 'fixture', namespace: 'board', remoteId: `T-${n}` }, title: `Ticket ${n}`, open: true, progress: 'not_started', updatedAt: null }));
  async list({ cursor, limit }: { cursor: string | null; limit: number }) {
    const from = cursor === null ? 0 : Number(cursor);
    const rows = this.rows.slice(from, from + limit);
    return { ok: true, value: { rows, next: from + limit < this.rows.length ? String(from + limit) : null } } as const;
  }
  async read(key: Key): Promise<WorkResult<Detail>> {
    const row = this.rows.find((r) => r.key.remoteId === key.remoteId);
    return row ? { ok: true, value: { row, body: 'text', rev: '1' } } : { ok: false, fault: { code: 'not_found', message: 'gone' } };
  }
}

function localConn(): SqlConnection {
  const conn = openConnection(':memory:');
  migrate(conn, PROJECT_MIGRATIONS);
  conn.transaction(() => {
    for (const [n, id] of ['a', 'b', 'c'].entries()) createLocalItem(conn, { id, title: `Item ${id}`, body: 'text' }, n + 1);
  });
  return conn;
}

const writes = (conn: SqlConnection): number => (conn.prepare('SELECT total_changes() AS n').get() as { n: number }).n;

interface Subject {
  readonly name: string;
  readonly adapter: WorkSourceAdapter;
  readonly editable: boolean;
  readonly key: Key;
  readonly conn?: SqlConnection;
}
const local = localConn();
const subjects: Subject[] = [
  { name: 'Relay Local', adapter: new LocalWorkSource(local, () => 100), editable: true, key: { source: 'relay-local', namespace: '', remoteId: 'a' }, conn: local },
  { name: 'read-only source', adapter: new ReadOnlySource(), editable: false, key: { source: 'fixture', namespace: 'board', remoteId: 'T-1' } },
];

test.each(subjects)('$name: lists in pages, reads, gates edit by capability, and browsing writes nothing', async ({ adapter, editable, key, conn }) => {
  const service = new WorkService({ areaBinding: () => ({ integrationKey: 'x', connectionId: null, source: 'saved' }) }, { x: () => adapter });
  const before = conn && writes(conn);

  const first = ok(await service.list({ cursor: null, limit: 2 }));
  expect(first.rows).toHaveLength(2);
  expect(first.next).not.toBeNull();
  const second = ok(await service.list({ cursor: first.next, limit: 2 }));
  expect(second.rows).toHaveLength(1);
  expect(second.next).toBeNull();
  expect(ok(await service.read(key))).toMatchObject({ row: { key }, body: 'text' });
  expect(await service.read({ ...key, remoteId: 'missing' })).toMatchObject({ ok: false, fault: { code: 'not_found' } });
  expect(conn && writes(conn)).toBe(before);

  expect(ok(service.capabilities())).toEqual({ edit: editable });
  const edited = await service.edit(key, { title: 'Renamed', body: 'new', rev: '1' });
  if (editable) expect(ok(edited)).toMatchObject({ row: { title: 'Renamed' }, body: 'new', rev: '2' });
  else expect(edited).toMatchObject({ ok: false, fault: { code: 'unsupported' } });
});

test('Local refuses a stale edit and derives progress only from attached work', async () => {
  const conn = localConn();
  const source = new LocalWorkSource(conn, () => 100);
  const key = (remoteId: string): Key => ({ source: 'relay-local', namespace: '', remoteId });
  expect(await source.edit(key('a'), { title: 'x', body: '', rev: '9' })).toMatchObject({ ok: false, fault: { code: 'conflict' } });
  const before = writes(conn);
  for (const foreign of [{ ...key('a'), source: 'fixture' }, { ...key('a'), namespace: 'board' }]) {
    expect(await source.edit(foreign, { title: 'x', body: '', rev: '1' })).toMatchObject({ ok: false, fault: { code: 'not_found' } });
  }
  expect(writes(conn)).toBe(before);

  conn.db.exec(`INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m', 'M', 1, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, state, created_at, updated_at) VALUES ('s1', 'm', 'Q', 1, 'active', 1, 1), ('s2', 'm', 'R', 2, 'released', 1, 1)`);
  const link = (id: string, item: string, sliceId: string) =>
    conn.db.prepare("INSERT INTO work_links (id, kind, source, namespace, remote_id, request_id, request_digest, slice_id, created_at) VALUES (?, 'quick', 'relay-local', '', ?, ?, '', ?, 1)").run(id, item, id, sliceId);
  link('l1', 'a', 's1');
  link('l2', 'b', 's2');
  const rows = ok(await source.list({ cursor: null, limit: 10 })).rows;
  expect(rows.map((r) => r.progress)).toEqual(['in_progress', 'done', 'not_started']);
  expect(ok(await source.read(key('a'))).row.progress).toBe('in_progress');
});

test('a start names the item, how to start it and a request id', () => {
  const key = { source: 'relay-local', namespace: '', remoteId: 'a' };
  expect(startSchema.safeParse({ key, how: 'quick', requestId: 'r1' }).ok).toBe(true);
  expect(startSchema.safeParse({ key, how: 'milestone', requestId: 'r1' }).ok).toBe(false);
});

test('an item created through the service is listed and readable; a read-only backlog refuses to create', async () => {
  const conn = localConn();
  const service = new WorkService({ areaBinding: () => ({ integrationKey: 'x', connectionId: null, source: 'saved' }) }, { x: () => new LocalWorkSource(conn, () => 50) });
  const made = ok(await service.create({ title: 'New idea', body: 'Why' }));
  expect(made.row).toMatchObject({ title: 'New idea', open: true, progress: 'not_started' });
  expect(ok(await service.read(made.row.key)).body).toBe('Why');
  const readOnly = new WorkService({ areaBinding: () => ({ integrationKey: 'x', connectionId: null, source: 'saved' }) }, { x: () => new ReadOnlySource() });
  expect(await readOnly.create({ title: 'x', body: '' })).toMatchObject({ ok: false, fault: { code: 'unsupported' } });
});
