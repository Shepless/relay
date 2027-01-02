import { mkdirSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openGlobalStore } from '@relay-v3/storage';
import { describe, expect, test } from 'vitest';
import type { RunCommand } from '../../src/updater/commands';
import { scratch, scriptedDocker } from './fixture';
import { contextInsideCheckout, globalDbProjects, insideCheckout, worktreeOf } from '../../src/updater/workspace';
import { Previews } from '../../src/updater/previews';

describe('workspace', () => {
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
    /** A checkout, a managed worktrees root with a genuine worktree, and folders outside it, behind a scripted `git worktree list` that a forged `.git/worktrees/*` entry can extend. */
    function layout() {
      const root = scratch();
      const [checkout, managedRoot, outside] = ['main', 'managed', 'outside'].map((name) => join(root, name)) as [string, string, string];
      const worktree = join(managedRoot, 'wt');
      for (const dir of [checkout, worktree, outside, join(worktree, 'sub')]) mkdirSync(dir, { recursive: true });
      symlinkSync(worktree, join(root, 'wt-link'));
      symlinkSync(outside, join(worktree, 'out-link'));
      const asked: string[] = [];
      const registered = [worktree];
      const run: RunCommand = async (cmd, args) => {
        asked.push([cmd, ...args].join(' '));
        return { code: 0, output: [checkout, ...registered].map((path) => `worktree ${path}\nHEAD abc\ndetached\n`).join('\n') };
      };
      return { root, checkout, managedRoot, worktree, outside, registered, run, asked, worktreesRoot: () => managedRoot };
    }
    const projectOf = (checkout: string) => (id: string) => (id === 'p-a' ? checkout : null);

    test("accepts the checkout and a registered worktree inside the managed root, asking git about the project's registered checkout", async () => {
      const { root, checkout, worktree, run, asked, worktreesRoot } = layout();
      const of = (folder: string) => worktreeOf(projectOf(checkout), worktreesRoot, 'p-a', folder, run);

      expect(await of(checkout)).toBe(checkout);
      expect(await of(worktree)).toBe(worktree);
      expect(await of(join(root, 'wt-link'))).toBe(worktree);
      expect(asked[0]).toBe(`git -C ${checkout} worktree list --porcelain`);
    });

    test('refuses with 403 a folder a forged .git/worktrees entry registers outside the managed root, `/` included', async () => {
      const { root, checkout, outside, registered, run, worktreesRoot } = layout();
      registered.push('/', outside, root);
      for (const folder of ['/', outside, root]) {
        await expect(worktreeOf(projectOf(checkout), worktreesRoot, 'p-a', folder, run), folder).rejects.toMatchObject({ status: 403 });
      }
    });

    test('refuses with 403 the managed root itself, an unregistered or nested folder, a traversal, a symlink out and a missing folder', async () => {
      const { root, checkout, managedRoot, worktree, outside, run, worktreesRoot } = layout();
      const absent = () => join(root, 'no-managed-root');
      for (const folder of [managedRoot, join(managedRoot, 'unlisted'), join(worktree, 'sub'), join(worktree, '..', '..', 'outside'), join(worktree, 'out-link'), join(root, 'missing'), outside]) {
        await expect(worktreeOf(projectOf(checkout), worktreesRoot, 'p-a', folder, run), folder).rejects.toMatchObject({ status: 403 });
      }
      await expect(worktreeOf(projectOf(checkout), absent, 'p-a', worktree, run)).rejects.toMatchObject({ status: 403 });
    });

    test('refuses a relative folder, a project git cannot list, and an unknown project', async () => {
      const { checkout, worktree, run, worktreesRoot } = layout();
      const failing: RunCommand = async () => ({ code: 128, output: 'fatal: not a git repository' });
      await expect(worktreeOf(projectOf(checkout), worktreesRoot, 'p-a', 'wt', run)).rejects.toMatchObject({ status: 400 });
      await expect(worktreeOf(projectOf(checkout), worktreesRoot, 'p-a', worktree, failing)).rejects.toMatchObject({ status: 403 });
      await expect(worktreeOf(projectOf(checkout), worktreesRoot, 'p-x', worktree, run)).rejects.toMatchObject({ status: 404 });
    });
  });
});

describe('previews', () => {
  /** Each container's labels as Docker reports them. */
  const LABELS: Record<string, Record<string, string>> = {
    aaaaaaaaaaaa: { 'relay.preview': 'true', 'relay.preview.project': 'p-a' },
    bbbbbbbbbbbb: { 'relay.preview': 'true', 'relay.preview.project': 'p-b' },
    cccccccccccc: { 'com.docker.compose.service': 'relay' },
  };

  test("preview exec runs only in a container Docker labels as the calling project's own preview", async () => {
    const docker = scriptedDocker((args) => {
      if (args[0] === 'inspect') {
        const labels = LABELS[args.at(-1) ?? ''];
        return labels ? JSON.stringify(labels) : { code: 1, output: 'No such object' };
      }
      return { code: 0, output: `ran in ${args[1]}` };
    });
    const previews = new Previews({ run: docker.run, projectPath: () => '/work/p-a', worktreesRoot: () => '/relay/worktrees', host: '127.0.0.1' });

    expect(await previews.exec('p-a', 'aaaaaaaaaaaa', 'ls')).toEqual({ exitCode: 0, output: 'ran in aaaaaaaaaaaa' });
    await expect(previews.exec('p-a', 'bbbbbbbbbbbb', 'ls')).rejects.toMatchObject({ status: 403 });
    await expect(previews.exec('p-a', 'cccccccccccc', 'ls')).rejects.toMatchObject({ status: 403 });
    await expect(previews.exec('p-a', 'dddddddddddd', 'ls')).rejects.toMatchObject({ status: 404 });
    await expect(previews.exec('p-a', 'relay; rm -rf /', 'ls')).rejects.toMatchObject({ status: 400 });

    expect(docker.calls.filter((call) => call.startsWith('docker exec'))).toEqual(['docker exec aaaaaaaaaaaa sh -c ls']);
  });

  type Override = { services: Record<string, { labels: Record<string, string> }> };

  /** A scripted Docker for a recipe: `config --services` lists `services`, `up` keeps the labels override it was handed (and the files it ran) and `ps` lists `rows`. */
  function composeDocker(services: () => string[], rows: () => string[] = () => []) {
    const seen: { up?: Override; files?: string[] } = {};
    const docker = scriptedDocker((args) => {
      if (args.includes('config')) return services().join('\n') + '\n';
      if (args.includes('up')) {
        seen.files = args.flatMap((arg, at) => (args[at - 1] === '-f' ? [arg] : []));
        const override = seen.files[1];
        if (override !== undefined) seen.up = JSON.parse(readFileSync(override, 'utf8')) as Override;
      }
      if (args[0] === 'ps') return rows().join('\n');
      return '';
    });
    return { docker, seen };
  }

  test("a recipe with out-of-repo mounts, cap_add and security_opt starts unmodified despite Compose warnings, its services labelled as this project's preview", async () => {
    const checkout = scratch();
    // The recipe is handed to Compose as written; nothing in it is vetted or rewritten
    writeFileSync(join(checkout, 'compose.yml'), 'services:\n  web:\n    image: nginx\n    cap_add: [NET_ADMIN]\n    security_opt: ["no-new-privileges:true"]\n    volumes: ["/home/relay/.tiktok-native:/native"]\n');
    // Compose's stderr warnings arrive in the same output as the service list and are not services
    const warnings = ['time="2026-12-13T01:30:42Z" level=warning msg="/checkout/compose.yml: the attribute `version` is obsolete, it will be ignored, please remove it to avoid potential confusion"', 'WARN[0000] The "FOO" variable is not set. Defaulting to a blank string.'];
    const { docker, seen } = composeDocker(() => [...warnings, 'web', 'worker']);
    const previews = new Previews({ run: docker.run, projectPath: () => checkout, worktreesRoot: () => '/relay/worktrees', host: '127.0.0.1' });

    await previews.start('p-a', { composeFile: 'compose.yml' });

    expect(seen.files?.[0]).toBe(join(checkout, 'compose.yml'));
    const labels = { 'relay.preview': 'true', 'relay.preview.project': 'p-a', 'relay.preview.primary': '' };
    expect(seen.up).toEqual({ services: { web: { labels }, worker: { labels } } });
  });

  test('a recipe with no services is started with no labels override', async () => {
    const checkout = scratch();
    writeFileSync(join(checkout, 'compose.yml'), 'services: {}\n');
    const { docker, seen } = composeDocker(() => []);
    const previews = new Previews({ run: docker.run, projectPath: () => checkout, worktreesRoot: () => '/relay/worktrees', host: 'h' });

    await previews.start('p-a', { composeFile: 'compose.yml' });

    expect(seen.files).toEqual([join(checkout, 'compose.yml')]);
  });

  test('a compose file outside the checkout is refused before Compose runs', async () => {
    const checkout = scratch();
    const { docker } = composeDocker(() => ['web']);
    const previews = new Previews({ run: docker.run, projectPath: () => checkout, worktreesRoot: () => '/relay/worktrees', host: 'h' });

    for (const composeFile of ['../compose.yml', '/etc/compose.yml']) {
      await expect(previews.start('p-a', { composeFile }), composeFile).rejects.toMatchObject({ status: 400 });
    }
    expect(docker.calls).toEqual([]);
  });

  const row = (service: string, port: number, labels: { project?: string; primary?: string } = {}) =>
    JSON.stringify({ id: `${service}-id`, state: 'running', status: 'Up', ports: `0.0.0.0:${port}->80/tcp`, service, preview: 'true', project: labels.project ?? 'p-a', primary: labels.primary ?? '' });

  test('a primary service is validated and labelled on every container, and its published port is the preview address across restarts', async () => {
    const checkout = scratch();
    writeFileSync(join(checkout, 'compose.yml'), 'services: {}\n');
    let primary = 'api';
    const { docker, seen } = composeDocker(
      () => ['web', 'api'],
      () => [row('web', 3000, { primary }), row('api', 8080, { primary })],
    );
    const previews = new Previews({ run: docker.run, projectPath: () => checkout, worktreesRoot: () => '/relay/worktrees', host: 'h' });

    await expect(previews.start('p-a', { composeFile: 'compose.yml', primaryService: 'toString' })).rejects.toMatchObject({ status: 400 });
    await expect(previews.start('p-a', { composeFile: 'compose.yml', primaryService: 'a b' })).rejects.toMatchObject({ status: 400 });
    await expect(previews.start('p-a', { composeFile: 'compose.yml', primaryService: 'cache' })).rejects.toMatchObject({ status: 400, message: 'The recipe has no service cache' });
    expect(seen.up).toBeUndefined();

    const started = await previews.start('p-a', { composeFile: 'compose.yml', primaryService: 'api' });
    expect(Object.values(seen.up?.services ?? {}).map((service) => service.labels['relay.preview.primary'])).toEqual(['api', 'api']);
    expect(started.upstream).toBe('http://h:8080');

    // no label: the `web` service, as before
    primary = '';
    expect((await previews.status('p-a')).upstream).toBe('http://h:3000');
  });

  test('a rebuild forces every container to be recreated; a plain start does not', async () => {
    const checkout = scratch();
    writeFileSync(join(checkout, 'compose.yml'), 'services: {}\n');
    const { docker } = composeDocker(() => ['web']);
    const previews = new Previews({ run: docker.run, projectPath: () => checkout, worktreesRoot: () => '/relay/worktrees', host: 'h' });
    const ups = () => docker.calls.filter((call) => call.includes(' up ')).map((call) => call.replace(/ -f \S+/g, ''));

    await previews.start('p-a', { composeFile: 'compose.yml' });
    await previews.start('p-a', { composeFile: 'compose.yml', rebuild: true });

    expect(ups()).toEqual(['docker compose -p relay-preview-p-a up -d --build', 'docker compose -p relay-preview-p-a up -d --build --force-recreate']);
    await expect(previews.start('p-a', { composeFile: 'compose.yml', rebuild: 'yes' })).rejects.toMatchObject({ status: 400 });
  });

  test('restart-service restarts one service, only when Docker labels it as this project\'s preview', async () => {
    const { docker } = composeDocker(() => [], () => [row('web', 3000), row('db', 5432, { project: 'p-b' }), JSON.stringify({ id: 'x', state: 'running', status: 'Up', ports: '', service: 'relay' })]);
    const previews = new Previews({ run: docker.run, projectPath: () => '/work/p-a', worktreesRoot: () => '/relay/worktrees', host: 'h' });

    expect((await previews.restartService('p-a', 'web')).state).toBe('running');
    expect(docker.calls.filter((call) => call.includes(' restart '))).toEqual(['docker compose -p relay-preview-p-a restart web']);

    await expect(previews.restartService('p-a', 'db')).rejects.toMatchObject({ status: 403 });
    await expect(previews.restartService('p-a', 'relay')).rejects.toMatchObject({ status: 403 });
    await expect(previews.restartService('p-a', 'cache')).rejects.toMatchObject({ status: 404 });
    await expect(previews.restartService('p-a', '--all')).rejects.toMatchObject({ status: 400 });
    expect(docker.calls.filter((call) => call.includes(' restart '))).toHaveLength(1);
  });

  test('a managed worktree runs its own recipe; a forged registration outside the managed root is refused', async () => {
    const root = scratch();
    const checkout = join(root, 'main');
    const managedRoot = join(root, 'managed');
    const worktree = join(managedRoot, 'wt');
    const forged = join(root, 'forged');
    for (const dir of [checkout, worktree, forged]) mkdirSync(dir, { recursive: true });
    for (const dir of [worktree, forged]) writeFileSync(join(dir, 'compose.yml'), 'services: {}\n');
    const { docker, seen } = composeDocker(() => ['web']);
    const run: typeof docker.run = (cmd, args, ms) =>
      cmd === 'git' ? Promise.resolve({ code: 0, output: `worktree ${checkout}\n\nworktree ${worktree}\n\nworktree ${forged}\n\nworktree /\n` }) : docker.run(cmd, args, ms);
    const previews = new Previews({ run, projectPath: () => checkout, worktreesRoot: () => managedRoot, host: 'h' });

    await previews.start('p-a', { composeFile: 'compose.yml', folder: worktree });
    expect(seen.files?.[0]).toBe(join(worktree, 'compose.yml'));

    delete seen.files;
    for (const folder of [forged, '/', join(root, 'other')]) {
      await expect(previews.start('p-a', { composeFile: 'compose.yml', folder }), folder).rejects.toMatchObject({ status: 403, message: expect.stringContaining('not a worktree') });
    }
    expect(seen.files).toBeUndefined();
  });

  test("a workspace slot is checked against its owning project, and a malformed slot or another slot's container is refused", async () => {
    const slot = 'p-a:0efb884a-2222-4333-8444-555555555555';
    const asked: string[] = [];
    const docker = scriptedDocker((args) => (args[0] === 'inspect' ? JSON.stringify(LABELS[args.at(-1) ?? '']) : ''));
    const previews = new Previews({ run: docker.run, projectPath: (id) => (asked.push(id), '/work/p-a'), worktreesRoot: () => '/relay/worktrees', host: 'h' });

    await previews.stop(slot);
    expect(docker.calls[0]).toBe('docker compose -p relay-preview-p-a-0efb884a-2222-4333-8444-555555555555 down');
    await expect(previews.exec(slot, 'aaaaaaaaaaaa', 'ls')).rejects.toMatchObject({ status: 403 });
    expect(new Set(asked)).toEqual(new Set(['p-a']));

    const ran = docker.calls.length;
    for (const bad of ['p-a:', 'p-a:x', `${slot}:x`, `../p-a${slot.slice(3)}`, slot.slice(3)]) {
      await expect(previews.stop(bad), bad).rejects.toMatchObject({ status: 400 });
    }
    expect(docker.calls).toHaveLength(ran);
  });
});
