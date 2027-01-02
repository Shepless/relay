import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { rpc, testEngine } from './fixture';

const made: { remove: () => void | Promise<void> }[] = [];
afterEach(async () => {
  for (const entry of made.splice(0).reverse()) await entry.remove();
});

test('chat.files checks many paths in one call (each once), reads and searches the repository, and refuses traversal and skipped folders', async () => {
  // The engine's own folder is its repository here: source, version control, dependencies, and a link out.
  const engine = testEngine();
  made.push(engine);
  const repo = engine.dir;
  for (const dir of ['src/app', '.git', 'node_modules/app-lib']) mkdirSync(join(repo, dir), { recursive: true });
  writeFileSync(join(repo, 'src/app/app.ts'), 'export const app = 1;');
  writeFileSync(join(repo, '.git/app.config'), 'x');
  writeFileSync(join(repo, 'node_modules/app-lib/index.js'), 'x');
  symlinkSync(join(repo, '.git'), join(repo, 'src/git'));
  const outside = mkdtempSync(join(tmpdir(), 'chat-files-outside-'));
  made.push({ remove: () => rmSync(outside, { recursive: true, force: true }) });
  writeFileSync(join(outside, 'app-secret'), 'x');
  symlinkSync(join(outside, 'app-secret'), join(repo, 'src/app-out'));
  symlinkSync(repo, join(repo, 'src/app-root'));

  const exists = await rpc(engine, 'chat.files', {
    op: 'exists', paths: ['src/app/app.ts', 'src/missing.ts', '../etc/passwd', 'src/../../x', '.git/app.config', 'node_modules/app-lib/index.js', 'src/git/app.config', 'src/app',
      '/', '/src/app/app.ts', 'src/app-out', 'src/app-root', 'src/app/app.ts'],
  });
  expect(exists.files).toEqual([{ path: 'src/app/app.ts', content: null }, { path: 'src/app', content: null }]);

  expect(await rpc(engine, 'chat.files', { op: 'read', path: 'src/app/app.ts' })).toEqual({ files: [{ path: 'src/app/app.ts', content: 'export const app = 1;' }] });
  await expect(rpc(engine, 'chat.files', { op: 'read', path: 'src/../../secret' })).rejects.toThrow('No file');
  await expect(rpc(engine, 'chat.files', { op: 'read', path: 'src/git/app.config' })).rejects.toThrow('No file');
  await expect(rpc(engine, 'chat.files', { op: 'read', path: '/src/app/app.ts' })).rejects.toThrow('No file');
  await expect(rpc(engine, 'chat.files', { op: 'read', path: 'src/app-out' })).rejects.toThrow('No file');

  const found = await rpc(engine, 'chat.files', { op: 'search', query: 'APP' });
  expect(found.files.map((file) => file.path).sort()).toEqual(['src/app', 'src/app/app.ts']);
  expect(found.truncated).toBeUndefined();
  for (let n = 0; n < 201; n += 1) writeFileSync(join(repo, `hit-${n}`), '');
  const many = await rpc(engine, 'chat.files', { op: 'search', query: 'hit' });
  expect([many.files.length, many.truncated]).toEqual([200, true]);
});
