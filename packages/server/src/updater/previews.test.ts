import { readFileSync, writeFileSync } from 'node:fs';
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
  const previews = new Previews({ run: docker.run, projectPath: () => '/work/p-a', host: '127.0.0.1' });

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
  const web = (volumes: object[]) => ({ services: { web: { image: 'nginx', volumes, labels: { 'relay.preview.project': 'other' } } } });
  let recipe: object = web([{ type: 'bind', source: '/var/run/docker.sock', target: '/var/run/docker.sock' }]);
  const seen: { started?: undefined | { services: Record<string, { labels: Record<string, string> }> } } = {};
  const docker = scriptedDocker((args) => {
    if (args.includes('config')) return JSON.stringify(recipe);
    if (args.includes('up')) seen.started = JSON.parse(readFileSync(args[args.indexOf('-f') + 1] ?? '', 'utf8')) as typeof seen.started;
    return '';
  });
  const previews = new Previews({ run: docker.run, projectPath: () => checkout, host: '127.0.0.1' });

  await expect(previews.start('p-a', 'compose.yml')).rejects.toMatchObject({ status: 403, message: expect.stringContaining('/var/run/docker.sock') });
  expect(docker.calls.some((call) => call.includes(' up '))).toBe(false);

  recipe = web([{ type: 'bind', source: join(checkout, 'site'), target: '/usr/share/nginx/html' }]);
  await previews.start('p-a', 'compose.yml');
  // what starts is the vetted recipe, labelled as this project's preview whatever labels it set itself
  expect(seen.started?.services['web']?.labels).toEqual({ 'relay.preview': 'true', 'relay.preview.project': 'p-a' });
});
