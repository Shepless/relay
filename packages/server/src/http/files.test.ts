import { rmSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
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
  const base = await serve({ '/api/file/*': fileRoute((id) => (id === 'p-a' ? root : null), {}) });

  const found = (await (await fetch(`${base}/api/file/p-a/?q=app`)).json()) as { matches: string[] };
  expect(found).toMatchObject({ truncated: false });
  expect(found.matches.sort()).toEqual(['src/app', 'src/app/app.ts']);
  for (let n = 0; n < 201; n += 1) writeFileSync(join(root, `hit-${n}`), '');
  const many = (await (await fetch(`${base}/api/file/p-a/?q=hit`)).json()) as { matches: string[]; truncated: boolean };
  expect([many.matches.length, many.truncated]).toEqual([200, true]);
  for (let n = 0; n < 201; n += 1) rmSync(join(root, `hit-${n}`));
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

test('project files are sent as their type, by range without being read whole, and saved under their name with ?download=1, and HEAD answers their headers alone', async () => {
  const { root } = project();
  const kinds = {
    'notes.md': 'text/markdown; charset=utf-8', 'main.py': 'text/plain; charset=utf-8', 'logo.PNG': 'image/png', 'spec.pdf': 'application/pdf',
    'page.html': 'text/html; charset=utf-8', 'clip.mp3': 'audio/mpeg', 'film.mp4': 'video/mp4', 'blob.bin': 'application/octet-stream',
  };
  for (const file of Object.keys(kinds)) writeFileSync(join(root, file), '0123456789');
  const base = await serve({ '/api/file/*': fileRoute(() => root, {}) });

  for (const [file, type] of Object.entries(kinds)) {
    const sent = await fetch(`${base}/api/file/p-a/${file}`, { headers: { range: 'bytes=0-3' } });
    expect([file, sent.status, sent.headers.get('content-type'), sent.headers.get('content-disposition'), await sent.text()]).toEqual([file, 206, type, null, '0123']);
  }
  // A page in the project never runs as the app itself.
  expect((await fetch(`${base}/api/file/p-a/page.html`)).headers.get('content-security-policy')).toBe('sandbox');
  writeFileSync(join(root, "naïve 'plan'.md"), 'x');
  const saved = await fetch(`${base}/api/file/p-a/${encodeURIComponent("naïve 'plan'.md")}?download=1`);
  expect(saved.headers.get('content-disposition')).toBe(`attachment; filename="na_ve 'plan'.md"; filename*=UTF-8''na%C3%AFve%20%27plan%27.md`);
  expect(saved.headers.get('content-type')).toBe('text/markdown; charset=utf-8');

  // HEAD answers the same headers with no body, and the file is not read.
  const head = await fetch(`${base}/api/file/p-a/notes.md?download=1`, { method: 'HEAD' });
  expect([head.status, head.headers.get('content-type'), head.headers.get('content-length'), head.headers.get('accept-ranges'), head.headers.get('content-disposition'), await head.text()])
    .toEqual([200, 'text/markdown; charset=utf-8', '10', 'bytes', `attachment; filename="notes.md"; filename*=UTF-8''notes.md`, '']);
});

test('a file is sent with a weak ETag, Last-Modified and a private cache lifetime, and a matching If-None-Match gets a bodiless 304 that is still sandboxed', async () => {
  const { root } = project();
  const base = await serve({ '/api/file/*': fileRoute(() => root, {}) });
  const url = `${base}/api/file/p-a/src/app/app.ts`;

  const first = await fetch(url);
  const etag = first.headers.get('etag') as string;
  expect([etag.startsWith('W/"'), first.headers.get('cache-control'), first.headers.get('last-modified')?.endsWith('GMT')]).toEqual([true, 'private, max-age=60', true]);

  const same = await fetch(url, { headers: { 'if-none-match': `"other", ${etag}` } });
  expect([same.status, same.headers.get('etag'), same.headers.get('content-security-policy'), same.headers.get('x-content-type-options'), await same.text()]).toEqual([304, etag, 'sandbox', 'nosniff', '']);
  expect((await fetch(url, { headers: { 'if-none-match': 'W/"stale"' } })).status).toBe(200);

  // a changed file has another tag, so a stale one is answered whole
  writeFileSync(join(root, 'src/app/app.ts'), '0123456789abc');
  utimesSync(join(root, 'src/app/app.ts'), 5_000, 5_000);
  const changed = await fetch(url, { headers: { 'if-none-match': etag } });
  expect([changed.status, changed.headers.get('etag') === etag]).toEqual([200, false]);
  // a range answer carries the tag too
  expect((await fetch(url, { headers: { range: 'bytes=0-1' } })).headers.get('etag')).toBe(changed.headers.get('etag'));
});

test('an upload arrives in chunks, refuses a chunk past its size, lands under its own name in the project, and is served from there', async () => {
  const home = scratch();
  const uploadsOf = (id: string) => (id === 'p-a' || id === 'p-b' ? join(home, 'projects', id, 'uploads') : null);
  const base = await serve({ ...uploadRoutes(home, (id) => id === 'p-a'), '/api/file/*': fileRoute(() => null, { uploads: uploadsOf }) });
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

  // served by range, as its type, sandboxed, and saved with ?download=1, whatever its name holds
  const named = 'Screenshot 2026 — plan.png';
  writeFileSync(join(home, 'projects', 'p-a', 'uploads', named), '0123456789');
  writeFileSync(join(home, 'projects', 'secret'), 'do not serve');
  const url = `${base}/api/file/p-a@uploads/${encodeURIComponent(named)}`;
  const sent = await fetch(url, { headers: { range: 'bytes=2-5' } });
  expect([sent.status, sent.headers.get('content-type'), sent.headers.get('content-security-policy'), await sent.text()]).toEqual([206, 'image/png', 'sandbox', '2345']);
  expect((await fetch(`${url}?download=1`)).headers.get('content-disposition')).toBe(`attachment; filename="Screenshot 2026 _ plan.png"; filename*=UTF-8''Screenshot%202026%20%E2%80%94%20plan.png`);
  expect((await fetch(`${base}/api/file/p-a@uploads/..%2F..%2Fsecret`)).status).toBe(403);
  expect((await fetch(`${base}/api/file/p-b@uploads/escape.txt`)).status).toBe(404); // nothing uploaded there yet
  expect((await fetch(`${base}/api/file/p-a/escape.txt`)).status).toBe(404); // not a project file
});

test('saved reports and designs are served from the project\'s records folder, designs sandboxed, listed with when each last changed, and nothing outside it', async () => {
  const home = scratch();
  const records = join(home, 'projects', 'p-a', 'records');
  mkdirSync(join(records, 'designs'), { recursive: true });
  mkdirSync(join(records, 'reports'));
  writeFileSync(join(records, 'reports', 'old.md'), '# Old');
  writeFileSync(join(records, 'reports', 'new.md'), '# New');
  utimesSync(join(records, 'reports', 'old.md'), 1_000, 1_000);
  utimesSync(join(records, 'reports', 'new.md'), 2_000, 2_000);
  writeFileSync(join(records, 'designs', 'board.html'), '<script>parent.alert(1)</script>');
  writeFileSync(join(home, 'projects', 'p-a', 'project.db'), 'not a record');
  symlinkSync(join(home, 'projects', 'p-a', 'project.db'), join(records, 'reports', 'db.md'));
  const recordsOf = (id: string) => (id === 'p-a' ? join(home, 'projects', id, 'records') : null);
  const base = await serve({ '/api/file/*': fileRoute(() => null, { records: recordsOf }) });

  const report = await fetch(`${base}/api/file/p-a@records/reports/new.md`);
  expect([report.status, report.headers.get('content-type'), await report.text()]).toEqual([200, 'text/markdown; charset=utf-8', '# New']);
  const design = await fetch(`${base}/api/file/p-a@records/designs/board.html`);
  expect([design.status, design.headers.get('content-type'), design.headers.get('content-security-policy')]).toEqual([200, 'text/html; charset=utf-8', 'sandbox']);

  const listed = (await (await fetch(`${base}/api/file/p-a@records/reports`)).json()) as { entries: { name: string; mtimeMs: number }[] };
  const when = Object.fromEntries(listed.entries.map((entry) => [entry.name, entry.mtimeMs]));
  expect([when['old.md'], when['new.md']]).toEqual([1_000_000, 2_000_000]);
  expect(listed.entries.find((entry) => entry.name === 'old.md')).toMatchObject({ size: 5 });

  expect((await fetch(`${base}/api/file/p-a@records/..%2Fproject.db`)).status).toBe(403);
  expect((await fetch(`${base}/api/file/p-a@records/reports/db.md`)).status).toBe(403);
  expect((await fetch(`${base}/api/file/p-a@uploads/reports/new.md`)).status).toBe(404); // a folder the route was not given
  expect((await fetch(`${base}/api/file/p-a@records@uploads/reports/new.md`)).status).toBe(404);
  expect((await fetch(`${base}/api/file/p-b@records/reports/new.md`)).status).toBe(404);
});
