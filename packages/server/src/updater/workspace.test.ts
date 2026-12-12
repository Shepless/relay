import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openGlobalStore } from '@relay-v3/storage';
import { describe, expect, test } from 'vitest';
import type { RunCommand } from './commands';
import { scratch } from './fixture';
import { contextInsideCheckout, globalDbProjects, insideCheckout, worktreeOf } from './workspace';

test("the sidecar reads a project's checkout from a real global.db as the storage package writes it", () => {
  const globalDb = join(scratch(), 'global.db');
  const projects = globalDbProjects(globalDb);
  expect(projects('p-a')).toBeNull();

  const { conn, store } = openGlobalStore(globalDb);
  store.projects.add({ id: 'p-a', name: 'Alpha', path: '/w/alpha', position: 1 });

  expect(projects('p-a')).toBe('/w/alpha');
  expect(projects('p-b')).toBeNull();
  conn.db.close();
});

describe('realpath containment', () => {
  /** A checkout with a Dockerfile, a `web/` folder, and symlinks that point inside and outside it. */
  function layout() {
    const root = scratch();
    const checkout = join(root, 'checkout');
    const outside = join(root, 'outside');
    mkdirSync(join(checkout, 'web'), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(checkout, 'Dockerfile'), 'FROM scratch\n');
    writeFileSync(join(checkout, '..Dockerfile'), 'FROM scratch\n');
    writeFileSync(join(checkout, 'web', 'Dockerfile'), 'FROM scratch\n');
    writeFileSync(join(outside, 'Dockerfile'), 'FROM evil\n');
    symlinkSync(join(outside, 'Dockerfile'), join(checkout, 'Escape.Dockerfile'));
    symlinkSync(outside, join(checkout, 'escape-dir'));
    symlinkSync(join(checkout, 'web', 'Dockerfile'), join(checkout, 'Inner.Dockerfile'));
    symlinkSync(join(checkout, 'web'), join(checkout, 'inner-dir'));
    return { checkout, outside };
  }

  test('insideCheckout answers a regular file inside the checkout, following symlinks that stay inside', () => {
    const { checkout } = layout();
    expect(insideCheckout(checkout, 'Dockerfile')).toBe(join(checkout, 'Dockerfile'));
    expect(insideCheckout(checkout, '..Dockerfile')).toBe(join(checkout, '..Dockerfile'));
    expect(insideCheckout(checkout, 'web/Dockerfile')).toBe(join(checkout, 'web', 'Dockerfile'));
    expect(insideCheckout(checkout, 'Inner.Dockerfile')).toBe(join(checkout, 'web', 'Dockerfile'));
    expect(insideCheckout(checkout, 'inner-dir/Dockerfile')).toBe(join(checkout, 'web', 'Dockerfile'));
  });

  test('insideCheckout refuses with 400 a file whose symlinks escape, a climb, an absolute path, a folder, or nothing', () => {
    const { checkout, outside } = layout();
    for (const file of ['Escape.Dockerfile', 'escape-dir/Dockerfile', '../outside/Dockerfile', join(outside, 'Dockerfile'), '', '.', 'web', 'missing', '--file']) {
      expect(() => insideCheckout(checkout, file), file).toThrow(expect.objectContaining({ status: 400 }));
    }
  });

  test('contextInsideCheckout answers the checkout for "." and a folder inside it, and refuses an escaping one', () => {
    const { checkout, outside } = layout();
    expect(contextInsideCheckout(checkout)).toBe(checkout);
    expect(contextInsideCheckout(checkout, '.')).toBe(checkout);
    expect(contextInsideCheckout(checkout, 'web')).toBe(join(checkout, 'web'));
    expect(contextInsideCheckout(checkout, 'inner-dir')).toBe(join(checkout, 'web'));
    for (const context of ['escape-dir', '..', '../outside', outside, '', 'Dockerfile', 'missing']) {
      expect(() => contextInsideCheckout(checkout, context), context).toThrow(expect.objectContaining({ status: 400 }));
    }
  });

  test('a checkout reached through a symlink still contains its own files', () => {
    const { checkout } = layout();
    const link = join(scratch(), 'linked-checkout');
    symlinkSync(checkout, link);
    expect(insideCheckout(link, 'Dockerfile')).toBe(join(link, 'Dockerfile'));
    expect(contextInsideCheckout(link)).toBe(link);
    expect(() => insideCheckout(link, 'Escape.Dockerfile')).toThrow(expect.objectContaining({ status: 400 }));
  });
});

describe('worktreeOf', () => {
  /** A checkout with a registered worktree, plus a sibling, a nested folder and symlinks to each, behind a scripted `git worktree list`. */
  function layout() {
    const root = scratch();
    const [checkout, worktree, sibling] = ['main', 'wt', 'sibling'].map((name) => join(root, name)) as [string, string, string];
    for (const dir of [checkout, worktree, sibling, join(worktree, 'sub')]) mkdirSync(dir, { recursive: true });
    symlinkSync(worktree, join(root, 'wt-link'));
    symlinkSync(sibling, join(worktree, 'out-link'));
    const asked: string[] = [];
    const run: RunCommand = async (cmd, args) => {
      asked.push([cmd, ...args].join(' '));
      return { code: 0, output: `worktree ${checkout}\nHEAD abc\nbranch refs/heads/main\n\nworktree ${worktree}\nHEAD def\ndetached\n` };
    };
    return { root, checkout, worktree, sibling, run, asked };
  }
  const projectOf = (checkout: string) => (id: string) => (id === 'p-a' ? checkout : null);

  test("accepts the checkout and its registered worktrees, asking git about the project's registered checkout", async () => {
    const { root, checkout, worktree, run, asked } = layout();
    const of = (folder: string) => worktreeOf(projectOf(checkout), 'p-a', folder, run);

    expect(await of(worktree)).toBe(worktree);
    expect(await of(checkout)).toBe(checkout);
    expect(await of(join(root, 'wt-link'))).toBe(worktree);
    expect(asked[0]).toBe(`git -C ${checkout} worktree list --porcelain`);
  });

  test('refuses with 403 a sibling, a nested folder, a traversal, a symlink out and a missing folder', async () => {
    const { root, checkout, worktree, sibling, run } = layout();
    for (const folder of [sibling, join(worktree, 'sub'), join(worktree, '..', 'sibling'), join(worktree, 'out-link'), join(root, 'missing')]) {
      await expect(worktreeOf(projectOf(checkout), 'p-a', folder, run), folder).rejects.toMatchObject({ status: 403 });
    }
  });

  test('refuses a relative folder, a project git cannot list, and an unknown project', async () => {
    const { checkout, worktree, run } = layout();
    const failing: RunCommand = async () => ({ code: 128, output: 'fatal: not a git repository' });
    await expect(worktreeOf(projectOf(checkout), 'p-a', 'wt', run)).rejects.toMatchObject({ status: 400 });
    await expect(worktreeOf(projectOf(checkout), 'p-a', worktree, failing)).rejects.toMatchObject({ status: 403 });
    await expect(worktreeOf(projectOf(checkout), 'p-x', worktree, run)).rejects.toMatchObject({ status: 404 });
  });
});
