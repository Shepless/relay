import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { detectCompanionCandidates } from './detect-companions';

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

/** A repository folder holding `files` (path to text), each with a parent folder made. */
function repoWith(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), 'relay-companions-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const COMPOSE = `# the app, its updater, a pinned signer and a cache
name: tiktok
services:
  app:
    build: .
    image: ghcr.io/acme/tiktok:\${TAG:-latest}
    ports:
      - "8080:8080"
    depends_on: [redis]
  updater:
    build:
      context: ./updater
      dockerfile: Dockerfile.prod
      target: runtime
      platforms:
        - linux/amd64
        - linux/arm64
    image: ghcr.io/acme/tiktok-updater
  signer:
    build: ./signer
    image: ghcr.io/acme/native-signer:46.2.3
    command: >
      sh -c "echo one
        && echo two"
  redis:
    image: redis:7-alpine
`;
const BUILD_FILES = { Dockerfile: 'FROM node', 'updater/Dockerfile.prod': 'FROM node', 'signer/Dockerfile': 'FROM scratch' };
const PRIMARY = { image: 'acme/tiktok' };

test('a multi-service Compose file suggests each service that builds (one platform each), skipping the primary and an image-only service', () => {
  const dir = repoWith({ 'compose.yml': COMPOSE, ...BUILD_FILES });
  expect(detectCompanionCandidates(dir, PRIMARY)).toEqual([
    {
      id: 'updater', label: 'updater', image: 'acme/tiktok-updater', dockerfile: 'updater/Dockerfile.prod', context: 'updater', target: 'runtime',
      platforms: ['linux/amd64'], tagMode: 'release', publishPolicy: 'on_change', watchPaths: ['updater/**'], source: 'compose.yml (service: updater)',
    },
    {
      id: 'signer', label: 'signer', image: 'acme/native-signer', dockerfile: 'signer/Dockerfile', context: 'signer',
      tagMode: 'fixed', fixedTag: '46.2.3', publishPolicy: 'if_missing', source: 'compose.yml (service: signer)',
    },
  ]);
});

test('a service with long-syntax volumes and ports does not hide the services after it, and an interpolated tag default is no tag', () => {
  const compose = [
    'services:', '  app:', '    build: .', '    ports:', '      - target: 80', '        published: 8080', '    volumes:', '      - type: bind',
    '        source: ./data', '        target: /data', '  updater:', '    build: ./updater', '    image: ghcr.io/acme/updater:${TAG:-latest}', '  last:', '    build: ./last', '',
  ].join('\n');
  const dir = repoWith({ 'compose.yml': compose, Dockerfile: 'FROM node', 'updater/Dockerfile': 'FROM node', 'last/Dockerfile': 'FROM node' });
  expect(detectCompanionCandidates(dir, PRIMARY)).toMatchObject([{ id: 'updater', image: 'acme/updater', tagMode: 'release' }, { id: 'last', image: 'acme/last' }]);
});

test('the primary is known by its build or by its image, however its service is named', () => {
  const compose = 'services:\n  web:\n    build:\n      context: .\n      dockerfile: deploy/Dockerfile\n  api:\n    build: ./api\n    image: acme/tiktok\n';
  const dir = repoWith({ 'docker-compose.yaml': compose, 'deploy/Dockerfile': 'FROM node', 'api/Dockerfile': 'FROM node' });
  expect(detectCompanionCandidates(dir, { image: 'acme/tiktok', dockerfile: 'deploy/Dockerfile', context: '.' })).toEqual([]);
});

test('a service that names no image goes beside the primary, and a service whose files are missing is left out', () => {
  const dir = repoWith({ 'compose.yaml': 'services:\n  worker:\n    build: ./worker\n  ghost:\n    build: ./ghost\n', 'worker/Dockerfile': 'FROM node' });
  expect(detectCompanionCandidates(dir, PRIMARY)).toMatchObject([{ id: 'worker', image: 'acme/worker', watchPaths: ['worker/**'] }]);
  expect(detectCompanionCandidates(dir, { image: 'tiktok' })).toMatchObject([{ image: 'tiktok-worker' }]);
});

test('a build context that climbs out of the repository or is a link out of it is never suggested', () => {
  const outside = mkdtempSync(join(tmpdir(), 'relay-outside-'));
  cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'Dockerfile'), 'FROM node');
  const dir = repoWith({ 'compose.yml': 'services:\n  up:\n    build: ../elsewhere\n  linked:\n    build: ./linked\n  abs:\n    build: /etc\n  remote:\n    build: https://example.com/x.git\n' });
  symlinkSync(outside, join(dir, 'linked'));
  expect(detectCompanionCandidates(dir, PRIMARY)).toEqual([]);
});

test('a Compose file over 64 KB or a link out of the repository is not read, and the secondary Dockerfiles are searched instead', () => {
  const big = `services:\n  big:\n    build: ./big\n${'#'.repeat(64 * 1024)}\n`;
  const dir = repoWith({ 'compose.yml': big, 'big/Dockerfile': 'FROM node', 'updater/Dockerfile': 'FROM node' });
  expect(detectCompanionCandidates(dir, PRIMARY).map((found) => found.source)).toEqual(['big/Dockerfile', 'updater/Dockerfile']);
});

test('without Compose, a root Dockerfile.<name> and each folder\'s Dockerfile are suggested, never the primary\'s or an ignored folder', () => {
  const dir = repoWith({
    Dockerfile: 'FROM node', 'Dockerfile.worker': 'FROM node', 'updater/Dockerfile': 'FROM node', 'node_modules/x/Dockerfile': 'FROM node', '.hidden/Dockerfile': 'FROM node',
    'docs/readme.md': '',
  });
  expect(detectCompanionCandidates(dir, PRIMARY)).toEqual([
    { id: 'worker', label: 'worker', image: 'acme/worker', dockerfile: 'Dockerfile.worker', context: '.', tagMode: 'release', publishPolicy: 'on_change', watchPaths: ['**'], source: 'Dockerfile.worker' },
    { id: 'updater', label: 'updater', image: 'acme/updater', dockerfile: 'updater/Dockerfile', context: 'updater', tagMode: 'release', publishPolicy: 'on_change', watchPaths: ['updater/**'], source: 'updater/Dockerfile' },
  ]);
});

test('a repository with nothing to suggest, or none at all, suggests nothing', () => {
  expect(detectCompanionCandidates(repoWith({ Dockerfile: 'FROM node' }), PRIMARY)).toEqual([]);
  expect(detectCompanionCandidates(join(tmpdir(), 'relay-no-such-repo'), PRIMARY)).toEqual([]);
});

test('a trailing slash on a build context is dropped from the context and its watch path, and an interpolated image name falls back to a sibling', () => {
  const compose = 'services:\n  app:\n    build: ./\n  updater:\n    build: ./updater/\n    image: ghcr.io/acme/${NAME}:${TAG:-latest}\n';
  const dir = repoWith({ 'compose.yml': compose, Dockerfile: 'FROM node', 'updater/Dockerfile': 'FROM node' });
  expect(detectCompanionCandidates(dir, PRIMARY)).toMatchObject([{ id: 'updater', image: 'acme/updater', context: 'updater', dockerfile: 'updater/Dockerfile', tagMode: 'release', watchPaths: ['updater/**'] }]);
});
