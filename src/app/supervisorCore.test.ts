import * as assert from 'node:assert/strict';
import { buildProjectsSnapshot, EngineCoordinator, recordEngineCrash, type CoordinatedEngine } from './supervisorCore';

interface FakeEngine extends CoordinatedEngine {
  id: string;
  sent: unknown[];
}

function makeEngine(id: string, up = true): FakeEngine {
  return {
    id,
    entry: { id, name: id, root: `/tmp/${id}`, addedAt: 1 },
    up,
    needs: 0,
    kinds: {},
    working: 0,
    problem: null,
    sent: [],
  };
}

suite('Shared EngineCoordinator (Electron + relay-server SSOT)', () => {
  test('elects one live reader, shares readings across engines, and replays to late joiners', () => {
    const coord = new EngineCoordinator<FakeEngine>(
      (eng, msg) => {
        eng.sent.push(msg);
        return true;
      },
      () => 1,
    );
    const a = makeEngine('alpha', true);
    const b = makeEngine('beta', true);
    const c = makeEngine('gamma', false);

    assert.equal(coord.pickReader([a, b], [a, b, c]), a);
    assert.deepEqual(a.sent.at(-1), { type: 'reader', reader: true });
    assert.deepEqual(b.sent.at(-1), { type: 'reader', reader: false });

    const reading = { kind: 'models' as const, runner: 'claude', at: 100, models: [] };
    coord.shareReading(reading, a, [a, b, c]);
    assert.deepEqual(b.sent.at(-1), { type: 'reading', reading });

    // Late joiner gets replay
    coord.replayReadingsTo(c);
    assert.deepEqual(c.sent.at(-1), { type: 'reading', reading });

    // When reader exits, pickReader promotes the next live engine
    a.up = false;
    coord.forgetEngine(a);
    assert.equal(coord.pickReader([a, b], [a, b, c]), b);
    assert.deepEqual(b.sent.at(-1), { type: 'reader', reader: true });
  });

  test('enforces global test-slot queue and releases slots cleanly on forgetEngine', () => {
    const coord = new EngineCoordinator<FakeEngine>(
      (eng, msg) => {
        eng.sent.push(msg);
        return true;
      },
      () => 1,
    );
    const a = makeEngine('alpha', true);
    const b = makeEngine('beta', true);

    coord.handleTestSlot(a, 1, 'take', 'alpha tests', 'alpha');
    coord.handleTestSlot(b, 2, 'take', 'beta tests', 'beta');
    assert.deepEqual(a.sent.at(-1), { type: 'testSlot', id: 1, granted: true });
    assert.equal((b.sent.at(-1) as { granted?: boolean; behind?: string }).granted, undefined);

    // Dropping a frees the slot for b immediately
    coord.forgetEngine(a);
    assert.deepEqual(b.sent.at(-1), { type: 'testSlot', id: 2, granted: true });
  });

  test('tracks 60-second crash-loop window and builds consistent projects snapshots', () => {
    let history: number[] = [];
    for (let i = 0; i < 3; i++) {
      const res = recordEngineCrash(history, 100_000 + i * 1000);
      history = res.next;
      assert.equal(res.crashedOut, false);
    }
    const fourth = recordEngineCrash(history, 105_000);
    assert.equal(fourth.crashedOut, true);
    // Crashes older than 60s expire
    const later = recordEngineCrash(fourth.next, 200_000);
    assert.equal(later.crashedOut, false);
    assert.equal(later.next.length, 1);

    const a = makeEngine('alpha', true);
    a.needs = 2;
    const snap = buildProjectsSnapshot({
      shown: 'alpha',
      project: 'alpha',
      listed: [a.entry!, { id: 'missing', name: 'missing', root: '/tmp/missing', addedAt: 2 }],
      removed: [],
      engineFor: (id) => (id === 'alpha' ? a : undefined),
      includeMissing: false,
      lastSaid: { at: 5000, text: 'Done' },
      saidTtlMs: 10_000,
      now: 9000,
    });
    assert.equal(snap.projects.length, 1);
    assert.equal(snap.projects[0].needs, 2);
    assert.deepEqual(snap.said, { at: 5000, text: 'Done' });
  });
});
