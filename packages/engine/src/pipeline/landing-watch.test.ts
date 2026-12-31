import { seedPrimaryLead } from '../views/fixture';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { landMilestoneBranch } from '../git/milestone-branch';
import { PipelineCoordinator } from './coordinator';
import { testProject } from './fixture';
import { keepMail } from './mail';

vi.mock('../git/milestone-branch', () => ({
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
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, model_id, state, created_at, updated_at) VALUES
    ('b', 'Reviewer', 'claude', 'opus', 'idle', 1, 1), ('c', 'Reviewer', 'claude', 'opus', 'idle', 1, 1)`);
  return conn;
}

/** An engine over `conn`, as a fresh process would be: it shares nothing with another but the database. */
function engine(conn: ReturnType<typeof testProject>) {
  const woken: string[] = [];
  const pipeline = new PipelineCoordinator({
    conn, steps: {} as never, settled: () => Promise.resolve(), release: {} as never, milestoneLanding: {} as never,
    snapshots: () => ({ workflows: { workflows: [], catalog: [] }, quota: { subscriptions: [] }, config: null }) as never,
    mergeQueue: { on: () => undefined as never, resume: () => undefined, awaitsSharedCheck: () => Promise.resolve(false) },
    worktrees: { recover: () => Promise.resolve(), stopMilestoneSetups: () => undefined } as never,
    onMail: (id) => woken.push(id),
  });
  open.push(pipeline);
  const land = (leadSessionId: string) => pipeline.handlers['release.landMilestone']({ milestoneId: 'm1' as never, mode: 'direct', async: true, leadSessionId: leadSessionId as never });
  return { pipeline, woken, land };
}

const mail = (conn: ReturnType<typeof testProject>) => conn.prepare('SELECT recipient_session_id AS recipient, body FROM agent_mail ORDER BY recipient_session_id').all();
const watched = (conn: ReturnType<typeof testProject>) => (conn.prepare('SELECT session_id AS id FROM lead_watch ORDER BY session_id').all() as { id: string }[]).map(({ id }) => id);

describe('a detached milestone landing', () => {
  test('stores its watchers before git starts, is shared, and mails whoever holds each watch when it ends', async () => {
    const conn = project();
    const { land, woken } = engine(conn);
    const atStart: string[][] = [];
    let finish!: (landed: Landed) => void;
    vi.mocked(landMilestoneBranch).mockImplementation(() => {
      atStart.push(watched(conn));
      return new Promise((resolve) => (finish = resolve));
    });

    await land('a');
    await land('b');
    await land('a');
    // A handover moves `b`'s watch to its successor.
    conn.db.exec("UPDATE lead_watch SET session_id = 'c' WHERE session_id = 'b'");
    finish({ ok: true, mode: 'direct', from: 'a'.repeat(40), to: 'b'.repeat(40), warning: '. Warning: main could not be pushed' } as Landed);
    await vi.waitFor(() => expect(woken).toHaveLength(2), { interval: 1 });

    expect(atStart).toEqual([['a']]);
    const body = 'Milestone "Engine" landed on the target branch (commits aaaaaaaaaaaa..bbbbbbbbbbbb). Warning: main could not be pushed';
    expect(mail(conn)).toEqual([{ recipient: 'a', body }, { recipient: 'c', body }]);
    expect(woken).toEqual(['a', 'c']);
    expect(conn.prepare('SELECT count(*) AS n FROM lead_background').get()).toEqual({ n: 0 });
  });

  test('one cut off by a restart is reported interrupted once, without running git again', async () => {
    const conn = project();
    const before = engine(conn);
    vi.mocked(landMilestoneBranch).mockImplementation((_deps, _id, _mode, signal) =>
      new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(new Error('aborted')))));
    await before.land('a');
    await before.pipeline.close();
    expect(mail(conn)).toEqual([]);

    const after = engine(conn);
    await after.pipeline.recover();
    after.pipeline.resume();
    after.pipeline.resume();
    await engine(conn).pipeline.recover();

    expect(mail(conn)).toEqual([{ recipient: 'a', body: expect.stringContaining('interrupted by an engine restart') as string }]);
    expect(after.woken).toEqual(['a']);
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
