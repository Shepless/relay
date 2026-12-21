import type { QuotaWindow } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { formatAccountParts, formatQuotaWindow, resetNote } from './format-tokens';

const NOW = 1_000_000;
const credits: QuotaWindow = { id: 'w', label: 'AI Credits', scope: null, usedPercent: 0, resetsAt: NOW + 60_000, status: null, polledAt: 0, unit: 'credits', usedValue: 62_056, limitValue: null };

test('only an unlimited window is a bare counter; a spent organization pool (no limit, not unlimited) draws its full meter', () => {
  expect(formatQuotaWindow({ ...credits, unlimited: true }, 0, NOW)).toMatchObject({ text: '62,056 AI credits used', percent: null });
  expect(formatQuotaWindow({ ...credits, usedPercent: 100, unlimited: false, status: 'exhausted' }, 100, NOW)).toMatchObject({ text: '62,056 AI credits used · 100%', percent: 100 });
});

test('a window whose reset has passed counts nothing used, and no longer repeats its stale status', () => {
  const stale: QuotaWindow = { ...credits, usedPercent: 100, unlimited: false, status: 'exhausted', resetsAt: NOW - 1 };
  expect(formatQuotaWindow(stale, 0, NOW)).toMatchObject({ text: '0 AI credits used · 0%', percent: 0 });
  expect(resetNote(stale, NOW)).toBeNull();
  expect(resetNote({ ...stale, resetsAt: NOW + 1 }, NOW)).toMatch(/^resets /);
  expect(resetNote({ ...stale, resetsAt: null }, NOW)).toBe('exhausted');
});

test('formatAccountParts shows a raw plan slug as its tier, drops unknown slugs and boilerplate org/email labels, and respects includePlan', () => {
  expect(formatAccountParts({ label: null, email: null, plan: 'custom_beta_slug' })).toEqual([]);
  expect(formatAccountParts({ label: 'Personal', email: 'me@example.test', plan: 'Max' })).toEqual(['Personal', 'Max']);
  expect(formatAccountParts({ label: 'Personal', email: 'me@example.test', plan: 'prolite' }, true)).toEqual(['Personal', 'me@example.test', 'Pro']);
  expect(formatAccountParts({ label: 'Pro', email: null, plan: 'pro' })).toEqual(['Pro']);
  expect(formatAccountParts({ label: "me@example.test's Organization", email: 'me@example.test', plan: 'default_claude_max_20x' }, true, false)).toEqual(['me@example.test']);
  expect(formatAccountParts({ label: "me@example.test’s Organization", email: 'me@example.test', plan: 'Max 20x' }, false, false)).toEqual([]);
  expect(formatAccountParts({ label: 'me@example.test', email: 'me@example.test', plan: 'Ultra' }, true, false)).toEqual(['me@example.test']);
  expect(formatAccountParts({ label: 'Pro', email: null, plan: 'Pro' }, false, false)).toEqual([]);
});
