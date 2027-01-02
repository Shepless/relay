import type { GithubPrDetail } from '@relay-v3/contract';
import { describe, expect, it } from 'vitest';
import { prSnapshot } from './github-snapshot';

const author = (login: string, kind: 'team' | 'bot' | 'outsider') => ({ login, kind, outsider: kind === 'outsider', label: null });
const thread = { id: 'T1', line: 12, startLine: 10, outdated: true, diffHunk: ['@@ -1,6 +1,6 @@', ' a', ' b', '-c', '+d', ' e'].join('\n') };
const item = (id: string, login: string, kind: 'team' | 'bot' | 'outsider', body: string, extra: object = {}) =>
  ({ id, author: author(login, kind), body, at: `2026-01-01T00:00:0${id}Z`, editedAt: null, kind: 'thread', path: 'a.go', verdict: null, thread, ...extra });
const detail = {
  number: 7, title: 'T', state: 'OPEN', url: 'u', branch: 'b', headOid: 'abcdef0123456789', author: author('me', 'team'), mine: true, fork: false, baseBranch: 'main', canPush: true, conflicting: false, failedChecks: [],
  items: [item('1', 'maint', 'team', 'please rename'), item('2', 'dep[bot]', 'bot', 'ok'), item('3', 'rando', 'outsider', 'also this'),
    item('4', 'maint', 'team', 'LGTM-ish', { kind: 'review', thread: null, path: null, verdict: 'CHANGES_REQUESTED' })],
} as unknown as GithubPrDetail;

describe('prSnapshot review comments', () => {
  it('groups replies under one thread header with lines, short hunk, roles, and a review verdict; outsider text needs a tick', () => {
    const { markdown, outsiderText } = prSnapshot(detail, 'github_review', new Set());
    expect(markdown).toContain('### a.go:10-12 (unresolved, outdated)');
    expect(markdown).toContain("```diff\n b\n-c\n+d\n e\n```");
    expect(markdown).not.toContain('@@');
    expect(markdown).toMatch(/\*\*maint\*\* \(team, [^)]+\)\n\n> please rename/);
    expect(markdown).toContain('**dep[bot]** (bot,');
    expect(markdown).toContain('(review — CHANGES_REQUESTED)');
    expect(markdown).not.toContain('also this');
    expect(markdown).toContain('1 comment from outside contributors left out');
    expect(outsiderText).toBe(false);
    expect(prSnapshot(detail, 'github_review', new Set(['3'])).markdown).toContain('**rando** (outside contributor,');
  });

  it('keeps every comment and failing check, and says exactly how many', () => {
    const items = Array.from({ length: 130 }, (_, i) => item(`c${i}`, 'maint', 'team', `note-${i}.`, { kind: 'comment', thread: null, path: null }));
    const failedChecks = Array.from({ length: 120 }, (_, i) => ({ name: `job-${i}.`, runId: i, url: null, annotations: [] }));
    const big = { ...detail, items, failedChecks } as unknown as GithubPrDetail;
    const review = prSnapshot(big, 'github_review', new Set()).markdown;
    expect(review).toContain('## Review comments (130)');
    expect(review).toContain('note-0.');
    const ci = prSnapshot(big, 'github_ci', new Set()).markdown;
    expect(ci).toContain('## Failing checks (120)');
    expect(ci).toContain('job-119.');
  });
});
