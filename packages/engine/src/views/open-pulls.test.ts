import { engineToServer } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { testEngine } from './fixture';

test('paged-101-pr-sync counts only watchable links and restarts from the first key on drain', async () => {
  const { conn, session, sent, remove } = testEngine();
  try {
    conn.db.exec(`WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n < 103)
      INSERT INTO slices(id, title, position, created_at, updated_at, pr_state, pr_number, pr_url, delivery_branch)
      SELECT 's'||n, 'PR '||n, n, 1, 1, 'open', n,
        CASE WHEN n = 2 THEN 'invalid' ELSE 'https://github.com/o/r/pull/'||n END,
        CASE WHEN n = 3 THEN '' ELSE 'b'||n END FROM numbers`);
    await session.receive({ type: 'lifecycle.wake', projectId: 'p1' });
    await session.drain();
    const frames = sent.map(frame => engineToServer.parse(frame)).filter(frame => frame.type === 'sync.summary');
    expect(frames.map(frame => frame.pullPage)).toEqual([
      { generation: 1, offset: 0, total: 101 }, { generation: 1, offset: 100, total: 101 },
      { generation: 2, offset: 0, total: 101 }, { generation: 2, offset: 100, total: 101 },
    ]);
    expect(frames.slice(0, 2).flatMap(frame => frame.openPulls?.map(p => p.prNumber))).toEqual([1, ...Array.from({ length: 100 }, (_, i) => i + 4)]);
  } finally {
    await remove();
  }
});
