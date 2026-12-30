import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  deliveryProblem, GITHUB_WEBHOOK_EVENTS, GITHUB_WEBHOOK_MAX_BYTES, GITHUB_WEBHOOK_PROBLEMS, GITHUB_WEBHOOK_STATES, githubWebhookNotice, githubWebhookTarget, githubWebhookUrl, hookNeedsUpdate,
  normalizePublicUrl, parseHook, parseHookList, webhookStatus,
} from './github-webhooks';

// Verbatim captures, minified only. Events: GitHub's published examples (octokit/webhooks payload-examples). `mergedPull`
// and `pullIssue` are read-only REST captures of cli/cli#15446; `forkRunFailed` is vitejs/vite check run 163268702783
// from a fork, which GitHub sends with an empty `pull_requests`. `hooks.listed` and `hooks.notAdmin` are signed-in
// `gh api --include` captures (status + body) of an administered repository with no hooks yet and of cli/cli, which
// answers a non-admin with 404; `hooks.documentedHook` is GitHub's documented hook item, as no live hook exists yet.
const fixture = (name: string): Record<string, Record<string, unknown>> => JSON.parse(readFileSync(new URL(`./fixtures/github/webhook-${name}.json`, import.meta.url), 'utf8'));
const pulls = fixture('pull-request');
const checks = fixture('checks');
const misc = fixture('push-ping');
const hooks = fixture('hooks');
const cliRepo = (pulls.mergedPull!.base as { repo: unknown }).repo;
const WANT = 'https://relay.example.com/api/webhooks/github';

describe('githubWebhookTarget', () => {
  it('each captured event addresses its pull request, commit or repository', () => {
    expect(githubWebhookTarget('pull_request', pulls.opened)).toMatchObject({ repo: 'Codertocat/Hello-World', prNumbers: [2], discover: true, wholeRepo: false });
    expect(githubWebhookTarget('pull_request', pulls.closed)).toMatchObject({ prNumbers: [2], discover: false, wholeRepo: false });
    expect(githubWebhookTarget('pull_request', { action: 'closed', number: 15446, pull_request: pulls.mergedPull, repository: cliRepo }))
      .toMatchObject({ repo: 'cli/cli', prNumbers: [15446], wholeRepo: true, discover: false });
    expect(githubWebhookTarget('pull_request_review', pulls.review)?.prNumbers).toEqual([2]);
    expect(githubWebhookTarget('pull_request_review_comment', pulls.reviewComment)?.prNumbers).toEqual([2]);
    expect(githubWebhookTarget('issue_comment', { action: 'created', issue: pulls.pullIssue, repository: cliRepo })?.prNumbers).toEqual([15446]);
    expect(githubWebhookTarget('check_run', checks.runFailed)).toMatchObject({ prNumbers: [2], headSha: 'ec26c3e57ca3a959ca5aad62de7213c562f8c821' });
    expect(githubWebhookTarget('check_suite', checks.suiteDone)).toMatchObject({ prNumbers: [2], headSha: 'ec26c3e57ca3a959ca5aad62de7213c562f8c821' });
    expect(githubWebhookTarget('status', checks.status)).toMatchObject({ prNumbers: [], headSha: '6113728f27ae82c7b1a177c8d03f9e96e0adf246' });
    expect(githubWebhookTarget('push', misc.pushDefault)).toMatchObject({ wholeRepo: true, prNumbers: [] });
    expect(githubWebhookTarget('ping', misc.ping)).toMatchObject({ ping: true, hookId: 109948940, repo: 'Octocoders/Hello-World' });
    expect(githubWebhookTarget('push', misc.pushTag)).toBeNull();
    expect(githubWebhookTarget('star', {})).toBeNull();
  });

  it('a failed check from a fork names no pull request, so it is found by commit alone', () => {
    expect(githubWebhookTarget('check_run', { action: 'completed', check_run: checks.forkRunFailed }))
      .toMatchObject({ prNumbers: [], headSha: '2d4b55003f8e81d4590e3e4cd04ed7eb8ea2ebfc' });
  });

  it('a passing or unfinished check addresses nothing', () => {
    expect(githubWebhookTarget('check_run', checks.runPassed)).toBeNull();
    expect(githubWebhookTarget('check_run', checks.runQueued)).toBeNull();
    expect(githubWebhookTarget('check_suite', checks.suiteRequested)).toBeNull();
  });

  it('an issue comment that is not on a pull request addresses nothing', () => {
    expect(githubWebhookTarget('issue_comment', pulls.issueCommentOnIssue)).toBeNull();
  });

  it('only discovers pull requests opened by the signed-in user, or when either side is unknown', () => {
    expect(githubWebhookTarget('pull_request', pulls.opened, 'codertocat')?.discover).toBe(true);
    expect(githubWebhookTarget('pull_request', pulls.opened, 'someone-else')?.discover).toBe(false);
    expect(githubWebhookTarget('pull_request', pulls.opened, null)?.discover).toBe(true);
  });
});

describe('normalizePublicUrl', () => {
  it('refuses http, paths and credentials', () => {
    expect(normalizePublicUrl('https://relay.example.com/')).toEqual({ ok: true, value: 'https://relay.example.com' });
    expect(normalizePublicUrl(' https://relay.example.com:8443 ')).toEqual({ ok: true, value: 'https://relay.example.com:8443' });
    for (const bad of [
      'http://relay.example.com', 'relay.example.com', 'https://relay.example.com/app', 'https://relay.example.com?a=1', 'https://relay.example.com/#x',
      'https://u:p@relay.example.com', 'https://', 'https://relay.example.com/app/..', 'https://relay.example.com/%2e', 'https://relay.example.com//',
      'https://relay.example.com\\', 'https://relay.example.com\\app', 'https:///relay.example.com',
    ]) {
      expect(normalizePublicUrl(bad).ok, bad).toBe(false);
    }
    expect(githubWebhookUrl('https://relay.example.com')).toBe(WANT);
    expect(GITHUB_WEBHOOK_MAX_BYTES).toBe(1_048_576);
  });
});

describe('hooks', () => {
  const captured = hooks.documentedHook;

  it('reads GitHub hook records and spots the ones to update', () => {
    const list = parseHookList([captured]);
    expect(list).toEqual([{
      id: 12345678, active: true, events: ['push', 'pull_request'], url: 'https://example.com/webhook', contentType: 'json', insecureSsl: false,
      lastResponse: { code: null, status: 'unused', message: null },
    }]);
    expect(hooks.listed!.status).toBe(200);
    expect(parseHookList(hooks.listed!.body)).toEqual([]);
    expect(hooks.notAdmin!.status).toBe(404);
    expect(parseHookList(hooks.notAdmin!.body)).toEqual([]);
    expect(hookNeedsUpdate(list[0]!, WANT)).toBe(true);
    const current = parseHook({ ...captured, events: [...GITHUB_WEBHOOK_EVENTS], config: { content_type: 'json', insecure_ssl: '0', url: WANT } })!;
    expect(hookNeedsUpdate(current, WANT)).toBe(false);
    expect(hookNeedsUpdate(current, 'https://other.example.com/api/webhooks/github')).toBe(true);
  });

  it('deliveryProblem maps response codes, reads connection wording in status or message, and ignores 413', () => {
    const problem = (last_response: unknown) => deliveryProblem(parseHook({ ...captured, last_response })!.lastResponse);
    const code = (c: number) => problem({ code: c, status: 'active', message: 'x' });
    expect(problem(undefined)).toBeNull();
    expect(problem(captured!.last_response)).toBeNull();
    expect(code(204)).toBeNull();
    expect(code(413)).toBeNull();
    for (const c of [301, 302, 401, 403]) expect(code(c)).toBe('delivery_blocked');
    expect(code(0)).toBe('delivery_unreachable');
    expect(code(500)).toBe('delivery_failed');
    expect(problem({ code: null, status: null, message: 'Connection refused' })).toBe('delivery_unreachable');
    expect(problem({ code: null, status: 'failed to connect to host', message: null })).toBe('delivery_unreachable');
    expect(problem({ code: null, status: 'misconfigured', message: null })).toBeNull();
  });
});

describe('githubWebhookNotice', () => {
  const status = (state: (typeof GITHUB_WEBHOOK_STATES)[number], problem: (typeof GITHUB_WEBHOOK_PROBLEMS)[number] | null = null) => ({ state, problem });

  it('words every state once and every problem, and never offers polling', () => {
    const titles = new Set<string>();
    for (const state of GITHUB_WEBHOOK_STATES) {
      const notice = githubWebhookNotice(status(state));
      if (state === 'off' || state === 'verified') expect(notice).toBeNull();
      else titles.add(notice!.title);
    }
    for (const problem of GITHUB_WEBHOOK_PROBLEMS) titles.add(githubWebhookNotice(status('blocked', problem))!.title);
    expect(titles.size).toBe(GITHUB_WEBHOOK_STATES.length - 2 + GITHUB_WEBHOOK_PROBLEMS.length);
    expect(githubWebhookNotice(status('blocked', 'delivery_blocked'))!.description).toContain('/api/webhooks/github');
    expect([...titles].join(' ')).not.toMatch(/poll/i);
  });

  it('status schema accepts a complete status', () => {
    const full = { repo: 'cli/cli', state: 'verified', instant: true, problem: null, detail: null, webhookUrl: 'https://r.example.com/api/webhooks/github', bypassPath: '/api/webhooks/github', hookId: 1, lastDeliveryAt: 1, lastSyncAt: 1, lastResponseCode: 200, sharedProjects: 1 };
    expect(webhookStatus.safeParse(full).ok).toBe(true);
  });
});
