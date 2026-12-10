import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { sh, tempRepo } from '../git/fixture';
import { detectReleaseRecipe, normalizeImage, normalizeRegistry } from './detect';

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

function repo(): string {
  const made = tempRepo();
  cleanups.push(made.cleanup);
  return made.repo;
}

const REGISTRY = { RELAY_REGISTRY: 'http://10.99.0.1:5000/' };

test('detectReleaseRecipe walks its precedence: release.json, relay.registry, RELAY_REGISTRY + Dockerfile, scripts, tags, none', async () => {
  const dir = repo();
  expect(await detectReleaseRecipe(dir, {})).toEqual({ kind: 'none' });
  expect(await detectReleaseRecipe(dir, REGISTRY)).toEqual({ kind: 'none' });

  sh(dir, 'tag', 'v1.2.3');
  expect(await detectReleaseRecipe(dir, {})).toEqual({ kind: 'tag' });

  writeFileSync(join(dir, 'Makefile'), 'build:\n\techo\nrelease:\n\techo\n');
  expect(await detectReleaseRecipe(dir, {})).toEqual({ kind: 'command', command: 'make release' });
  mkdirSync(join(dir, 'scripts'));
  writeFileSync(join(dir, 'scripts', 'release.sh'), '#!/bin/sh\n');
  expect(await detectReleaseRecipe(dir, {})).toEqual({ kind: 'command', command: './scripts/release.sh' });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@team/My App', scripts: { release: 'x' } }));
  expect(await detectReleaseRecipe(dir, {})).toEqual({ kind: 'command', command: 'npm run release' });

  // A Dockerfile needs RELAY_REGISTRY to count; the image is named from the package.
  writeFileSync(join(dir, 'Dockerfile'), 'FROM scratch\n');
  expect(await detectReleaseRecipe(dir, {})).toEqual({ kind: 'command', command: 'npm run release' });
  expect(await detectReleaseRecipe(dir, REGISTRY)).toEqual({ kind: 'registry', registry: '10.99.0.1:5000', image: 'my-app', dockerfile: 'Dockerfile' });
  expect(await detectReleaseRecipe(dir, { ...REGISTRY, RELAY_REGISTRY_NAMESPACE: 'Team' }))
    .toEqual({ kind: 'registry', registry: '10.99.0.1:5000', image: 'team/my-app', dockerfile: 'Dockerfile' });

  // package.json relay.registry, falling back to RELAY_REGISTRY for the host; one without any host is passed over.
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', relay: { registry: { image: 'team/api', context: 'api' } } }));
  expect(await detectReleaseRecipe(dir, {})).toEqual({ kind: 'command', command: './scripts/release.sh' });
  expect(await detectReleaseRecipe(dir, REGISTRY)).toEqual({ kind: 'registry', registry: '10.99.0.1:5000', image: 'team/api', context: 'api' });

  // .relay/release.json wins over everything: a registry config (with or without kind/registry), or a whole recipe.
  mkdirSync(join(dir, '.relay'));
  writeFileSync(join(dir, '.relay', 'release.json'), JSON.stringify({ registry: 'reg.local:5000', image: 'team/web', dockerfile: 'web/Dockerfile' }));
  expect(await detectReleaseRecipe(dir, REGISTRY)).toEqual({ kind: 'registry', registry: 'reg.local:5000', image: 'team/web', dockerfile: 'web/Dockerfile' });
  writeFileSync(join(dir, '.relay', 'release.json'), JSON.stringify({ kind: 'registry', image: 'team/web', context: 'web' }));
  expect(await detectReleaseRecipe(dir, REGISTRY)).toEqual({ kind: 'registry', registry: '10.99.0.1:5000', image: 'team/web', context: 'web' });
  writeFileSync(join(dir, '.relay', 'release.json'), JSON.stringify({ kind: 'command', command: 'just ship' }));
  expect(await detectReleaseRecipe(dir, REGISTRY)).toEqual({ kind: 'command', command: 'just ship' });

  // A release.json leading outside the repository, or with a bad image, is passed over.
  writeFileSync(join(dir, '.relay', 'release.json'), JSON.stringify({ image: 'team/web', dockerfile: '../Dockerfile' }));
  expect(await detectReleaseRecipe(dir, REGISTRY)).toEqual({ kind: 'registry', registry: '10.99.0.1:5000', image: 'team/api', context: 'api' });
  writeFileSync(join(dir, '.relay', 'release.json'), JSON.stringify({ image: 'Team/Web:latest' }));
  expect(await detectReleaseRecipe(dir, REGISTRY)).toEqual({ kind: 'registry', registry: '10.99.0.1:5000', image: 'team/api', context: 'api' });
  rmSync(join(dir, '.relay'), { recursive: true });
});

test('normalizeRegistry and normalizeImage take a host[:port] and a repository path and refuse the rest', () => {
  expect(normalizeRegistry(' https://reg.example.com:5000/ ')).toBe('reg.example.com:5000');
  expect(() => normalizeRegistry('reg.example.com/team')).toThrow('host[:port]');
  expect(() => normalizeRegistry('reg example')).toThrow('host[:port]');
  expect(() => normalizeRegistry('')).toThrow('host[:port]');
  expect(normalizeImage('/team/app/')).toBe('team/app');
  for (const bad of ['team/app:latest', 'team/app@sha256:abc', 'Team/App', 'team app', '']) expect(() => normalizeImage(bad), bad).toThrow('repository path');
});
