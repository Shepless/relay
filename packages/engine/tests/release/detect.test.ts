import { normalizeImage, normalizeRegistry } from '@relay-v3/contract';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { commit, sh, tempRepo } from '../_helpers/git';
import { addSlice, testProject } from '../_helpers/pipeline';
import { detectPackageManager, detectReleaseRecipe } from '../../src/release/detect';
import { detectCompanionCandidates } from '../../src/release/detect-companions';
import { dockerfileSources } from '../../src/release/dockerfile-sources';
import { computeNextVersion, ensureVersionFree, suggestedVersions } from '../../src/release/version';

describe('detect', () => {
const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

function repo(): string {
  const made = tempRepo();
  cleanups.push(made.cleanup);
  return made.repo;
}

const REGISTRY = { RELAY_REGISTRY: 'http://localhost:5000/' };

test('detectReleaseRecipe walks its precedence: release.json, relay.registry, RELAY_REGISTRY + Dockerfile, scripts, tags, none', async () => {
  const dir = repo();
  expect(await detectReleaseRecipe(dir, {}, true)).toEqual({ kind: 'none' });
  expect(await detectReleaseRecipe(dir, REGISTRY, true)).toEqual({ kind: 'none' });

  sh(dir, 'tag', 'v1.2.3');
  for (let i = 0; i < 60; i += 1) sh(dir, 'tag', `zz-deploy-${i}`); // other tags never crowd the version tag out
  expect(await detectReleaseRecipe(dir, {}, true)).toEqual({ kind: 'tag' });

  writeFileSync(join(dir, 'Makefile'), 'build:\n\techo\nrelease:\n\techo\n');
  expect(await detectReleaseRecipe(dir, {}, true)).toEqual({ kind: 'command', command: 'make release' });
  mkdirSync(join(dir, 'scripts'));
  writeFileSync(join(dir, 'scripts', 'release.sh'), '#!/bin/sh\n');
  expect(await detectReleaseRecipe(dir, {}, true)).toEqual({ kind: 'command', command: './scripts/release.sh' });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@team/My App', scripts: { release: 'x' } }));
  expect(await detectReleaseRecipe(dir, {}, true)).toEqual({ kind: 'command', command: 'npm run release' });

  // A Dockerfile needs RELAY_REGISTRY to count; the image is named from the package.
  writeFileSync(join(dir, 'Dockerfile'), 'FROM scratch\n');
  expect(await detectReleaseRecipe(dir, {}, true)).toEqual({ kind: 'command', command: 'npm run release' });
  expect(await detectReleaseRecipe(dir, REGISTRY, true)).toEqual({ kind: 'registry', registry: 'localhost:5000', image: 'my-app', dockerfile: 'Dockerfile' });
  expect(await detectReleaseRecipe(dir, { ...REGISTRY, RELAY_REGISTRY_NAMESPACE: 'Team' }, true))
    .toEqual({ kind: 'registry', registry: 'localhost:5000', image: 'team/my-app', dockerfile: 'Dockerfile' });

  // package.json relay.registry, falling back to RELAY_REGISTRY for the host; one without any host is passed over.
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', relay: { registry: { image: 'team/api', context: 'api' } } }));
  expect(await detectReleaseRecipe(dir, {}, true)).toEqual({ kind: 'command', command: './scripts/release.sh' });
  expect(await detectReleaseRecipe(dir, REGISTRY, true)).toEqual({ kind: 'registry', registry: 'localhost:5000', image: 'team/api', context: 'api' });

  // .relay/release.json wins over everything: a registry config (with or without kind/registry), or a whole recipe.
  mkdirSync(join(dir, '.relay'));
  writeFileSync(join(dir, '.relay', 'release.json'), JSON.stringify({ registry: 'reg.local:5000', image: 'team/web', dockerfile: 'web/Dockerfile' }));
  expect(await detectReleaseRecipe(dir, REGISTRY, true)).toEqual({ kind: 'registry', registry: 'reg.local:5000', image: 'team/web', dockerfile: 'web/Dockerfile' });
  writeFileSync(join(dir, '.relay', 'release.json'), JSON.stringify({ kind: 'registry', image: 'team/web', context: 'web' }));
  expect(await detectReleaseRecipe(dir, REGISTRY, true)).toEqual({ kind: 'registry', registry: 'localhost:5000', image: 'team/web', context: 'web' });
  writeFileSync(join(dir, '.relay', 'release.json'), JSON.stringify({ kind: 'command', command: 'just ship' }));
  expect(await detectReleaseRecipe(dir, REGISTRY, true)).toEqual({ kind: 'command', command: 'just ship' });

  // A release.json leading outside the repository, or with a bad image, is passed over.
  writeFileSync(join(dir, '.relay', 'release.json'), JSON.stringify({ image: 'team/web', dockerfile: '../Dockerfile' }));
  expect(await detectReleaseRecipe(dir, REGISTRY, true)).toEqual({ kind: 'registry', registry: 'localhost:5000', image: 'team/api', context: 'api' });
  writeFileSync(join(dir, '.relay', 'release.json'), JSON.stringify({ image: 'Team/Web:latest' }));
  expect(await detectReleaseRecipe(dir, REGISTRY, true)).toEqual({ kind: 'registry', registry: 'localhost:5000', image: 'team/api', context: 'api' });
  // Unless the owner keeps the legacy files, release.json is as if it were not there.
  writeFileSync(join(dir, '.relay', 'release.json'), JSON.stringify({ kind: 'command', command: 'just ship' }));
  expect(await detectReleaseRecipe(dir, REGISTRY, false)).toEqual({ kind: 'registry', registry: 'localhost:5000', image: 'team/api', context: 'api' });
  rmSync(join(dir, '.relay'), { recursive: true });
});

test('normalizeRegistry and normalizeImage take a host[:port] and a repository path and refuse the rest', () => {
  expect(normalizeRegistry(' https://reg.example.com:5000/ ')).toBe('reg.example.com:5000');
  expect(normalizeRegistry('GHCR.io')).toBe('ghcr.io');
  expect(normalizeRegistry('HTTPS://Reg.Example.com:5000/')).toBe('reg.example.com:5000');
  expect(() => normalizeRegistry('reg.example.com/team')).toThrow('host[:port]');
  expect(() => normalizeRegistry('reg example')).toThrow('host[:port]');
  expect(() => normalizeRegistry('')).toThrow('host[:port]');
  expect(normalizeImage('/team/app/')).toBe('team/app');
  for (const bad of ['team/app:latest', 'team/app@sha256:abc', 'Team/App', 'team app', '']) expect(() => normalizeImage(bad), bad).toThrow('repository path');
});

test('detectPackageManager reads the lockfile, then the packageManager field, and falls back to npm', () => {
  const dir = repo();
  expect(detectPackageManager(dir, undefined)).toBe('npm');
  expect(detectPackageManager(dir, { packageManager: 'pnpm@9.1.0' })).toBe('pnpm');
  expect(detectPackageManager(dir, { packageManager: 'npm@10.0.0' })).toBe('npm');
  for (const [lockfile, manager] of [['yarn.lock', 'yarn'], ['bun.lockb', 'bun'], ['bun.lock', 'bun'], ['pnpm-lock.yaml', 'pnpm']] as const) {
    const locked = repo();
    writeFileSync(join(locked, lockfile), '');
    expect(detectPackageManager(locked, { packageManager: 'npm@10.0.0' }), lockfile).toBe(manager);
  }
});

test('a release script runs through the repository package manager and a Dockerfile is found in the standard places', async () => {
  const dir = repo();
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', scripts: { release: 'x' } }));
  writeFileSync(join(dir, 'bun.lock'), '');
  expect(await detectReleaseRecipe(dir, {}, true)).toEqual({ kind: 'command', command: 'bun run release' });

  mkdirSync(join(dir, 'docker'));
  writeFileSync(join(dir, 'docker', 'Dockerfile'), 'FROM scratch\n');
  expect(await detectReleaseRecipe(dir, REGISTRY, true)).toEqual({ kind: 'registry', registry: 'localhost:5000', image: 'app', dockerfile: 'docker/Dockerfile' });
  mkdirSync(join(dir, 'deploy'));
  writeFileSync(join(dir, 'deploy', 'Dockerfile'), 'FROM scratch\n');
  expect(await detectReleaseRecipe(dir, REGISTRY, true)).toMatchObject({ dockerfile: 'deploy/Dockerfile' });
});
});

describe('detect-companions', () => {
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
  expect(detectCompanionCandidates(join(repoWith({}), 'no-such-repo'), PRIMARY)).toEqual([]);
});

test('a trailing slash on a build context is dropped from the context and its watch path, and an interpolated image name falls back to a sibling', () => {
  const compose = 'services:\n  app:\n    build: ./\n  updater:\n    build: ./updater/\n    image: ghcr.io/acme/${NAME}:${TAG:-latest}\n';
  const dir = repoWith({ 'compose.yml': compose, Dockerfile: 'FROM node', 'updater/Dockerfile': 'FROM node' });
  expect(detectCompanionCandidates(dir, PRIMARY)).toMatchObject([{ id: 'updater', image: 'acme/updater', context: 'updater', dockerfile: 'updater/Dockerfile', tagMode: 'release', watchPaths: ['updater/**'] }]);
});
});

describe('dockerfile-sources', () => {
test('COPY and ADD collect local operands once, relative to the context', () => {
  expect(dockerfileSources([
    'copy --link --chown=app:app ./src/ \\',
    '  # build metadata',
    '  /VERSION /app/',
    'ADD --chmod=644 ["../logo file.png", "VERSION", "/assets/"]',
    'COPY . /work',
  ].join('\n'))).toEqual(['src/', 'VERSION', 'logo file.png', '.']);
});

test('quoted shifts in RUN arguments leave the following COPY visible', () => {
  expect(dockerfileSources([
    "RUN python -c 'print(1 << 3)'",
    'RUN python -c "print(2 << 4)"',
    'COPY readiness.py /app/',
  ].join('\n'))).toEqual(['readiness.py']);
});

test('stage files, remote sources and inline file bodies do not come from the context', () => {
  expect(dockerfileSources([
    'COPY --link --from=builder /bin/app /app',
    'ADD https://example.org/file /tmp/',
    "COPY <<'EOF' /Dockerfile",
    'COPY ignored /tmp/',
    'EOF',
    'ADD local.tar /data/',
  ].join('\n'))).toEqual(['local.tar']);
});
});

describe('version', () => {
const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

function repo(): string {
  const made = tempRepo();
  cleanups.push(made.cleanup);
  return made.repo;
}

test('computeNextVersion: patch for non-feature, minor for feature, package.json only when strictly higher, v0.1.0 with nothing', () => {
  const tagged = { tags: ['v3.0.0', 'v2.9.9', 'nightly', 'v3.1.0-rc.1'], released: [], packageVersion: '2.2.0' };
  expect(computeNextVersion({ ...tagged, feature: false })).toBe('v3.0.1');
  expect(computeNextVersion({ ...tagged, feature: true })).toBe('v3.1.0');
  expect(computeNextVersion({ ...tagged, packageVersion: '4.0.0', feature: true })).toBe('v4.0.0');
  expect(computeNextVersion({ ...tagged, packageVersion: '3.0.0', feature: false })).toBe('v3.0.1');
  expect(computeNextVersion({ tags: [], released: ['v3.2.0', null, 'M1.1'], feature: false })).toBe('v3.2.1');
  expect(computeNextVersion({ tags: [], released: [], feature: true })).toBe('v0.1.0');
  expect(computeNextVersion({ tags: [], released: [], packageVersion: '0.0.0', feature: false })).toBe('v0.1.0');
});

/** The version a milestone's pending release (made with no slice pinned, as legacy ones are) is suggested. */
async function milestoneVersion(conn: ReturnType<typeof testProject>, dir: string, milestoneId: string): Promise<string> {
  conn.prepare(`INSERT OR IGNORE INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at)
    VALUES (?1, ?2, ?1, 'T', 'tag', 'pending', 1, 1)`).run(`for-${milestoneId}`, milestoneId);
  const choices = await suggestedVersions(conn, dir, `for-${milestoneId}`);
  return choices[choices.suggested];
}

test('suggestedVersions reads tags, shipped releases, package.json and the release\'s slice kinds', async () => {
  const dir = repo();
  commit(dir, { 'package.json': JSON.stringify({ name: 'app', version: '2.2.0' }) });
  sh(dir, 'tag', 'v3.0.0');
  const conn = testProject();
  conn.db.exec("INSERT INTO milestones (id, code, title, position, created_at, updated_at) VALUES ('side-requests', 'side-requests', 'Side', 0, 1, 1)");
  addSlice(conn, 's1', 'completed');
  conn.prepare("INSERT INTO slices (id, milestone_id, title, position, state, created_at, updated_at) VALUES ('s9', 'side-requests', 'Fix', 1, 'completed', 1, 1)").run();

  expect(await milestoneVersion(conn, dir, 'm1')).toBe('v3.1.0');
  expect(await milestoneVersion(conn, dir, 'side-requests')).toBe('v3.0.1');
  conn.prepare("UPDATE slices SET slice_kind = 'bugfix' WHERE id = 's1'").run();
  expect(await milestoneVersion(conn, dir, 'm1')).toBe('v3.0.1');
  conn.prepare("UPDATE slices SET slice_kind = 'feature', workflow_slug = 'my-feature' WHERE id = 's1'").run(); // a custom feature workflow still ships a feature
  expect(await milestoneVersion(conn, dir, 'm1')).toBe('v3.1.0');

  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '4.0.0' }));
  expect(await milestoneVersion(conn, dir, 'm1')).toBe('v4.0.0');

  const empty = repo();
  expect(await milestoneVersion(testProject(), empty, 'm1')).toBe('v0.1.0');
});

const release = (conn: ReturnType<typeof testProject>, id: string, version: string, releasedAt: number | null): void => {
  conn.prepare(`INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, version, created_at, updated_at, released_at)
    VALUES (?, 'm1', ?, 'Engine', 'tag', 'running', ?, 1, 1, ?)`).run(id, `m1:${id}`, version, releasedAt);
};

test('ensureVersionFree bumps past a version another release or tag took, and keeps a tag carrying this release\'s trailer', async () => {
  const dir = repo();
  const conn = testProject();
  const claim = { releaseId: 'r1', idempotencyKey: 'm1:1' };
  expect(await ensureVersionFree(conn, dir, 'v1.0.0', claim)).toBe('v1.0.0');

  release(conn, 'r0', 'v1.0.0', 5);
  release(conn, 'r2', 'v1.0.1', null);
  expect(await ensureVersionFree(conn, dir, 'v1.0.0', claim)).toBe('v1.0.2');

  sh(dir, 'tag', '--annotate', 'v1.0.2', '--message', 'Someone else');
  expect(await ensureVersionFree(conn, dir, 'v1.0.0', claim)).toBe('v1.0.3');

  // A crash-resumed release: the tag it made before the crash is its own, so the version stands.
  sh(dir, 'tag', '--annotate', 'v1.0.3', '--message', 'Engine\n\nRelay-Release: m1:1');
  expect(await ensureVersionFree(conn, dir, 'v1.0.0', claim)).toBe('v1.0.3');
  // The same tag is taken for a different release, even one whose key is a prefix of it.
  expect(await ensureVersionFree(conn, dir, 'v1.0.3', { releaseId: 'r3', idempotencyKey: 'm1:' })).toBe('v1.0.4');
  // This release's own row never counts against it.
  expect(await ensureVersionFree(conn, dir, 'v1.0.1', { releaseId: 'r2', idempotencyKey: 'm1:r2' })).toBe('v1.0.1');
});

test('suggestedVersions offers patch and minor, suggesting minor when the release\'s pinned (or ready) slices ship a feature', async () => {
  const dir = repo();
  commit(dir, { 'a.txt': 'a' });
  sh(dir, 'tag', 'v3.0.0');
  const conn = testProject();
  addSlice(conn, 's1', 'completed');
  expect(await suggestedVersions(conn, dir, null)).toEqual({ patch: 'v3.0.1', minor: 'v3.1.0', suggested: 'minor' });

  conn.prepare("UPDATE slices SET slice_kind = 'bugfix' WHERE id = 's1'").run();
  expect((await suggestedVersions(conn, dir, null)).suggested).toBe('patch');

  // A feature slice pinned to another train does not make this one a minor.
  conn.prepare("INSERT INTO releases (id, idempotency_key, title, target, state, created_at, updated_at) VALUES ('r1', 'train:r1', 'T', 'tag', 'pending', 1, 1)").run();
  conn.prepare("UPDATE slices SET slice_kind = 'feature', release_id = 'r1' WHERE id = 's1'").run();
  expect((await suggestedVersions(conn, dir, null)).suggested).toBe('patch');
  expect((await suggestedVersions(conn, dir, 'r1')).suggested).toBe('minor');

  // Unmerged PRs and milestone-branch feature slices are not ready and do not bump the next train to minor.
  conn.prepare("UPDATE project_settings SET target_branch = 'main' WHERE id = 1").run();
  conn.prepare("UPDATE slices SET release_id = NULL, pr_state = 'open', landed_branch = 'main' WHERE id = 's1'").run();
  expect((await suggestedVersions(conn, dir, null)).suggested).toBe('patch');
  conn.prepare("UPDATE slices SET pr_state = 'closed' WHERE id = 's1'").run();
  expect((await suggestedVersions(conn, dir, null)).suggested).toBe('patch');
  conn.prepare("UPDATE slices SET pr_state = 'merged', landed_branch = 'milestone/m1' WHERE id = 's1'").run();
  expect((await suggestedVersions(conn, dir, null)).suggested).toBe('patch');
  conn.prepare("UPDATE slices SET landed_branch = 'main' WHERE id = 's1'").run();
  expect((await suggestedVersions(conn, dir, null)).suggested).toBe('minor');
});

test('many other tags and releases never hide a version tag, an old release\'s version or a taken one', async () => {
  const dir = repo();
  commit(dir, { 'a.txt': 'a' });
  sh(dir, 'tag', 'v2.4.0');
  for (let i = 0; i < 60; i += 1) sh(dir, 'tag', `zz-deploy-${i}`);
  const conn = testProject();
  expect(await suggestedVersions(conn, dir, null)).toMatchObject({ patch: 'v2.4.1' });

  // The highest version shipped longest ago, behind more than ten newer releases.
  release(conn, 'old', '3.0.0', 1);
  for (let i = 0; i < 12; i += 1) release(conn, `new${i}`, `v2.4.${i + 1}`, 10 + i);
  expect(await suggestedVersions(conn, dir, null)).toMatchObject({ patch: 'v3.0.1' });
  expect(await ensureVersionFree(conn, dir, 'v3.0.0', { releaseId: 'r1', idempotencyKey: 'm1:1' })).toBe('v3.0.1');
});
});
