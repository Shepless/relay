import { BlobStore } from '@relay-v3/storage';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import type { ReleaseAdapters } from '../release/runner';
import { addSlice, testClock, testProject, workflow } from './fixture';
import { Releases } from './releases';

const ASSIGNED = 'chat-assigned';
const PRIMARY = 'chat-primary';

/** A release of one completed slice (queued from `queuedBy`, when given), cut and started on the release workflow, its steps answering from `adapters`. */
function cut(adapters: Partial<ReleaseAdapters>, queuedBy: string | null = null) {
  const conn = testProject();
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES
    ('${PRIMARY}', 'Lead', 'claude', 1, 'open', 1, 1), ('${ASSIGNED}', 'Lead', 'claude', 0, 'open', 1, 1)`);
  addSlice(conn, 's1', 'completed');
  if (queuedBy) conn.prepare('UPDATE slices SET queued_by_session_id = ? WHERE id = ?').run(queuedBy, 's1');
  const woken: string[] = [];
  const blobs = new BlobStore(mkdtempSync(join(tmpdir(), 'release-mail-')));
  const releases = new Releases({
    conn, blobs, now: testClock().now, workflows: () => [workflow('release')], onMail: (sessionId) => woken.push(sessionId),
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
  return { releases, releaseId, woken, mail, blobs };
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
