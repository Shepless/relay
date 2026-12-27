import { WORKER_LIMITS } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { createLogRing } from './log-ring';

test('keeps only the latest lines within the line, length and answer limits', () => {
  const ring = createLogRing({ now: () => 0 });
  ring.add('first\n\nsecond');
  expect(ring.tail(10)).toEqual({ lines: ['1970-01-01T00:00:00.000Z first', '1970-01-01T00:00:00.000Z second'], truncated: false });
  for (let n = 0; n < WORKER_LIMITS.logLines; n += 1) ring.add(`line ${n}`);
  const all = ring.tail(WORKER_LIMITS.logLines + 5);
  expect(all.lines).toHaveLength(WORKER_LIMITS.logLines);
  expect(all).toMatchObject({ truncated: true });
  expect(all.lines[0]).toContain('line 0');
  expect(ring.tail(2).lines.map((line) => line.split(' ').slice(1).join(' '))).toEqual(['line 498', 'line 499']);

  for (let n = 0; n < 100; n += 1) ring.add('x'.repeat(5000));
  const long = ring.tail(WORKER_LIMITS.logLines);
  expect(long.lines.at(-1)).toHaveLength(WORKER_LIMITS.logLine);
  expect(long.lines.join('').length).toBeLessThanOrEqual(WORKER_LIMITS.logChars);
});

test('removes credentials, tokens and pairing codes before a line is kept', () => {
  const ring = createLogRing({ secrets: ['the-worker-credential'] });
  const secrets = [
    'the-worker-credential', 'abcdefgh12345678', 'hunter2pass', 'PAIRCODE123', 'ghp_abcdefghijklmnopqrstuvwxyz123456', 'sk-ant-REDACTEDabcdefghij', 'oauthcode99',
  ];
  ring.add(`failed with the-worker-credential
Authorization: Bearer abcdefgh12345678
fetching https://me:hunter2pass@example.com/repo
pairing code: PAIRCODE123
{"token":"ghp_abcdefghijklmnopqrstuvwxyz123456"}
key sk-ant-REDACTEDabcdefghij
callback /cb?code=oauthcode99&x=1
Job 1 failed: exit code 2`);
  const text = ring.tail(100).lines.join('\n');
  for (const secret of secrets) expect(text, secret).not.toContain(secret);
  expect(text).toContain('exit code 2');
});
