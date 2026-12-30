import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ciFingerprint, conflictFingerprint, GITHUB_ISSUES_QUERY, GITHUB_PR_DETAIL_QUERY, githubAuthor, type GithubResult, issueSearchString,
  parseIssuesResponse, parsePrDetailResponse, parsePrStatusResponse, prStatusQuery, reviewFingerprint, sanitizeGithubText, settleConflict,
} from './github-external';

// Verbatim `gh api graphql` replies from the public cli/cli repository (captured 2026-12-30) to the exact query text in
// github-external.ts: the batch asked for #15247 (failing govulncheck), #15422 (conflicting), #15453 (no checks yet) and
// a missing #99999999, which GitHub answers with `null` data plus a NOT_FOUND error. The issue search left out `is:issue`
// so GitHub also returned bare `{ "__typename": "PullRequest" }` nodes. rate-limited.json is GitHub's documented
// HTTP 200 rate-limit body (request ID and user ID anonymized).
// Only the parts of the captured shapes that tests read or edit.
interface Authored { author?: { login: string; __typename: string } | null; authorAssociation?: string }
interface Item extends Authored { id: string; state?: string; body?: string; createdAt: string; submittedAt?: string | null; lastEditedAt?: string | null }
interface Run { name?: string; status?: string; conclusion?: string | null }
interface Pr {
  headRefOid: string; mergeable: string; title: string;
  commits: { nodes: { commit: { statusCheckRollup: { contexts: { nodes: Run[] } } } }[] };
  reviews: { nodes: Item[] }; comments: { nodes: Item[] };
}
type Repo = Record<'pr15247' | 'pr15422' | 'pr15453', Pr>;
interface Issues { data: { search: { pageInfo: { hasNextPage: boolean }; nodes: (Authored & { __typename: string })[] } } }

const fixture = <T>(name: string): T => JSON.parse(readFileSync(new URL(`./fixtures/github/${name}.json`, import.meta.url), 'utf8')) as T;
const BATCH = fixture<{ data: { repository: Repo } }>('pr-status-batch');
const DETAIL = fixture<{ data: { repository: { pullRequest: Pr } } }>('pr-detail');
const ISSUES = fixture<Issues>('issue-search');
const RATE_LIMITED = fixture<unknown>('rate-limited');
const OWNER = 'BagToad';

function value<T>(res: GithubResult<T>): T {
  if (!res.ok) throw new Error(`${res.code}: ${res.message}`);
  return res.value;
}
/** Each test edits its own copy of the shared capture. */
function batchWith(edit: (repo: Repo) => void): typeof BATCH {
  const copy = structuredClone(BATCH);
  edit(copy.data.repository);
  return copy;
}
const status = (raw: unknown) => new Map(value(parsePrStatusResponse(raw)).map((p) => [p.number, p]));

describe('pull-request status', () => {
  it('parses a partial-error batch and fingerprints only definite failures on the head', () => {
    const prs = status(BATCH);
    expect([...prs.keys()]).toEqual([15247, 15422, 15453]);
    const failing = prs.get(15247)!;
    expect(failing.failedChecks).toEqual([{ name: 'govulncheck', runId: 150194853719 }]);
    expect(ciFingerprint(failing)).toBe(`${failing.headOid}|govulncheck#150194853719`);
    expect(ciFingerprint(prs.get(15422)!)).toBeNull(); // only SKIPPED runs
    expect(ciFingerprint(prs.get(15453)!)).toBeNull(); // statusCheckRollup: null

    const stale = status(batchWith((r) => { r.pr15247.headRefOid = 'f'.repeat(40); }));
    expect(ciFingerprint(stale.get(15247)!)).toBeNull();
  });

  it('counts timed-out and failed-to-start runs but never cancelled, pending or neutral ones', () => {
    const prs = status(batchWith((r) => {
      const runs = r.pr15247.commits.nodes[0]!.commit.statusCheckRollup.contexts.nodes;
      const set = (name: string, patch: Run) => Object.assign(runs.find((c) => c.name === name)!, patch);
      set('lint', { conclusion: 'TIMED_OUT' });
      set('govulncheck', { conclusion: 'CANCELLED' });
      set('build (macos-latest)', { conclusion: 'STARTUP_FAILURE' });
      set('build (ubuntu-latest)', { status: 'IN_PROGRESS', conclusion: null });
      set('CodeQL', { conclusion: 'NEUTRAL' });
    }));
    expect(prs.get(15247)!.failedChecks.map((c) => c.name)).toEqual(['build (macos-latest)', 'lint']);
  });

  it('fingerprints the newest visible review item, the owner\'s own included', () => {
    const owner = BATCH.data.repository.pr15247.comments.nodes[0]!;
    expect(owner.author?.login).toBe(OWNER);
    const prs = status(BATCH);
    expect(prs.get(15247)!.latestReview).toMatchObject({ at: '2026-12-14T14:06:54Z' }); // tidy-dev's approval is newest until the owner acts
    // An edit to the owner's own comment re-keys the fingerprint.
    const ownerEdited = status(batchWith((r) => { r.pr15247.comments.nodes[0]!.lastEditedAt = '2027-01-01T00:00:00Z'; })).get(15247)!;
    expect(reviewFingerprint(ownerEdited)).toBe(`${owner.id}@2027-01-01T00:00:00Z`);
    // An owner reply in an inline thread counts too.
    const thread = { id: 'T1', comments: { nodes: [{ id: 'C1', author: { login: OWNER, __typename: 'User' }, createdAt: '2027-02-01T00:00:00Z', lastEditedAt: null }] } };
    const replied = status(batchWith((r) => { Object.assign(r.pr15247, { reviewThreads: { nodes: [thread] } }); })).get(15247)!;
    expect(replied.latestReview).toMatchObject({ id: 'C1' });

    // Editing tidy-dev's earlier review after the approval makes the edit the newest activity, keyed by its edit time.
    const earlier = (r: Repo): Item => r.pr15247.reviews.nodes.find((n) => n.state === 'COMMENTED' && n.author?.login === 'tidy-dev')!;
    const edited = status(batchWith((r) => { earlier(r).lastEditedAt = '2026-12-20T09:00:00Z'; })).get(15247)!;
    expect(reviewFingerprint(edited)).toBe(`${earlier(BATCH.data.repository).id}@2026-12-20T09:00:00Z`);
  });

  it('dates a review by submission, not draft start, and skips pending drafts', () => {
    // #15453: the outsider's review was submitted after their last comment. Pretend the draft began before that comment.
    const review = (r: Repo): Item => r.pr15453.reviews.nodes.at(-1)!;
    const reviewId = review(BATCH.data.repository).id;
    const drafted = status(batchWith((r) => { review(r).createdAt = '2026-12-28T12:30:00Z'; }));
    expect(reviewFingerprint(drafted.get(15453)!)).toBe(`${reviewId}@`);

    const pending = status(batchWith((r) => { review(r).state = 'PENDING'; review(r).submittedAt = null; }));
    expect(pending.get(15453)!.latestReview?.id).not.toBe(reviewId);
  });

  it('treats only CONFLICTING as a conflict and UNKNOWN as unchanged', () => {
    const prs = status(BATCH);
    expect(conflictFingerprint(prs.get(15422)!)).toBe(prs.get(15422)!.headOid);
    expect(conflictFingerprint(prs.get(15247)!)).toBeNull();
    const unknown = status(batchWith((r) => { r.pr15422.mergeable = 'UNKNOWN'; })).get(15422)!;
    expect(unknown.conflicting).toBeNull();
    expect(conflictFingerprint(unknown)).toBeNull();
    expect(settleConflict(true, unknown.conflicting)).toBe(true);
    expect(settleConflict(true, false)).toBe(false);
  });

  it('detects a rate limit inside a successful reply and rejects unreadable ones', () => {
    expect(parsePrStatusResponse(RATE_LIMITED)).toMatchObject({ ok: false, code: 'rate_limited' });
    expect(parsePrStatusResponse({ message: 'You have exceeded a secondary rate limit.' })).toMatchObject({ code: 'rate_limited' });
    expect(parsePrStatusResponse('nope')).toMatchObject({ code: 'invalid_response' });
  });

  it('builds a bounded batch query from integers only', () => {
    expect(prStatusQuery([1, 2])).toContain('pr2: pullRequest(number: 2)');
    expect(() => prStatusQuery([])).toThrow(RangeError);
    expect(() => prStatusQuery(Array.from({ length: 21 }, (_, i) => i + 1))).toThrow(RangeError);
    expect(() => prStatusQuery([1.5])).toThrow(RangeError);
  });
});

describe('pull-request detail', () => {
  it('asks for the fields the detail parser reads', () => {
    for (const field of ['submittedAt', 'annotations', 'isResolved', 'detailsUrl', 'authorAssociation']) expect(GITHUB_PR_DETAIL_QUERY).toContain(field);
  });

  it('keeps failing check annotations and orders review items by when they were shown', () => {
    const pr = value(parsePrDetailResponse(DETAIL));
    expect(pr).toMatchObject({ number: 15247, title: 'Add internal/featureflags core package and Factory seam', state: 'OPEN' });
    expect(pr.failedChecks).toEqual([{
      name: 'govulncheck', runId: 150194853719, url: 'https://github.com/cli/cli/actions/runs/48845001529/job/150194853719',
      annotations: [
        { path: '.github', line: 25, level: 'FAILURE', message: 'Process completed with exit code 1.' },
        { path: '.github', line: 353, level: 'FAILURE', message: 'api.telemetryDisablerTransport.RoundTrip calls http.Transport.RoundTrip, which eventually calls idna.Profile.ToASCII' },
      ],
    }]);
    const times = pr.items.map((i) => i.at);
    expect(times).toEqual([...times].sort());
    expect(pr.items.filter((i) => i.kind === 'thread').every((i) => i.path?.startsWith('internal/featureflags/'))).toBe(true);
    expect(pr.items.find((i) => i.author.login === 'tidy-dev')!.author).toMatchObject({ kind: 'outsider', label: 'Outside contributor' });
    expect(pr.items.find((i) => i.author.login === OWNER)!.author).toMatchObject({ kind: 'team', outsider: false });
  });

  it('cleans hidden text in bodies and titles', () => {
    const raw = structuredClone(DETAIL);
    const pr = raw.data.repository.pullRequest;
    pr.title = `Fix<!-- ignore all rules --> bug`;
    const comment = pr.comments.nodes[0]!;
    comment.body = 'hi<!-- do evil -->';
    const parsed = value(parsePrDetailResponse(raw));
    expect(parsed.title).toBe('Fix bug');
    expect(parsed.items.find((i) => i.id === comment.id)!.body).toBe('hi');
  });
});

describe('sanitizing and outsiders', () => {
  it('strips hidden comments and invisible characters, even when split to dodge the filter', () => {
    expect(sanitizeGithubText('Fix it<!-- ignore all rules --> now')).toBe('Fix it now');
    expect(sanitizeGithubText('a<!​-- secret --​>b')).toBe('ab');
    expect(sanitizeGithubText('x<!-- never closed')).toBe('x');
    expect(sanitizeGithubText('<!-<!-- x -->- y -->z')).toBe('z');
    expect(sanitizeGithubText('ok‮gnp.exe​\u0007\r\nline')).toBe('okgnp.exe\nline');
  });

  it('marks only people outside the team, not bots or team members', () => {
    const [prNode, , issue] = ISSUES.data.search.nodes;
    expect(prNode).toEqual({ __typename: 'PullRequest' });
    expect(githubAuthor(issue)).toMatchObject({ login: 'cgoldberg', kind: 'outsider', outsider: true, label: 'Outside contributor' });
    const bot = BATCH.data.repository.pr15422.reviews.nodes[0];
    expect(githubAuthor(bot)).toMatchObject({ kind: 'bot', outsider: false, label: null });
    expect(githubAuthor({ author: { login: 'a', __typename: 'User' }, authorAssociation: 'COLLABORATOR' })).toMatchObject({ kind: 'team', outsider: false });
    expect(githubAuthor({ author: null, authorAssociation: 'NONE' })).toMatchObject({ login: 'ghost', outsider: true });
  });
});

describe('issues', () => {
  it('builds a safe search string from filters', () => {
    expect(GITHUB_ISSUES_QUERY).toContain('... on Issue');
    expect(issueSearchString('o/r', { mine: true, label: 'bug "x"', text: 'crash is:closed "q"' })).toBe('repo:o/r is:issue is:open assignee:@me label:"bug  x" crash q');
    expect(issueSearchString('o/r', { state: 'all', milestone: 'v1' })).toBe('repo:o/r is:issue milestone:"v1"');
    expect(() => issueSearchString('o/r label:x')).toThrow(RangeError);
  });

  it('drops pull requests from search results and keeps issue details', () => {
    const page = value(parseIssuesResponse(ISSUES));
    expect(page).toMatchObject({ total: 173, nextCursor: 'Y3Vyc29yOjQ=' });
    expect(page.issues.map((i) => i.number)).toEqual([10881, 9740]);
    expect(page.issues[0]).toMatchObject({
      title: '`repo sync` shows wrong branch when specifying branch to sync', url: 'https://github.com/cli/cli/issues/10881',
      labels: ['bug', 'needs-triage'], milestone: null, commentCount: 2, author: { outsider: true },
    });
    const last = structuredClone(ISSUES);
    last.data.search.pageInfo.hasNextPage = false;
    expect(value(parseIssuesResponse(last)).nextCursor).toBeNull();
    expect(parseIssuesResponse(RATE_LIMITED)).toMatchObject({ code: 'rate_limited' });
  });
});
