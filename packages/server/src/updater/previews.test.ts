import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { scratch, scriptedDocker } from './fixture';
import { Previews } from './previews';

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

test("a preview recipe that reaches outside its checkout is refused before Compose starts it", async () => {
  const checkout = scratch();
  writeFileSync(join(checkout, 'compose.yml'), 'services: {}\n');
  const web = (volumes: object[]) => ({ services: { web: { image: 'nginx', volumes, labels: { 'relay.preview.project': 'other', 'relay.preview.primary': 'db' } } } });
  let recipe: object = web([{ type: 'bind', source: '/var/run/docker.sock', target: '/var/run/docker.sock' }]);
  const seen: { started?: undefined | { services: Record<string, { labels: Record<string, string> }> } } = {};
  const docker = scriptedDocker((args) => {
    if (args.includes('config')) return JSON.stringify(recipe);
    if (args.includes('up')) seen.started = JSON.parse(readFileSync(args[args.indexOf('-f') + 1] ?? '', 'utf8')) as typeof seen.started;
    return '';
  });
  const previews = new Previews({ run: docker.run, projectPath: () => checkout, worktreesRoot: () => '/relay/worktrees', host: '127.0.0.1' });

  await expect(previews.start('p-a', { composeFile: 'compose.yml' })).rejects.toMatchObject({ status: 403, message: expect.stringContaining('/var/run/docker.sock') });
  expect(docker.calls.some((call) => call.includes(' up '))).toBe(false);

  recipe = web([{ type: 'bind', source: join(checkout, 'site'), target: '/usr/share/nginx/html' }]);
  await previews.start('p-a', { composeFile: 'compose.yml' });
  // what starts is the vetted recipe, labelled as this project's preview whatever labels it set itself
  expect(seen.started?.services['web']?.labels).toEqual({ 'relay.preview': 'true', 'relay.preview.project': 'p-a', 'relay.preview.primary': '' });
});

type Composed = { services: Record<string, { labels: Record<string, string> }> };

/** A scripted Docker for a recipe: `config` answers it, `up` keeps the vetted file it was handed and `ps` lists `rows`. */
function composeDocker(recipe: () => object, rows: () => string[] = () => []) {
  const seen: { up?: Composed } = {};
  const docker = scriptedDocker((args) => {
    if (args.includes('config')) return JSON.stringify(recipe());
    if (args.includes('up')) seen.up = JSON.parse(readFileSync(args[args.indexOf('-f') + 1] ?? '', 'utf8')) as Composed;
    if (args[0] === 'ps') return rows().join('\n');
    return '';
  });
  return { docker, seen };
}

const row = (service: string, port: number, labels: { project?: string; primary?: string } = {}) =>
  JSON.stringify({ id: `${service}-id`, state: 'running', status: 'Up', ports: `0.0.0.0:${port}->80/tcp`, service, preview: 'true', project: labels.project ?? 'p-a', primary: labels.primary ?? '' });

test('a primary service is validated and labelled on every container, and its published port is the preview address across restarts', async () => {
  const checkout = scratch();
  writeFileSync(join(checkout, 'compose.yml'), 'services: {}\n');
  let primary = 'api';
  const { docker, seen } = composeDocker(
    () => ({ services: { web: { image: 'nginx' }, api: { image: 'api' } } }),
    () => [row('web', 3000, { primary }), row('api', 8080, { primary })],
  );
  const previews = new Previews({ run: docker.run, projectPath: () => checkout, worktreesRoot: () => '/relay/worktrees', host: 'h' });

  await expect(previews.start('p-a', { composeFile: 'compose.yml', primaryService: 'toString' })).rejects.toMatchObject({ status: 400 });
  await expect(previews.start('p-a', { composeFile: 'compose.yml', primaryService: 'a b' })).rejects.toMatchObject({ status: 400 });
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
  const { docker } = composeDocker(() => ({ services: { web: { image: 'nginx' } } }));
  const previews = new Previews({ run: docker.run, projectPath: () => checkout, worktreesRoot: () => '/relay/worktrees', host: 'h' });
  const ups = () => docker.calls.filter((call) => call.includes(' up ')).map((call) => call.replace(/ -f \S+/, ''));

  await previews.start('p-a', { composeFile: 'compose.yml' });
  await previews.start('p-a', { composeFile: 'compose.yml', rebuild: true });

  expect(ups()).toEqual(['docker compose -p relay-preview-p-a up -d --build', 'docker compose -p relay-preview-p-a up -d --build --force-recreate']);
  await expect(previews.start('p-a', { composeFile: 'compose.yml', rebuild: 'yes' })).rejects.toMatchObject({ status: 400 });
});

test('restart-service restarts one service, only when Docker labels it as this project\'s preview', async () => {
  const { docker } = composeDocker(() => ({}), () => [row('web', 3000), row('db', 5432, { project: 'p-b' }), JSON.stringify({ id: 'x', state: 'running', status: 'Up', ports: '', service: 'relay' })]);
  const previews = new Previews({ run: docker.run, projectPath: () => '/work/p-a', worktreesRoot: () => '/relay/worktrees', host: 'h' });

  expect((await previews.restartService('p-a', 'web')).state).toBe('running');
  expect(docker.calls.filter((call) => call.includes(' restart '))).toEqual(['docker compose -p relay-preview-p-a restart web']);

  await expect(previews.restartService('p-a', 'db')).rejects.toMatchObject({ status: 403 });
  await expect(previews.restartService('p-a', 'relay')).rejects.toMatchObject({ status: 403 });
  await expect(previews.restartService('p-a', 'cache')).rejects.toMatchObject({ status: 404 });
  await expect(previews.restartService('p-a', '--all')).rejects.toMatchObject({ status: 400 });
  expect(docker.calls.filter((call) => call.includes(' restart '))).toHaveLength(1);
});

test('a managed worktree runs its own recipe, vetted against the worktree; a forged registration outside the managed root is refused', async () => {
  const root = scratch();
  const checkout = join(root, 'main');
  const managedRoot = join(root, 'managed');
  const worktree = join(managedRoot, 'wt');
  const forged = join(root, 'forged');
  for (const dir of [join(checkout, 'site'), join(worktree, 'site'), forged]) mkdirSync(dir, { recursive: true });
  for (const dir of [worktree, forged]) writeFileSync(join(dir, 'compose.yml'), 'services: {}\n');
  const bind = (source: string) => ({ services: { web: { image: 'nginx', volumes: [{ type: 'bind', source, target: '/site' }] } } });
  let recipe: object = bind(join(checkout, 'site'));
  const { docker, seen } = composeDocker(() => recipe);
  const run: typeof docker.run = (cmd, args, ms) =>
    cmd === 'git' ? Promise.resolve({ code: 0, output: `worktree ${checkout}\n\nworktree ${worktree}\n\nworktree ${forged}\n\nworktree /\n` }) : docker.run(cmd, args, ms);
  const previews = new Previews({ run, projectPath: () => checkout, worktreesRoot: () => managedRoot, host: 'h' });

  await expect(previews.start('p-a', { composeFile: 'compose.yml', folder: worktree })).rejects.toMatchObject({ status: 403, message: expect.stringContaining('mounts') });
  expect(seen.up).toBeUndefined();

  recipe = bind(join(worktree, 'site'));
  await previews.start('p-a', { composeFile: 'compose.yml', folder: worktree });
  expect(seen.up?.services['web']).toBeDefined();

  delete seen.up;
  for (const folder of [forged, '/', join(root, 'other')]) {
    await expect(previews.start('p-a', { composeFile: 'compose.yml', folder }), folder).rejects.toMatchObject({ status: 403, message: expect.stringContaining('not a worktree') });
  }
  expect(seen.up).toBeUndefined();
});
