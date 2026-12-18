import { BlobStore, openProjectDatabase } from '@relay-v3/storage';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type { ReleaseAdapters } from '../release/runner';
import { addSlice, testClock, testProject, workflow } from './fixture';
import { Releases } from './releases';
import { RuntimeStore } from './runtime';

const ASSIGNED = 'chat-assigned';
const PRIMARY = 'chat-primary';

const blobDirs: string[] = [];
afterEach(() => {
  for (const dir of blobDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A release of one completed slice (queued from `queuedBy`, when given), cut and started on the release workflow, its steps answering from `adapters`. */
function cut(adapters: Partial<ReleaseAdapters>, queuedBy: string | null = null, dbPath?: string) {
  const conn = testProject(dbPath);
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES
    ('${PRIMARY}', 'Lead', 'claude', 1, 'open', 1, 1), ('${ASSIGNED}', 'Lead', 'claude', 0, 'open', 1, 1)`);
  addSlice(conn, 's1', 'completed');
  if (queuedBy) conn.prepare('UPDATE slices SET queued_by_session_id = ? WHERE id = ?').run(queuedBy, 's1');
  const woken: string[] = [];
  const told: string[] = [];
  const blobDir = mkdtempSync(join(tmpdir(), 'release-mail-'));
  blobDirs.push(blobDir);
  const blobs = new BlobStore(blobDir);
  const releases = new Releases({
    conn, blobs, now: testClock().now, workflows: () => [workflow('release')], onMail: (sessionId) => woken.push(sessionId),
    onStateChange: (_release, state) => told.push(state),
    adapters: {
      notes: () => Promise.resolve({ notes: 'Notes', version: 'v1.0.0' }),
      check: () => Promise.resolve(),
      publish: { publish: ({ version }) => Promise.resolve({ version, commitId: null }) },
      ...adapters,
    },
  });
  const releaseId = releases.cutTrain('Train');
  if (releaseId === null || !releases.prepare(releaseId)) throw new Error('the release should be cut and started');
  const mail = (): { toSession: string; kind: string; body: string; hash: string | null }[] =>
    conn.prepare('SELECT recipient_session_id AS toSession, kind, body, body_hash AS hash FROM agent_mail ORDER BY id').all() as never;
  return { conn, releases, releaseId, woken, told, mail, blobs };
}

test('a release held at verify mails the Lead that queued its slice and wakes it, once however often it is driven again, and again when a retry fails anew', async () => {
  let attempt = 0;
  const { releases, releaseId, woken, mail } = cut({ check: () => Promise.reject(new Error(`verify broke #${(attempt += 1)}`)) }, ASSIGNED);

  await releases.advance(releaseId, () => true);
  await releases.advance(releaseId, () => true);

  expect(mail()).toHaveLength(1);
  expect(mail()[0]).toMatchObject({ toSession: ASSIGNED, kind: 'report' });
  expect(mail()[0]?.body).toMatch(/^Release "v1\.0\.0" held at verify: verify broke #\d+$/);
  expect(woken).toEqual([ASSIGNED]);

  expect(await releases.retryHeld(releaseId)).toBe(releaseId);
  await releases.advance(releaseId, () => true);

  expect(mail()).toHaveLength(2);
  expect(mail()[1]?.body).toContain(`verify broke #${attempt}`);
  expect(mail()[1]?.body).not.toBe(mail()[0]?.body);
  expect(woken).toEqual([ASSIGNED, ASSIGNED]);
});

test('a release held at publish with no queuing chat mails the current Lead chat, keeping a long error in blobs', async () => {
  const error = `registry said no\n${'x'.repeat(5_000)}`;
  const { releases, releaseId, woken, mail, blobs } = cut({ publish: { publish: () => Promise.reject(new Error(error)) } });

  await releases.advance(releaseId, () => true);
  releases.decide(releaseId, 'go');
  await releases.advance(releaseId, () => true);

  expect(mail()).toHaveLength(1);
  expect(mail()[0]).toMatchObject({ toSession: PRIMARY });
  expect(mail()[0]?.body.length).toBeLessThan(300);
  expect(blobs.read(mail()[0]?.hash ?? '')).toBe(`Release "v1.0.0" held at publish: ${error}`);
  expect(woken).toEqual([PRIMARY]);
});

test('a release whose step the watchdog reaped as timed out is mailed as held at that step, not at an earlier retried failure', async () => {
  let attempt = 0;
  const held = cut({
    check: () => {
      attempt += 1;
      if (attempt === 1) return Promise.reject(new Error('first verify failed'));
      const open = held.conn.prepare('SELECT id FROM step_dispatches WHERE ended_at IS NULL').get() as { id: string };
      new RuntimeStore(held.conn).endDispatches([open.id], 'timed_out', 'Step timed out', 2_000_000);
      return Promise.reject(new Error('aborted by the watchdog'));
    },
  }, ASSIGNED);
  const { releases, releaseId, woken, mail } = held;

  await releases.advance(releaseId, () => true);
  await releases.retryHeld(releaseId);
  await releases.advance(releaseId, () => true);

  expect(mail().map((m) => m.body)).toEqual([
    'Release "v1.0.0" held at verify: first verify failed',
    'Release "v1.0.0" held at verify: Step timed out',
  ]);
  expect(woken).toEqual([ASSIGNED, ASSIGNED]);
});

test('a mail insert that fails rolls the hold back and wakes and tells no one; after a restart the hold lands with exactly one mail, and a later failed retry adds a distinct second', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'release-mail-db-'));
  blobDirs.push(dir);
  const dbPath = join(dir, 'project.db');
  let attempt = 0;
  const check = (): Promise<void> => Promise.reject(new Error(`verify broke #${(attempt += 1)}`));
  const { conn, releases, releaseId, woken, told, mail } = cut({ check }, ASSIGNED, dbPath);
  conn.db.exec(`CREATE TRIGGER no_mail BEFORE INSERT ON agent_mail BEGIN SELECT RAISE(ABORT, 'mail insert failed'); END`);

  await expect(releases.advance(releaseId, () => true)).rejects.toThrow('mail insert failed');

  expect(conn.prepare('SELECT state FROM releases WHERE id = ?').get(releaseId)).toEqual({ state: 'running' });
  expect(conn.prepare('SELECT count(*) AS n FROM step_dispatches WHERE step_name = ? AND ended_at IS NOT NULL').get('verify')).toEqual({ n: 0 });
  expect(mail()).toHaveLength(0);
  expect(woken).toEqual([]);
  expect(told).toEqual([]);

  conn.db.exec('DROP TRIGGER no_mail');
  await releases.advance(releaseId, () => true);
  expect(conn.prepare('SELECT state FROM releases WHERE id = ?').get(releaseId)).toEqual({ state: 'held' });
  expect(mail()).toHaveLength(1);
  expect(woken).toEqual([ASSIGNED]);
  expect(told).toEqual(['held']);
  conn.db.close();

  // A restarted engine finds the hold and its mail committed together: driving it again mails nothing, and a fresh failure after a retry mails anew.
  const reopened = openProjectDatabase(dbPath, () => 1);
  const wokenAfter: string[] = [];
  const restarted = new Releases({
    conn: reopened, blobs: new BlobStore(dir), now: testClock().now, workflows: () => [workflow('release')], onMail: (sessionId) => wokenAfter.push(sessionId),
    adapters: { notes: () => Promise.resolve({ notes: 'Notes', version: 'v1.0.0' }), check, publish: { publish: ({ version }) => Promise.resolve({ version, commitId: null }) } },
  });
  const mailAfter = (): { body: string }[] => reopened.prepare('SELECT body FROM agent_mail ORDER BY id').all() as never;

  await restarted.advance(releaseId, () => true);
  expect(mailAfter()).toHaveLength(1);
  expect(wokenAfter).toEqual([]);

  expect(await restarted.retryHeld(releaseId)).toBe(releaseId);
  await restarted.advance(releaseId, () => true);
  expect(mailAfter()).toHaveLength(2);
  expect(mailAfter()[1]?.body).toContain(`verify broke #${attempt}`);
  expect(mailAfter()[1]?.body).not.toBe(mailAfter()[0]?.body);
  expect(wokenAfter).toEqual([ASSIGNED]);
  reopened.db.close();
});
