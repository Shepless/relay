import { type DeploymentTarget, parseSurfaceDetails } from '@relay-v3/contract';
import { openProjectDatabase } from '@relay-v3/storage';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { commit, sh, tempRepo } from '../_helpers/git';
import { addSlice, testClock, testProject, workflow } from '../_helpers/pipeline';
import { LEAD_CHAT, seedPrimaryLead } from '../_helpers/views';
import { parsePinnedDeployment, ProjectIntegrationsStore, UnreadableTargetError } from '../../src/integrations/registry';
import { releaseNotes } from '../../src/pipeline/adapters';
import { Releases } from '../../src/pipeline/releases';
import { RuntimeStore } from '../../src/pipeline/runtime';
import { PUBLISH_ADAPTER, ReleaseStore } from '../../src/release/store';
import { inboxSource } from '../../src/views/inbox';
import { plain } from '../../src/views/inbox-source';
import { releasesSource } from '../../src/views/project-handlers';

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

test('a release reaching its gate keeps the plan of its images, which the releases view shows', async () => {
  const { conn, releases, releaseId, store } = planned();
  await releases.advance(releaseId, () => true);

  expect(conn.prepare('SELECT state FROM releases').get()).toEqual({ state: 'awaiting_gate' });
  expect(includedIds(store, releaseId)).toEqual(['primary', 'updater', 'signer']);
  expect(store.publishPlan(releaseId)).toMatchObject({ baseCommitId: null, headCommitId: 'head', items: [{ id: 'primary' }, { reason: 'always' }, { reason: 'missing_on_registry', probeStatus: 'missing' }] });
  expect(releasesSource(conn).load().releases[0]).toMatchObject({ releaseId, publishPlan: store.publishPlan(releaseId) });
});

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

test('a recipe saved at the gate drops the plan but keeps the choices of the companions it still has, and the release cannot go before it is checked again', async () => {
  const { conn, releases, releaseId, store } = planned();
  await releases.advance(releaseId, () => true);
  releases.setImages(releaseId, { updater: false, signer: false });

  conn.transaction(() => new ProjectIntegrationsStore(conn).saveDeployment(targetWith(UPDATER), 5));
  expect([store.publishPlan(releaseId), store.publishOverrides(releaseId)]).toEqual([null, { updater: false }]);
  expect(() => releases.decide(releaseId, 'go')).toThrow('Check container images first');

  await releases.reprobe(releaseId);
  expect(includedIds(store, releaseId)).toEqual(['primary']);
  expect(releases.decide(releaseId, 'go')).toBe(releaseId);
});

type Conn = ReturnType<typeof testProject>;

test.each([
  ['a recipe saved over it', (conn: Conn) => new ProjectIntegrationsStore(conn).saveDeployment(targetWith(UPDATER), 5), ['primary', 'updater']],
  ['the deployment reset', (conn: Conn) => new ProjectIntegrationsStore(conn).reset('deployment', 5), ['primary', 'updater', 'signer']],
])('a release at its gate with %s has no plan: it is shown as unchecked, waits even when it goes by itself, and goes once a reprobe plans it', async (_name, change, expected) => {
  const { conn, releases, releaseId, published, store } = planned();
  await releases.advance(releaseId, () => true);
  conn.transaction(() => change(conn));
  conn.prepare("UPDATE project_settings SET release_policy = 'auto_on_milestone' WHERE id = 1").run();
  expect(store.publishPlan(releaseId)).toBeNull();
  expect(releasesSource(conn).load().releases[0]).toMatchObject({ releaseId, imagesUnchecked: true });

  await releases.advance(releaseId, () => true);
  expect([conn.prepare('SELECT state FROM releases').get(), published]).toEqual([{ state: 'awaiting_gate' }, []]);
  expect(() => releases.decide(releaseId, 'go')).toThrow('Check container images first');

  await releases.reprobe(releaseId);
  expect(includedIds(store, releaseId)).toEqual(expected);
  expect(releasesSource(conn).load().releases[0]).not.toHaveProperty('imagesUnchecked');
  await releases.advance(releaseId, () => true);
  expect(published).toEqual([expected]);
});

test('the gate\'s go keeps the recipe the owner passed it on pinned, whatever the project is bound to since', async () => {
  const { conn, releases, releaseId } = planned();
  await releases.advance(releaseId, () => true);
  const pinned = (): unknown => conn.prepare('SELECT target FROM releases').get();
  const before = pinned();

  releases.decide(releaseId, 'go');
  expect(pinned()).toEqual(before);
  expect(JSON.parse((before as { target: string }).target)).toMatchObject({ companions: [{ id: 'updater' }, { id: 'signer' }] });
});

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

test('a reprobe saves nothing when the owner\'s choice of images changes while the registry is asked, and refuses a second one meanwhile', async () => {
  const { context: { releaseId, store }, ended } = await reprobeInterrupted(({ releases, releaseId: id }) => releases.setImages(id, { signer: false }));
  await expect(ended).resolves.toContain('Release changed during image check');
  expect(includedIds(store, releaseId)).toEqual(['primary', 'updater']);
  expect(store.publishOverrides(releaseId)).toEqual({ signer: false });
});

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

test('gate preparation failure keeps its dispatch and one Inbox action without waking Lead', async () => {
  const { conn, releases, releaseId } = planned();
  conn.prepare("UPDATE releases SET target = '{' WHERE id = ?").run(releaseId);
  await releases.advance(releaseId, () => true);
  expectQuietHold(conn, releaseId, new UnreadableTargetError().message);
  expect(conn.prepare("SELECT step_name FROM step_dispatches WHERE outcome = 'failed'").all()).toEqual([{ step_name: 'release_gate' }]);
});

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

test('retrying a held release plans its images again for the recipe it now pins, before it publishes', async () => {
  const { conn, releases, releaseId, registry, published, store } = planned();
  await releases.advance(releaseId, () => true);
  registry.publishFails = true;
  releases.decide(releaseId, 'go');
  await releases.advance(releaseId, () => true);
  expect(conn.prepare('SELECT state FROM releases').get()).toEqual({ state: 'held' });

  conn.transaction(() => new ProjectIntegrationsStore(conn).saveDeployment(targetWith(UPDATER), 5));
  expect(store.publishPlan(releaseId)).toBeNull();
  registry.publishFails = false;
  expect(await releases.retryHeld(releaseId)).toBe(releaseId);
  expect(includedIds(store, releaseId)).toEqual(['primary', 'updater']);
  await releases.advance(releaseId, () => true);

  expect(published).toEqual([['primary', 'updater', 'signer'], ['primary', 'updater']]);
  expect(conn.prepare('SELECT state FROM releases').get()).toEqual({ state: 'released' });
});

test('retrying a held release whose registry cannot be asked keeps it held with the plan shown, until a reprobe answers or the owner chooses', async () => {
  const { conn, releases, releaseId, registry, published, store } = planned();
  const state = (): unknown => conn.prepare('SELECT state FROM releases').get();
  await releases.advance(releaseId, () => true);
  registry.publishFails = true;
  releases.decide(releaseId, 'go');
  await releases.advance(releaseId, () => true);
  expectQuietHold(conn, releaseId, publishError);
  expect(published).toEqual([['primary', 'updater', 'signer']]);

  registry.signer = 'error';
  await expect(releases.retryHeld(releaseId)).rejects.toThrow('Couldn’t verify container images. The registry couldn’t be checked for Signer.');
  expectQuietHold(conn, releaseId, publishError);
  expect(store.publishPlan(releaseId)?.items.at(-1)).toMatchObject({ included: false, reason: 'probe_failed', probeError: 'HTTP 503' });
  expect(releasesSource(conn).load().releases[0]?.publishPlan).toEqual(store.publishPlan(releaseId));
  expect(published).toHaveLength(1);

  registry.signer = 'missing';
  await releases.reprobe(releaseId);
  expect(store.publishPlan(releaseId)?.items.at(-1)).toMatchObject({ included: true, probeStatus: 'missing' });
  registry.signer = 'error';
  releases.setImages(releaseId, { signer: false });
  registry.publishFails = false;
  expect(await releases.retryHeld(releaseId)).toBe(releaseId);
  expect(state()).toEqual({ state: 'running' });
  await releases.advance(releaseId, () => true);
  expect(published).toEqual([['primary', 'updater', 'signer'], ['primary', 'updater']]);
});

test('a held release retried once its registry answers again goes on without an owner choice', async () => {
  const { conn, releases, releaseId, registry, published } = planned();
  await releases.advance(releaseId, () => true);
  registry.publishFails = true;
  releases.decide(releaseId, 'go');
  await releases.advance(releaseId, () => true);

  registry.signer = 'error';
  await expect(releases.retryHeld(releaseId)).rejects.toThrow('Couldn’t verify container images');
  registry.signer = 'missing';
  registry.publishFails = false;
  await releases.retryHeld(releaseId);
  await releases.advance(releaseId, () => true);
  expect(published.at(-1)).toEqual(['primary', 'updater', 'signer']);
  expect(conn.prepare('SELECT state FROM releases').get()).toEqual({ state: 'released' });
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

test('set_images succeeds pre-gate (pending, running pre-publish, and mid-probe) while refusing primary: false, unknown ids, and post-gate running', async () => {
  const context = planned();
  const { conn, releases, releaseId, store } = context;

  // Pending, before publishPlan exists: validates against saved deployment companions and persists overrides.
  expect(() => releases.setImages(releaseId, { primary: false })).toThrow('always published');
  expect(() => releases.setImages(releaseId, { ghost: true })).toThrow('no companion image "ghost"');
  releases.setImages(releaseId, { updater: false });
  expect(store.publishPlan(releaseId)).toBeNull();
  expect(store.publishOverrides(releaseId)).toEqual({ updater: false });

  // Mid-probe during enterGate: override set while probe is in flight is re-applied when saving publishPlan.
  let releaseProbe = (): void => undefined;
  context.registry.wait = new Promise<void>((resolve) => { releaseProbe = resolve; });
  const probed = new Promise<void>((resolve) => { context.registry.entered = resolve; });
  const advancing = releases.advance(releaseId, () => true);
  await probed;
  expect(store.load(releaseId)?.state).toBe('running');
  releases.setImages(releaseId, { signer: false });
  releaseProbe();
  await advancing;

  expect(store.load(releaseId)?.state).toBe('awaiting_gate');
  expect(includedIds(store, releaseId)).toEqual(['primary']);
  expect(store.publishOverrides(releaseId)).toEqual({ updater: false, signer: false });

  // Once the gate passes and publish starts (`running` with succeeded gate), set_images is refused.
  releases.decide(releaseId, 'go');
  expect(store.load(releaseId)?.state).toBe('running');
  expect(() => releases.setImages(releaseId, { updater: true })).toThrow('cannot have its images changed now');
  expect(conn.prepare('SELECT state FROM releases WHERE id = ?').get(releaseId)).toEqual({ state: 'running' });
});
});

describe('store', () => {
const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

test('a retry after the publish step succeeded keeps the published commit and recipe, though no publish phase was recorded', () => {
  const conn = testProject();
  conn.prepare("UPDATE project_settings SET release_policy = 'auto_on_milestone' WHERE id = 1").run();
  addSlice(conn, 's1', 'completed');
  const store = new ReleaseStore(conn);
  const release = workflow('release');
  const publish = release.steps.find((step) => step.adapter === PUBLISH_ADAPTER)!;
  const id = conn.transaction(() => {
    const releaseId = store.sync('s1', 'git-tag', 1)!;
    store.setVersion(releaseId, 'v1.2.3', 1);
    const runId = store.openRun(store.load(releaseId)!, release, 1);
    store.pin(releaseId, { commitId: 'abc123' }, 1);
    store.finishDispatch(releaseId, store.openDispatch(releaseId, runId, publish, 1, 1), 'succeeded', null, 1);
    store.setState(releaseId, 'held', 1);
    return releaseId;
  });
  const pinned = () => conn.prepare('SELECT commit_id AS commitId, target, version FROM releases WHERE id = ?').get(id);
  const before = pinned();

  addSlice(conn, 'late', 'completed');
  conn.transaction(() => {
    expect(store.sync({ milestoneId: 'm1' }, 'another-target', 2)).toBeNull();
    store.unpinForRetry(id, 2);
  });
  expect(conn.prepare("SELECT release_id FROM slices WHERE id = 'late'").get()).toEqual({ release_id: null });

  expect(pinned()).toEqual(before);
  expect(before).toMatchObject({ commitId: 'abc123', version: 'v1.2.3' });
});

test('a slice completed after a release pinned its slices stays out of its notes, its version and the release itself', async () => {
  const { repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  commit(repo, { 'a.txt': 'a' });
  sh(repo, 'tag', 'v1.0.0');
  const conn = testProject();
  addSlice(conn, 's1', 'completed');
  conn.prepare("UPDATE slices SET slice_kind = 'bugfix'").run();
  const store = new ReleaseStore(conn);
  const id = conn.transaction(() => store.cutTrain('git-tag', 'Train', 1))!;
  conn.prepare('UPDATE releases SET milestone_id = ? WHERE id = ?').run('m1', id);
  addSlice(conn, 's2', 'completed');
  conn.prepare("UPDATE slices SET slice_kind = 'feature' WHERE id = 's2'").run();

  const { notes, version } = await releaseNotes(conn, repo, id, new AbortController().signal);
  conn.transaction(() => store.release(store.load(id)!, store.openRun(store.load(id)!, workflow('release'), 2), 3));

  expect(notes).toContain('- Slice s1');
  expect(notes).not.toContain('Slice s2');
  expect(version).toBe('v1.0.1');
  expect(conn.prepare('SELECT id, state FROM slices ORDER BY id').all()).toEqual([{ id: 's1', state: 'released' }, { id: 's2', state: 'completed' }]);
});
});
