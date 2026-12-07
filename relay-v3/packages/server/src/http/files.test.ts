import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { fileRoute } from './files';
import { scratch, serve } from './fixture';
import { uploadRoutes } from './uploads';

/** A project folder with source, version control, dependencies and a build cache, and a secret beside it. */
function project(): { root: string; outside: string } {
  const outside = scratch();
  const root = join(outside, 'repo');
  for (const dir of ['src/app', '.git/objects', 'node_modules/app-lib', 'dist/app']) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, 'src/app/app.ts'), '0123456789');
  writeFileSync(join(root, '.git/objects/app'), 'x');
  writeFileSync(join(root, 'node_modules/app-lib/index.js'), 'x');
  writeFileSync(join(root, 'dist/app/app.js'), 'x');
  writeFileSync(join(outside, 'secret'), 'do not serve');
  symlinkSync(join(outside, 'secret'), join(root, 'src/link'));
  symlinkSync('../.git', join(root, 'src/g'));
  return { root, outside };
}

test('file search and range serving skip .git, node_modules and build output, and refuse paths that leave the project', async () => {
  const { root } = project();
  const base = await serve({ '/api/file/*': fileRoute((id) => (id === 'p-a' ? root : null)) });

  const found = (await (await fetch(`${base}/api/file/p-a/?q=app`)).json()) as { matches: string[] };
  expect(found.matches.sort()).toEqual(['src/app', 'src/app/app.ts']);
  const listed = (await (await fetch(`${base}/api/file/p-a/`)).json()) as { entries: { name: string }[] };
  expect(listed.entries.map((entry) => entry.name)).toEqual(['src']);

  const range = await fetch(`${base}/api/file/p-a/src/app/app.ts`, { headers: { range: 'bytes=2-5' } });
  expect(range.status).toBe(206);
  expect(range.headers.get('content-range')).toBe('bytes 2-5/10');
  expect(await range.text()).toBe('2345');
  expect((await fetch(`${base}/api/file/p-a/src/app/app.ts`, { headers: { range: 'bytes=10-' } })).status).toBe(416);

  expect((await fetch(`${base}/api/file/p-a/node_modules/app-lib/index.js`)).status).toBe(404);
  expect((await fetch(`${base}/api/file/p-a/.git/objects/app`)).status).toBe(404);
  expect((await fetch(`${base}/api/file/p-a/src/g/objects/app`)).status).toBe(404);
  expect((await fetch(`${base}/api/file/p-a/src/link`)).status).toBe(403);
  expect((await fetch(`${base}/api/file/p-a/src%2F..%2F..%2Fsecret`)).status).toBe(403);
});

test('an upload arrives in chunks, refuses a chunk past its size, and lands under its own name in the project', async () => {
  const home = scratch();
  const base = await serve(uploadRoutes(home, (id) => id === 'p-a'));
  const post = (path: string, body: object) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  const { uploadId } = (await (await post('/api/uploads/init', { projectId: 'p-a', name: '../../escape.txt', bytes: 6 })).json()) as { uploadId: string };
  expect((await fetch(`${base}/api/uploads/${uploadId}/chunk`, { method: 'PUT', body: 'abc' })).status).toBe(200);
  expect((await fetch(`${base}/api/uploads/${uploadId}/chunk`, { method: 'PUT', body: 'defg' })).status).toBe(409);
  expect(await (await fetch(`${base}/api/uploads?projectId=p-a`)).json()).toEqual({ uploads: [{ uploadId, received: 3, bytes: 6 }] });
  await fetch(`${base}/api/uploads/${uploadId}/chunk`, { method: 'PUT', body: 'def' });

  // a body a page on another site could send unasked (not JSON) is refused
  expect((await fetch(`${base}/api/uploads/${uploadId}/complete`, { method: 'POST', body: '{}' })).status).toBe(415);
  const { path } = (await (await post(`/api/uploads/${uploadId}/complete`, {})).json()) as { path: string };
  expect(path).toBe(join(home, 'projects', 'p-a', 'uploads', 'escape.txt'));
  expect(readFileSync(path, 'utf8')).toBe('abcdef');
  expect(await (await fetch(`${base}/api/uploads?projectId=p-a`)).json()).toEqual({ uploads: [] });
});
