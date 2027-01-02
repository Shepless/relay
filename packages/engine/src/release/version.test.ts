import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { commit, sh, tempRepo } from '../git/fixture';
import { addSlice, testProject } from '../pipeline/fixture';
import { computeNextVersion, ensureVersionFree, suggestedVersions } from './version';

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
