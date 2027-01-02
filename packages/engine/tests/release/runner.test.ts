import { type DeploymentTarget, parseSurfaceDetails, type CompanionImage } from '@relay-v3/contract';
import { openProjectDatabase } from '@relay-v3/storage';
import { mkdtempSync, rmSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { describe, expect, test, vi, afterEach } from 'vitest';
import { addSlice, testClock, testProject, workflow } from '../_helpers/pipeline';
import { LEAD_CHAT, seedPrimaryLead } from '../_helpers/views';
import { parsePinnedDeployment, ProjectIntegrationsStore } from '../../src/integrations/registry';
import { Releases } from '../../src/pipeline/releases';
import { RuntimeStore } from '../../src/pipeline/runtime';
import { ReleaseStore } from '../../src/release/store';
import { inboxSource } from '../../src/views/inbox';
import { plain } from '../../src/views/inbox-source';
import { releasesSource } from '../../src/views/project-handlers';
import { computePublishPlan, hasOverwriteWarnings, type ImageOverrides, type PlanProbe, type PublishPlan } from '../../src/release/publish-plan';
import { sh, tempRepo } from '../_helpers/git';
import { detectPackageManager, detectReleaseRecipe } from '../../src/release/detect';
import { detectCompanionCandidates } from '../../src/release/detect-companions';
import { computeNextVersion, ensureVersionFree } from '../../src/release/version';

describe('runner', () => {
const UPDATER = { id: 'updater', label: 'Updater', image: 'acme/updater', tagMode: 'release', publishPolicy: 'always' } as const;
const SIGNER = { id: 'signer', label: 'Signer', image: 'acme/signer', tagMode: 'fixed', fixedTag: '46.2.3', publishPolicy: 'if_missing' } as const;
const targetWith = (...companions: (typeof UPDATER | typeof SIGNER)[]): DeploymentTarget =>
  ({ integrationKey: 'local-docker', registry: 'localhost:5000', image: 'acme/app', companions });

const publishError = `registry said no\n${'x'.repeat(5_000)}`;

/** A train of one completed slice on a target with two companions, its gate planning images against a registry whose answer for the signer is `registry.signer`. */
function planned() {
  const conn = testProject();
  seedPrimaryLead(conn, LEAD_CHAT);
  addSlice(conn, 's1', 'completed');
  conn.transaction(() => new ProjectIntegrationsStore(conn).saveDeployment(targetWith(UPDATER, SIGNER), 1));
  // `wait` holds the registry's answer back until a test lets it through; `entered` tells it was asked.
  const registry = { signer: 'missing' as 'missing' | 'exists' | 'error', wait: null as Promise<void> | null, entered: undefined as (() => void) | undefined, publishFails: false };
  const published: (string[])[] = [];
  const store = new ReleaseStore(conn);
  const releases = new Releases({
    conn, now: testClock().now, workflows: () => [workflow('release', {}, { publish: { max_retries: 0 } })], adapters: {
      notes: () => Promise.resolve({ notes: 'Notes', version: '1.2.0' }),
      check: () => Promise.resolve(),
      publish: { publish: ({ version, releaseId }) => (published.push(includedIds(store, releaseId ?? '')), registry.publishFails ? Promise.reject(new Error(publishError)) : Promise.resolve({ version, commitId: null })) },
      prepareGate: ({ id }) => {
        // As the live gate does, a release that pinned no recipe takes the project's saved deployment, else the one the repository suggests.
        const pinned = (conn.prepare('SELECT target FROM releases WHERE id = ?').get(id) as { target: string }).target;
        if (!pinned.startsWith('{')) conn.prepare('UPDATE releases SET target = ? WHERE id = ?').run(JSON.stringify(new ProjectIntegrationsStore(conn).saved() ?? targetWith(UPDATER, SIGNER)), id);
        return Promise.resolve({
          target: parsePinnedDeployment((conn.prepare('SELECT target FROM releases WHERE id = ?').get(id) as { target: string }).target), headCommitId: 'head', changedFiles: () => Promise.resolve([]),
          probe: async (asked) => {
            registry.entered?.();
            await registry.wait;
            return asked.map(({ id }) => ({ id, status: registry.signer, error: registry.signer === 'error' ? 'HTTP 503' : null }));
          },
        });
      },
    },
  });
  const releaseId = releases.cutTrain('Train') ?? (() => { throw new Error('expected a train'); })();
  releases.prepare(releaseId);
  return { conn, releases, releaseId, registry, published, store };
}

const includedIds = (store: ReleaseStore, releaseId: string): string[] => store.publishPlan(releaseId)?.items.filter(({ included }) => included).map(({ id }) => id) ?? [];

test('set_images leaves companions out over their policy and the go that follows publishes with that choice, applying its own overrides first', async () => {
  const { releases, releaseId, published, store } = planned();
  await releases.advance(releaseId, () => true);

  releases.setImages(releaseId, { signer: false });
  expect(store.publishPlan(releaseId)?.items.at(-1)).toMatchObject({ included: false, reason: 'owner_override', defaultReason: 'missing_on_registry' });
  expect(() => releases.setImages(releaseId, { primary: false })).toThrow('always published');
  expect(() => releases.setImages(releaseId, { ghost: true })).toThrow('no companion image "ghost"');
  expect(() => releases.decide(releaseId, 'go', undefined, { updater: false, ghost: true })).toThrow('no companion image "ghost"');
  expect(includedIds(store, releaseId)).toEqual(['primary', 'updater']);

  expect(releases.decide(releaseId, 'go', undefined, { signer: true, updater: false })).toBe(releaseId);
  await releases.advance(releaseId, () => true);
  expect(published).toEqual([['primary', 'signer']]);
});

test('a release that goes by itself waits at its gate while a registry could not be asked, and goes once a reprobe answers', async () => {
  const { conn, releases, releaseId, registry, published, store } = planned();
  conn.prepare("UPDATE project_settings SET release_policy = 'auto_on_milestone' WHERE id = 1").run();
  registry.signer = 'error';
  await releases.advance(releaseId, () => true);
  expect(conn.prepare('SELECT state FROM releases').get()).toEqual({ state: 'awaiting_gate' });
  expectQuietRelease(conn, releaseId);
  expect(store.publishPlan(releaseId)?.items.at(-1)).toMatchObject({ included: false, reason: 'probe_failed', probeError: 'HTTP 503' });

  releases.setImages(releaseId, { signer: true });
  registry.signer = 'exists';
  await releases.reprobe(releaseId);
  expect(store.publishPlan(releaseId)?.items.at(-1)).toMatchObject({ included: true, reason: 'owner_override', defaultReason: 'already_published', probeStatus: 'exists' });
  await releases.advance(releaseId, () => true);
  expect(published).toEqual([['primary', 'updater', 'signer']]);
});

type Conn = ReturnType<typeof testProject>;

/** Starts a reprobe of the release at its gate, makes `change` while the registry is being asked, and answers how that reprobe ended. */
async function reprobeInterrupted(change: (context: ReturnType<typeof planned>) => void): Promise<{ context: ReturnType<typeof planned>; ended: Promise<unknown> }> {
  const context = planned();
  await context.releases.advance(context.releaseId, () => true);
  let answer = (): void => undefined;
  context.registry.wait = new Promise<void>((resolve) => { answer = resolve; });
  const asked = new Promise<void>((resolve) => { context.registry.entered = resolve; });
  const probing = context.releases.reprobe(context.releaseId);
  const ended = probing.then(() => 'saved', (error: Error) => error.message);
  await asked;
  await expect(context.releases.reprobe(context.releaseId)).rejects.toThrow('busy');
  change(context);
  answer();
  return { context, ended };
}

test('a reprobe saves nothing when the recipe changes while the registry is asked, so the old recipe\'s plan never lands on the new one', async () => {
  const { context: { releaseId, store }, ended } = await reprobeInterrupted(({ conn }) => conn.transaction(() => new ProjectIntegrationsStore(conn).saveDeployment(targetWith(UPDATER), 5)));
  await expect(ended).resolves.toContain('Release changed during image check');
  expect(store.publishPlan(releaseId)).toBeNull();
});

function expectQuietRelease(conn: Conn, releaseId: string) {
  const items = inboxSource(conn, testClock().now).load().items;
  expect(items).toMatchObject([{ kind: 'release', releaseId }]);
  expect(conn.prepare('SELECT 1 FROM agent_mail LIMIT 1').get()).toBeUndefined();
  expect(conn.prepare('SELECT 1 FROM turns LIMIT 1').get()).toBeUndefined();
  return items[0]!;
}

function expectQuietHold(conn: Conn, releaseId: string, lastError: string) {
  expect(releasesSource(conn).load().releases[0]).toMatchObject({ releaseId, state: 'held', lastError });
  const item = expectQuietRelease(conn, releaseId);
  expect(item.subtitle).toBe(plain(parseSurfaceDetails(lastError).sentence, 'Release is on hold'));
  return item.occurrence;
}

test('a verify hold commits with its failure, survives restart and shows the watchdog timeout on retry without mailing the queuer', async ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), 'release-runner-'));
  const path = join(dir, 'project.db');
  let conn = testProject(path);
  onTestFinished(() => {
    conn.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  seedPrimaryLead(conn, LEAD_CHAT);
  addSlice(conn, 's1', 'completed');
  conn.prepare('UPDATE slices SET queued_by_session_id = ?').run(LEAD_CHAT);
  const start = () => new Releases({
    conn, now: testClock().now, workflows: () => [workflow('release', {}, { verify: { max_retries: 0 } })],
    adapters: {
      notes: async () => ({ notes: 'Notes', version: '1.2.0' }),
      check: async ({ dispatchId, attempt }) => {
        if (attempt === 1) throw new Error('first verify failed');
        new RuntimeStore(conn).endDispatches([dispatchId], 'timed_out', 'Step timed out', 2_000_000);
        throw new Error('aborted by the watchdog');
      },
      publish: { publish: async () => { throw new Error('unexpected publish'); } },
    },
  });
  const releases = start();
  const id = releases.cutTrain('Train')!;
  releases.prepare(id);
  conn.db.exec(`CREATE TRIGGER reject_hold BEFORE UPDATE OF state ON releases WHEN NEW.state = 'held'
    BEGIN SELECT RAISE(ABORT, 'hold failed'); END`);
  await expect(releases.advance(id, () => true)).rejects.toThrow('hold failed');
  expect(conn.prepare('SELECT state FROM releases').get()).toEqual({ state: 'running' });
  expect(conn.prepare("SELECT ended_at FROM step_dispatches WHERE step_name = 'verify'").get()).toEqual({ ended_at: null });
  conn.db.exec('DROP TRIGGER reject_hold');
  await releases.advance(id, () => true);
  const first = expectQuietHold(conn, id, 'first verify failed');
  conn.db.close();
  conn = openProjectDatabase(path, () => 1);
  const restarted = start();
  await restarted.advance(id, () => true);
  expect(expectQuietHold(conn, id, 'first verify failed')).toBe(first);
  expect(await restarted.retryHeld(id)).toBe(id);
  await restarted.advance(id, () => true);
  expect(expectQuietHold(conn, id, 'Step timed out')).not.toBe(first);
  expect(conn.prepare("SELECT outcome, last_error FROM step_dispatches WHERE step_name = 'verify' ORDER BY attempt").all()).toEqual([
    { outcome: 'failed', last_error: 'first verify failed' }, { outcome: 'timed_out', last_error: 'Step timed out' },
  ]);
});

test('lastPushedCommits walks past skipped releases to the prior pushed or pre-companion commit, and v0.17.1 drift pauses byItself at the gate', async () => {
  const conn = testProject();
  seedPrimaryLead(conn, LEAD_CHAT);
  addSlice(conn, 's1', 'completed');
  const signer = { id: 'signer', label: 'Signer', image: 'acme/signer', tagMode: 'fixed' as const, fixedTag: '46.2.3', publishPolicy: 'if_missing' as const, watchPaths: ['signer/**'] };
  const target: DeploymentTarget = { integrationKey: 'local-docker', registry: 'localhost:5000', image: 'acme/app', companions: [UPDATER, signer] };
  conn.transaction(() => new ProjectIntegrationsStore(conn).saveDeployment(target, 1));
  conn.prepare("UPDATE project_settings SET release_policy = 'auto_on_milestone' WHERE id = 1").run();
  // v0.16.0: pre-companion (no publishedImages). v0.17.0: updater pushed, signer skipped.
  conn.prepare(`INSERT INTO releases (id, idempotency_key, title, target, state, version, commit_id, data_json, released_at, created_at, updated_at) VALUES
    ('r16', 't:16', 'v0.16.0', 'none', 'released', 'v0.16.0', 'c16', '{}', 100, 100, 100),
    ('r17', 't:17', 'v0.17.0', 'none', 'released', 'v0.17.0', 'c17', ?, 200, 200, 200)`).run(JSON.stringify({
    publishedImages: [
      { id: 'primary', label: 'App', image: 'acme/app', tags: ['v0.17.0'], status: 'pushed', reason: 'primary', digest: null, verified: false },
      { id: 'updater', label: 'Updater', image: 'acme/updater', tags: ['v0.17.0'], status: 'pushed', reason: 'always', digest: null, verified: false },
      { id: 'signer', label: 'Signer', image: 'acme/signer', tags: ['46.2.3'], status: 'skipped', reason: 'already_published', digest: null, verified: false },
    ],
  }));
  const store = new ReleaseStore(conn);
  expect(store.lastPushedCommits(['updater', 'signer', 'brand_new'])).toEqual({ updater: 'c17', signer: 'c16', brand_new: 'c17' });

  const releases = new Releases({
    conn, now: testClock().now, workflows: () => [workflow('release')], adapters: {
      notes: () => Promise.resolve({ notes: 'v0.17.1', version: 'v0.17.1' }),
      check: () => Promise.resolve(),
      publish: { publish: ({ version }) => Promise.resolve({ version, commitId: 'c18' }) },
      prepareGate: () => Promise.resolve({
        target, headCommitId: 'c18',
        changedFiles: () => Promise.resolve([]),
        changedFilesByBase: (base) => Promise.resolve(base === 'c16' ? ['signer/sign.py'] : []),
        probe: (asked) => Promise.resolve(asked.map(({ id }) => ({ id, status: 'exists' as const, error: null }))),
      }),
    },
  });
  const releaseId = releases.cutTrain('v0.17.1')!;
  releases.prepare(releaseId);
  await releases.advance(releaseId, () => true);

  expect(conn.prepare('SELECT state FROM releases WHERE id = ?').get(releaseId)).toEqual({ state: 'awaiting_gate' });
  expectQuietRelease(conn, releaseId);
  const signerItem = releasesSource(conn).load().releases[0]?.publishPlan?.items.find((item) => item.id === 'signer');
  expect(signerItem).toMatchObject({
    included: true, defaultIncluded: true, reason: 'watch_paths_changed', defaultReason: 'watch_paths_changed',
    baseCommitId: 'c16', probeStatus: 'exists', overwritesExistingTag: true,
  });
});
});

describe('publish-plan', () => {
const companion = (id: string, extra: Partial<CompanionImage> = {}): CompanionImage =>
  ({ id, label: id, image: `acme/${id}`, tagMode: 'release', publishPolicy: 'always', ...extra });

const targetOf = (...companions: CompanionImage[]): DeploymentTarget => ({ integrationKey: 'local-docker', registry: 'localhost:5000', image: 'acme/app', companions });

type Answer = 'exists' | 'missing' | { error: string };
/** A registry answering per companion id; every ask is kept to show what was batched. */
function registry(answers: Record<string, Answer>): { probe: PlanProbe; asked: { id: string; image: string; tag: string }[][] } {
  const asked: { id: string; image: string; tag: string }[][] = [];
  const probe: PlanProbe = (targets) => {
    asked.push([...targets]);
    return Promise.resolve(targets.map(({ id }) => {
      const answer = answers[id] ?? 'missing';
      return typeof answer === 'string' ? { id, status: answer, error: null } : { id, status: 'error' as const, error: answer.error };
    }));
  };
  return { probe, asked };
}

interface Given {
  readHeadFile: (path: string) => Promise<string | null>;
  target: DeploymentTarget;
  answers: Record<string, Answer>;
  changed: string[];
  changedByBase: Record<string, string[]>;
  base: string | null;
  baseByCompanion: Record<string, string | null>;
  overrides: ImageOverrides;
}
async function plan(given: Partial<Given> & { target: DeploymentTarget }): Promise<{
  plan: PublishPlan | null;
  asked: { id: string; image: string; tag: string }[][];
  changedFiles: ReturnType<typeof vi.fn>;
  changedFilesByBase: ReturnType<typeof vi.fn>;
}> {
  const { probe, asked } = registry(given.answers ?? {});
  const changedFiles = vi.fn(() => Promise.resolve(given.changed ?? []));
  const changedFilesByBase = vi.fn((base: string) => Promise.resolve(given.changedByBase?.[base] ?? given.changed ?? []));
  const computed = await computePublishPlan({
    target: given.target, version: '1.2.0', headCommitId: 'head', baseCommitId: given.base === undefined ? 'base' : given.base,
    ...(given.baseByCompanion ? { baseCommitByCompanion: given.baseByCompanion } : {}),
    changedFiles, ...(given.changedByBase ? { changedFilesByBase } : {}),
    readHeadFile: given.readHeadFile ?? (() => Promise.resolve(null)), probe, overrides: given.overrides ?? {}, now: 7,
  });
  return { plan: computed, asked, changedFiles, changedFilesByBase };
}

test('if_missing companions detect drift from watchPaths, Dockerfile COPY sources, or context fallback and flag overwrites even when excluded', async () => {
  const { plan: computed, asked, changedFilesByBase } = await plan({
    target: targetOf(
      companion('watched', { tagMode: 'fixed', fixedTag: '1.0', publishPolicy: 'if_missing', watchPaths: ['watched/**'] }),
      companion('docker', { tagMode: 'fixed', fixedTag: '2.0', publishPolicy: 'if_missing', dockerfile: 'deploy/docker/Dockerfile', context: 'svc' }),
      companion('ctx', { tagMode: 'fixed', fixedTag: '3.0', publishPolicy: 'if_missing', dockerfile: 'deploy/ctx/Dockerfile', context: 'ctx' }),
      companion('clean', { tagMode: 'fixed', fixedTag: '4.0', publishPolicy: 'if_missing', dockerfile: 'deploy/clean/Dockerfile', context: 'clean' }),
    ),
    base: 'v0170',
    baseByCompanion: { watched: 'v0160', docker: 'v0160', ctx: 'v0170', clean: 'v0170' },
    changedByBase: { v0160: ['watched/app.py', 'svc/lib.py'], v0170: ['ctx/main.go'] },
    answers: { watched: 'exists', docker: 'exists', ctx: 'exists', clean: 'exists' },
    readHeadFile: (path) => Promise.resolve(path === 'deploy/docker/Dockerfile' ? 'COPY lib.py /app/' : null),
    overrides: { docker: false },
  });
  expect(changedFilesByBase.mock.calls.flat().sort()).toEqual(['v0160', 'v0170']);
  expect(asked).toEqual([[
    { id: 'watched', image: 'acme/watched', tag: '1.0' },
    { id: 'docker', image: 'acme/docker', tag: '2.0' },
    { id: 'ctx', image: 'acme/ctx', tag: '3.0' },
    { id: 'clean', image: 'acme/clean', tag: '4.0' },
  ]]);
  expect(computed?.items.slice(1).map(({ id, included, defaultIncluded, reason, defaultReason, baseCommitId, overwritesExistingTag }) =>
    ({ id, included, defaultIncluded, reason, defaultReason, baseCommitId, overwritesExistingTag }))).toEqual([
    { id: 'watched', included: true, defaultIncluded: true, reason: 'watch_paths_changed', defaultReason: 'watch_paths_changed', baseCommitId: 'v0160', overwritesExistingTag: true },
    { id: 'docker', included: false, defaultIncluded: true, reason: 'owner_override', defaultReason: 'watch_paths_changed', baseCommitId: 'v0160', overwritesExistingTag: true },
    { id: 'ctx', included: true, defaultIncluded: true, reason: 'watch_paths_changed', defaultReason: 'watch_paths_changed', baseCommitId: 'v0170', overwritesExistingTag: true },
    { id: 'clean', included: false, defaultIncluded: false, reason: 'already_published', defaultReason: 'already_published', baseCommitId: 'v0170', overwritesExistingTag: undefined },
  ]);
  expect(hasOverwriteWarnings(computed)).toBe(true);
});
});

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
const PRIMARY = { image: 'acme/tiktok' };

test('a build context that climbs out of the repository or is a link out of it is never suggested', () => {
  const outside = mkdtempSync(join(tmpdir(), 'relay-outside-'));
  cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'Dockerfile'), 'FROM node');
  const dir = repoWith({ 'compose.yml': 'services:\n  up:\n    build: ../elsewhere\n  linked:\n    build: ./linked\n  abs:\n    build: /etc\n  remote:\n    build: https://example.com/x.git\n' });
  symlinkSync(outside, join(dir, 'linked'));
  expect(detectCompanionCandidates(dir, PRIMARY)).toEqual([]);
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
});
