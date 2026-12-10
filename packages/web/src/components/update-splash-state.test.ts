import type { ServerLifecycle } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { formatCopyLog, initialSplashState, onElapsedTick, onHealthPoll, onWsDropped, type HealthPollResult, type SplashState } from './update-splash-state';

const UPDATING: ServerLifecycle = { type: 'server.lifecycle', mode: 'updating', fromVersion: '3.12.0', toVersion: '3.13.0', startedAt: 1, fromBootId: 'old-boot-1111' };
const REFUSED: HealthPollResult = { kind: 'network_error', reason: 'refused' };

const texts = (state: SplashState) => state.log.map((entry) => entry.text);

test('the opening lines name the real target version, or "latest" when the updater knew only a digest', () => {
  expect(texts(initialSplashState(UPDATING))).toEqual(['Update requested · v3.12.0 → v3.13.0', 'Pulling & preparing backup…']);
  expect(texts(initialSplashState({ ...UPDATING, toVersion: 'sha256:0123456789abcdef' }))).toEqual([
    'Update requested · v3.12.0 → latest',
    'Pulling & preparing backup…',
    'Target image sha256:0123456789abcdef',
  ]);
});

test('each stage is logged once: repeated failed or old-boot polls only move the check count', () => {
  let state = initialSplashState(UPDATING);
  state = onHealthPoll(state, { kind: 'ok', bootId: UPDATING.fromBootId, version: '3.12.0' }, 1_500);
  state = onHealthPoll(state, REFUSED, 3_000);
  state = onHealthPoll(state, { kind: 'http_error', status: 503 }, 4_500);
  for (let at = 6_000; at < 20_000; at += 1_500) state = onHealthPoll(state, REFUSED, at);

  expect(state.checks).toBe(13);
  expect(texts(state)).toEqual([
    'Update requested · v3.12.0 → v3.13.0',
    'Pulling & preparing backup…',
    'Previous server stopped · starting new container…',
    'Waiting for new server to answer…',
  ]);
});

test('a dropped socket followed by failed polls does not repeat the stopped line, and the new boot logs one online line', () => {
  let state = onWsDropped(initialSplashState(UPDATING), 2_000);
  state = onHealthPoll(state, REFUSED, 3_500);
  state = onHealthPoll(state, { kind: 'ok', bootId: 'new-boot-2222', version: '3.13.0' }, 5_000);

  expect(state.phase).toBe('done');
  expect(texts(state).slice(2)).toEqual(['Previous server stopped · starting new container…', 'Waiting for new server to answer…', 'v3.13.0 online · reloading…']);
});

test('slow escalation logs once however many polls and ticks follow, and a rollback is still detected', () => {
  let state = initialSplashState(UPDATING);
  state = onHealthPoll(state, { kind: 'ok', bootId: UPDATING.fromBootId, version: '3.12.0' }, 61_000);
  state = onElapsedTick(state, 62_000);
  state = onHealthPoll(state, REFUSED, 63_000);
  expect(texts(state).filter((text) => text === 'Taking longer than usual')).toHaveLength(1);

  state = onHealthPoll(state, { kind: 'ok', bootId: 'new-boot-2222', version: '3.12.0' }, 64_000);
  expect(state.phase).toBe('rollback');
  expect(formatCopyLog(state)).toContain('Rollback detected (boot new-boot, still v3.12.0)');
});
