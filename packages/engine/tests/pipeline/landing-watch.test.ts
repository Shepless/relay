import { seedPrimaryLead } from '../_helpers/views';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { landMilestoneBranch } from '../../src/git/milestone-branch';
import { PipelineCoordinator } from '../../src/pipeline/coordinator';
import { idleMergeQueue, testClock, testProject } from '../_helpers/pipeline';
import { keepMail } from '../../src/pipeline/mail';

vi.mock('../../src/git/milestone-branch', () => ({
  serializePublication: (_conn: unknown, publish: () => unknown) => publish(),
  reconcileTarget: () => Promise.resolve(),
  landMilestoneBranch: vi.fn(),
  syncOpenPrStates: () => Promise.resolve({ ok: true, waiting: [], merged: { sliceIds: [], milestoneIds: [] } }),
}));

type Landed = Awaited<ReturnType<typeof landMilestoneBranch>>;

const open: PipelineCoordinator[] = [];
afterEach(async () => {
  for (const pipeline of open.splice(0)) await pipeline.close();
  vi.mocked(landMilestoneBranch).mockReset();
});

function project() {
  const conn = testProject();
  seedPrimaryLead(conn, 'a', { model: 'opus' });
  return conn;
}

/** An engine over `conn`, as a fresh process would be: it shares nothing with another but the database. */
function engine(conn: ReturnType<typeof testProject>, now = testClock().now) {
  const pipeline = new PipelineCoordinator({
    conn, now, steps: {} as never, settled: () => Promise.resolve(), release: {} as never, milestoneLanding: {} as never,
    snapshots: () => ({ workflows: { workflows: [], catalog: [] }, quota: { subscriptions: [] }, config: null }) as never,
    mergeQueue: idleMergeQueue(),
    worktrees: { recover: () => Promise.resolve(), stopMilestoneSetups: () => undefined } as never,
  });
  open.push(pipeline);
  const land = (detached = true) => pipeline.handlers['release.landMilestone']({ milestoneId: 'm1' as never, mode: 'direct', async: detached, leadSessionId: 'a' as never });
  return { pipeline, land };
}

const mail = (conn: ReturnType<typeof testProject>) => conn.prepare('SELECT recipient_session_id AS recipient, body FROM agent_mail ORDER BY recipient_session_id').all();
const result = (conn: ReturnType<typeof testProject>) => conn.prepare(
  "SELECT landing_status AS status, landing_message AS message, landing_finished_at AS finished FROM milestones WHERE id = 'm1'").get();
const attempts = (conn: ReturnType<typeof testProject>) => conn.prepare("SELECT work_key FROM lead_background WHERE kind = 'landing'").all();

describe('a detached milestone landing', () => {
  test('records one attempt before git starts and saves the commit range and push warning quietly', async () => {
    const conn = project();
    const { land } = engine(conn);
    let finish!: (landed: Landed) => void;
    vi.mocked(landMilestoneBranch).mockImplementation(() => {
      expect(attempts(conn)).toHaveLength(1);
      return new Promise((resolve) => (finish = resolve));
    });

    await land();
    await land();
    const joined = land(false);
    expect(attempts(conn)).toHaveLength(1);
    expect(conn.prepare('SELECT * FROM lead_watch').all()).toEqual([]);
    finish({ ok: true, mode: 'direct', from: 'a'.repeat(40), to: 'b'.repeat(40), warning: '. Warning: main could not be pushed' } as Landed);
    await joined;

    expect(result(conn)).toEqual({ status: 'succeeded', finished: 1_000_000,
      message: 'Landed on the target branch (commits aaaaaaaaaaaa..bbbbbbbbbbbb). Warning: main could not be pushed' });
    expect(attempts(conn)).toEqual([]);
    expect(mail(conn)).toEqual([]);
    expect(conn.prepare("SELECT listener FROM event_deliveries WHERE listener = 'lead'").all()).toEqual([]);
  });

  test('one cut off by a restart is reported interrupted once, without running git again', async () => {
    const conn = project();
    const before = engine(conn);
    vi.mocked(landMilestoneBranch).mockImplementation((_deps, _id, _mode, signal) =>
      new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(new Error('aborted')))));
    await before.land();
    // Existing watches from before the upgrade must also be retired quietly.
    conn.db.exec("INSERT INTO lead_watch SELECT kind, work_key, 'a' FROM lead_background WHERE kind = 'landing'");
    await before.pipeline.close();
    expect(mail(conn)).toEqual([]);

    const clock = testClock(42);
    const changed: (string | number)[] = [];
    const unsubscribe = conn.onChange(({ table, entityId }) => {
      if (table === 'milestones') changed.push(entityId);
    });
    const after = engine(conn, clock.now);
    await after.pipeline.recover();
    after.pipeline.resume();
    after.pipeline.resume();
    clock.add(1);
    const again = engine(conn, clock.now);
    await again.pipeline.recover();
    again.pipeline.resume();
    unsubscribe();

    expect(changed).toEqual(['m1']);
    expect(result(conn)).toEqual({ status: 'interrupted', finished: 42, message: expect.stringMatching(/interrupted.*unverified/) as string });
    expect(attempts(conn)).toEqual([]);
    expect(conn.prepare('SELECT * FROM lead_watch').all()).toEqual([]);
    expect(mail(conn)).toEqual([]);
    expect(conn.prepare("SELECT listener FROM event_deliveries WHERE listener = 'lead'").all()).toEqual([]);
    expect(landMilestoneBranch).toHaveBeenCalledTimes(1);
  });
});

test('mail naming an occurrence already mailed is not written twice', () => {
  const conn = project();
  const send = () => conn.transaction(() => keepMail(conn, { runId: null, from: null, to: 'a', kind: 'report', body: 'Done', at: 1, eventKey: 'once' }));
  expect(send()).toEqual(expect.any(Number));
  expect(send()).toBeNull();
  expect(mail(conn)).toHaveLength(1);
});
