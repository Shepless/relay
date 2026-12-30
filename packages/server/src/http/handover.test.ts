import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join, relative } from 'node:path';
import { expect, test } from 'vitest';
import { scratch, serve } from './fixture';
import { handoverRoutes, recoverImports } from './handover';

/** Every file under `dir` but the database with its contents, by path from `dir`. */
function contents(dir: string): Record<string, string> {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && !entry.name.startsWith('project.db'));
  return Object.fromEntries(files.map((entry) => [relative(dir, join(entry.parentPath, entry.name)), readFileSync(join(entry.parentPath, entry.name), 'latin1')]));
}

/** A host whose one project `p-a` (at `/repos/a`) has state; `registered` holds what an import registered. */
function host(running = false) {
  const home = scratch();
  const registered: string[] = [];
  const routes = handoverRoutes({
    home,
    project: (id) => (id === 'p-a' ? { name: 'A', path: '/repos/a' } : null),
    isCold: () => !running,
    register: async (path) => {
      registered.push(path);
      // as adding a project does: a fresh project.db, which the handed-over one replaces
      mkdirSync(join(home, 'projects', 'p-new'), { recursive: true });
      writeFileSync(join(home, 'projects', 'p-new', 'project.db'), 'fresh');
      return 'p-new';
    },
    unregister: () => undefined,
  });
  return { home, registered, routes };
}

type Status = { state: string; projectId?: string; error: string | null };

/** Sends `bundle` to the host at `base` in two chunks and polls its import until it stops importing. */
async function importBundle(base: string, bundle: Uint8Array<ArrayBuffer>): Promise<{ importId: string; status: Status }> {
  const started = await fetch(`${base}/api/handover/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'a.relay.tgz', bytes: bundle.length }),
  });
  const { importId } = (await started.json()) as { importId: string };
  const half = Math.floor(bundle.length / 2);
  for (const chunk of [bundle.subarray(0, half), bundle.subarray(half)]) {
    expect((await fetch(`${base}/api/handover/import-chunk?importId=${importId}`, { method: 'POST', body: chunk })).status).toBe(200);
  }
  let status: Status = { state: 'importing', error: null };
  for (let tries = 0; status.state === 'importing' && tries < 500; tries++) {
    status = (await (await fetch(`${base}/api/handover/import-status?importId=${importId}`)).json()) as Status;
  }
  return { importId, status };
}

test('a handed-over project arrives on another host with its project.db (its WAL commits too), blobs, records and uploads whole', async () => {
  const from = host();
  const state = join(from.home, 'projects', 'p-a');
  for (const dir of ['blobs/ab', 'records/milestones', 'uploads']) mkdirSync(join(state, dir), { recursive: true });
  writeFileSync(join(state, 'blobs/ab/abcdef'), 'blob');
  writeFileSync(join(state, 'records/milestones/M1.md'), '# M1');
  writeFileSync(join(state, 'uploads/shot.png'), 'png');
  // as an engine leaves it when it dies: the last commit is still only in project.db-wal
  const engineDb = new DatabaseSync(join(state, 'project.db'));
  engineDb.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE work (what TEXT); INSERT INTO work VALUES ('latest');");
  expect(existsSync(join(state, 'project.db-wal'))).toBe(true);

  const bundle = Buffer.from(await (await fetch(`${await serve(from.routes)}/api/handover/export?projectId=p-a`)).arrayBuffer());
  engineDb.close();

  const to = host();
  const { importId, status } = await importBundle(await serve(to.routes), bundle);

  expect(status).toEqual({ state: 'done', projectId: 'p-new', error: null });
  expect(to.registered).toEqual(['/repos/a']);
  expect(contents(join(to.home, 'projects', 'p-new'))).toEqual(contents(state));
  const arrived = new DatabaseSync(join(to.home, 'projects', 'p-new', 'project.db'));
  expect(arrived.prepare('SELECT what FROM work').all()).toEqual([{ what: 'latest' }]);
  arrived.close();
  // the bundle is gone by the time the import says it is done
  expect(readdirSync(join(to.home, 'imports', importId))).toEqual(['state.json']);
});

test('a bundle that cannot be unpacked is gone by the time its import says it failed', async () => {
  const to = host();
  const { importId, status } = await importBundle(await serve(to.routes), Buffer.from('not a gzipped tar'));

  expect(status.state).toBe('failed');
  expect(to.registered).toEqual([]);
  expect(readdirSync(join(to.home, 'imports', importId))).toEqual(['state.json']);
});

test('an import the server stopped while unpacking is recovered as failed, its bundle already gone', async () => {
  const home = scratch();
  const dir = join(home, 'imports', randomUUID());
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'bundle.tgz'), 'half unpacked');
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ state: 'importing', bytes: 13, error: null }));

  await recoverImports(home);

  expect(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))).toMatchObject({ state: 'failed', bytes: 13 });
  expect(readdirSync(dir)).toEqual(['state.json']);
});

test('a running project is not exported, so a half-written project.db never leaves', async () => {
  const { routes } = host(true);
  expect((await fetch(`${await serve(routes)}/api/handover/export?projectId=p-a`)).status).toBe(409);
});
