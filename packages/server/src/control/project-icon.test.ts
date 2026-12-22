import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { serve } from '../http/fixture';
import { projectIconRoutes, publicProjectIcon } from '../http/project-icon';
import { systemViews } from '../ws/system-views';
import { addProjectHandlers } from './add-project';
import { controlStore } from './fixture';
import { projectIconFile, projectIconHandlers } from './project-icon';

const png = (tail = 'a'): Buffer => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(tail)]);
const SVG = '<?xml version="1.0"?>\n<!-- brand -->\n<svg xmlns="http://www.w3.org/2000/svg"/>';
const ICO = Buffer.from([0, 0, 1, 0, 1, 0]);

let dir = '';
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'project-icon-')));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function write(root: string, files: Record<string, string | Buffer>): string {
  for (const [file, data] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), data);
  }
  return root;
}

function setup(files: Record<string, string | Buffer>) {
  const home = join(dir, 'home');
  const repo = write(join(dir, 'repo'), files);
  const store = controlStore({ now: 0 });
  store.projects.add({ id: 'p-r', name: 'R', path: repo, position: 2 });
  const set = projectIconHandlers({ store, home })['global.projects.setIcon'];
  const listed = () => {
    const view = systemViews(store, () => 'cold', () => [], () => [])('projects') as unknown as { value: { projects: { projectId: string; iconUrl?: string | null }[] } };
    return view.value.projects.find((each) => each.projectId === 'p-r')?.iconUrl;
  };
  return { home, repo, store, set, listed };
}

test('an icon is set from a repository file or an upload, shown in the projects view, and cleared', async () => {
  const { home, set, listed } = setup({ 'brand/mark.svg': SVG });
  expect(listed()).toBeNull();
  const { iconUrl } = await set({ op: 'set', projectId: 'p-r', path: 'brand/mark.svg' });
  expect(iconUrl).toMatch(/^\/api\/projects\/p-r\/icon\?v=[0-9a-f]{16}$/);
  expect(listed()).toBe(iconUrl);
  expect(readFileSync(projectIconFile(home, 'p-r'), 'utf8')).toBe(SVG);

  const uploaded = await set({ op: 'upload', projectId: 'p-r', data: png().toString('base64'), mime: 'image/png' });
  expect(uploaded.iconUrl).not.toBe(iconUrl);
  const clearing = set({ op: 'clear', projectId: 'p-r' });
  // row and file go together, before anything else can run: an icon saved meanwhile would lose its file
  expect(listed()).toBeNull();
  expect(() => readFileSync(projectIconFile(home, 'p-r'))).toThrow('ENOENT');
  expect((await clearing).iconUrl).toBeNull();
});

test('an icon outside the repository, of no allowed type or too large is refused', async () => {
  const { repo, set, listed } = setup({ 'notes.png': 'not an image', 'big.png': png('x'.repeat(256 * 1024)) });
  write(dir, { 'outside.png': png() });
  symlinkSync(join(dir, 'outside.png'), join(repo, 'link.png'));
  for (const [path, reason] of [
    ['../outside.png', 'within the repository'],
    [join(dir, 'outside.png'), 'within the repository'],
    ['link.png', 'leads outside'],
    ['notes.png', 'must be a PNG'],
    ['big.png', 'over 256 KB'],
    ['missing.png', 'no file'],
  ] as const) {
    await expect(set({ op: 'set', projectId: 'p-r', path })).rejects.toThrow(reason);
  }
  await expect(set({ op: 'upload', projectId: 'p-r', data: png().toString('base64'), mime: 'image/svg+xml' })).rejects.toThrow('not image/svg+xml');
  await expect(set({ op: 'upload', projectId: 'p-r', data: '!!', mime: 'image/png' })).rejects.toThrow('base64');
  expect(listed()).toBeNull();
});

test('an SVG may open with a doctype, and an unclosed one near the size cap is refused promptly', async () => {
  const { set } = setup({
    'plain.svg': `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "svg11.dtd" >\n${SVG.slice(SVG.indexOf('<svg'))}`,
    'subset.svg': '<!DOCTYPE svg [ <!ENTITY a "b"> ] >\n<svg/>',
    'slow.svg': `<!DOCTYPE${' '.repeat(250 * 1024)}`,
  });
  for (const path of ['plain.svg', 'subset.svg']) expect((await set({ op: 'set', projectId: 'p-r', path })).iconUrl).not.toBeNull();
  const started = performance.now();
  await expect(set({ op: 'set', projectId: 'p-r', path: 'slow.svg' })).rejects.toThrow('must be a PNG');
  // milliseconds when linear, tens of seconds when quadratic
  expect(performance.now() - started).toBeLessThan(2000);
});

test('detection prefers PNG and SVG over .ico across the root and workspace asset folders', async () => {
  const { repo, set, store, home } = setup({ 'favicon.ico': ICO, 'packages/web/public/icon.svg': SVG, 'node_modules/x/public/icon.png': png() });
  const detected = async (): Promise<string | undefined> => {
    await set({ op: 'detect', projectId: 'p-r' });
    return store.projects.get('p-r')?.icon?.mime;
  };
  expect(await detected()).toBe('image/svg+xml');
  write(repo, { 'apps/site/assets/logo.png': png() });
  expect(await detected()).toBe('image/png');
  expect(readFileSync(projectIconFile(home, 'p-r'))).toEqual(png());
});

test('adding a project detects its icon, and one with none is added all the same', async () => {
  const home = join(dir, 'home');
  mkdirSync(home);
  const store = controlStore({ now: 0 });
  const add = addProjectHandlers({ store, home })['global.projects.add'];
  const repository = async (name: string, files: Record<string, Buffer>) => {
    const root = join(dir, name);
    execFileSync('git', ['init', '--quiet', '-b', 'main', root]);
    write(root, files);
    const { projectId } = await add({ op: 'folder', path: root });
    return store.projects.get(projectId ?? '')?.icon;
  };
  expect(await repository('with', { 'public/icon.png': png() })).toMatchObject({ mime: 'image/png' });
  expect(await repository('without', { 'public/icon.png': Buffer.from('broken') })).toBeNull();
});

test('the icon is served with safe headers, and only a current PNG has a public path', async () => {
  const { home, set, store } = setup({ 'a.svg': SVG, 'a.png': png() });
  const base = await serve(projectIconRoutes(store.projects, home));
  expect((await fetch(`${base}/api/projects/p-r/icon`)).status).toBe(404);

  const svg = await set({ op: 'set', projectId: 'p-r', path: 'a.svg' });
  const current = await fetch(`${base}${svg.iconUrl}`);
  expect(await current.text()).toBe(SVG);
  expect(Object.fromEntries(current.headers)).toMatchObject({
    'content-type': 'image/svg+xml', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox",
    'cache-control': 'private, max-age=31536000, immutable',
  });
  expect((await fetch(`${base}/api/projects/p-r/icon?v=stale`, { method: 'HEAD' })).headers.get('cache-control')).toBe('no-cache');
  const svgPath = `/icons/project/p-r-${store.projects.get('p-r')?.icon?.version}.png`;
  expect(publicProjectIcon(store.projects, svgPath)).toBeNull();

  await set({ op: 'set', projectId: 'p-r', path: 'a.png' });
  const path = `/icons/project/p-r-${store.projects.get('p-r')?.icon?.version}.png`;
  expect(publicProjectIcon(store.projects, path)).toBe('p-r');
  expect(publicProjectIcon(store.projects, svgPath)).toBeNull();
  const shown = await fetch(`${base}${path}`);
  expect([shown.status, shown.headers.get('content-type'), shown.headers.get('content-security-policy'), shown.headers.get('cache-control')])
    .toEqual([200, 'image/png', null, 'public, max-age=31536000, immutable']);
  expect((await fetch(`${base}${svgPath}`)).status).toBe(404);
});
