import * as assert from 'node:assert/strict';
import { ReadingsCache } from './readingsCache';

suite('Multi-engine readings cache', () => {
  test('a partial usage event never overwrites a cached full usage reading and replays after it', () => {
    const cache = new ReadingsCache();
    const full = { kind: 'usage', runnerKind: 'claude', limits: [{ label: '5-hour limit', usedPercent: 20 }, { label: 'Weekly limit', usedPercent: 40 }], full: true };
    const partial = { kind: 'usage', runnerKind: 'claude', limits: [{ label: '5-hour limit', usedPercent: 100, status: 'rejected' }], full: false };

    cache.record(full);
    cache.record(partial);
    assert.deepEqual(cache.replay(), [full, partial]);
  });

  test('a newer full usage reading supersedes an older partial event for the same runner without touching other runners', () => {
    const cache = new ReadingsCache();
    const claudeFull1 = { kind: 'usage', runnerKind: 'claude', limits: [{ label: 'Weekly limit', usedPercent: 40 }], full: true };
    const claudeEvent = { kind: 'usage', runnerKind: 'claude', limits: [{ label: '5-hour limit', usedPercent: 100 }], full: false };
    const codexEvent = { kind: 'usage', runnerKind: 'codex', limits: [{ label: '5-hour limit', usedPercent: 100 }], full: false };
    const offered = { kind: 'offered', name: 'Claude Code', options: [], at: 100 };
    const claudeFull2 = { kind: 'usage', runnerKind: 'claude', limits: [{ label: '5-hour limit', usedPercent: 5 }, { label: 'Weekly limit', usedPercent: 41 }], full: true };

    cache.record(claudeFull1);
    cache.record(claudeEvent);
    cache.record(codexEvent);
    cache.record(offered);
    cache.record(claudeFull2);

    assert.deepEqual(cache.replay(), [claudeFull2, offered, codexEvent]);
  });
});
