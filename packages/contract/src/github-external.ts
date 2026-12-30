// Pure GitHub reading rules: fixed GraphQL queries, response parsers, alert fingerprints and a text sanitizer.
// No network, no storage: callers pass in raw JSON and get clean values or a typed failure.

const GITHUB_PR_BATCH_MAX = 20;
const TEAM = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

// ---------- text safety ----------

/** Zero-width, bidi, soft-hyphen, BOM, tag characters and C0/C1 controls other than tab and newline. */
const INVISIBLE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]|\uDB40[\uDC00-\uDC7F]/g;
const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;

/** Strips invisible characters first so a split marker such as `<!<ZWSP>--` cannot hide a comment, then drops hidden comments. */
export function sanitizeGithubText(text: string): string {
  let out = text.replace(/\r\n?/g, '\n').replace(INVISIBLE, '');
  for (let prev = ''; prev !== out; ) {
    prev = out;
    out = out.replace(HTML_COMMENT, '');
  }
  return out.trim();
}

type GithubAuthorKind = 'team' | 'bot' | 'outsider';
export interface GithubAuthor { login: string; kind: GithubAuthorKind; outsider: boolean; label: string | null }

type AuthoredNode = { author?: { login?: string; __typename?: string } | null; authorAssociation?: string };

function authorKind(login: string, node: AuthoredNode | null | undefined): GithubAuthorKind {
  if (node?.author?.__typename === 'Bot' || login.endsWith('[bot]')) return 'bot';
  return TEAM.has(node?.authorAssociation ?? '') ? 'team' : 'outsider';
}

export function githubAuthor(node: AuthoredNode | null | undefined): GithubAuthor {
  const login = sanitizeGithubText(node?.author?.login ?? '') || 'ghost';
  const kind = authorKind(login, node);
  return { login, kind, outsider: kind === 'outsider', label: kind === 'outsider' ? 'Outside contributor' : null };
}

// ---------- failures ----------

type GithubFailure = { ok: false; code: 'rate_limited' | 'invalid_response' | 'github_error'; message: string };
export type GithubResult<T> = { ok: true; value: T } | GithubFailure;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null);
const arr = (v: unknown): Json[] => (Array.isArray(v) ? v.map(obj).filter((x): x is Json => x !== null) : []);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const nodes = (v: unknown): Json[] => arr(obj(v)?.nodes);

/** GitHub answers rate limits with HTTP 200 and an `errors` list (or `gh` exit 0), so the body decides, not the status. */
export function bodyFailure(raw: unknown): GithubFailure | null {
  const body = obj(raw);
  if (!body) return { ok: false, code: 'invalid_response', message: 'GitHub sent an unreadable answer.' };
  const errors = arr(body.errors);
  const limited = errors.some((e) => e.type === 'RATE_LIMITED' || /rate limit/i.test(str(e.message) ?? '')) || /rate limit/i.test(str(body.message) ?? '');
  if (limited) return { ok: false, code: 'rate_limited', message: 'GitHub is rate limiting this sign-in.' };
  if (errors.length && !body.data) return { ok: false, code: 'github_error', message: sanitizeGithubText(str(errors[0]?.message) ?? 'GitHub returned an error.').slice(0, 240) };
  if (!obj(body.data)) return { ok: false, code: 'invalid_response', message: 'GitHub sent an answer without data.' };
  return null;
}

// ---------- queries ----------

const AUTHOR = 'author { login __typename } authorAssociation';

const PR_STATUS_FIELDS = `number state headRefOid mergeable
  commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100) { nodes {
    __typename ... on CheckRun { name databaseId status conclusion } ... on StatusContext { context state } } } } } } }
  reviews(last: 5) { totalCount nodes { id ${AUTHOR} state createdAt submittedAt lastEditedAt } }
  comments(last: 5) { totalCount nodes { id ${AUTHOR} createdAt lastEditedAt } }
  reviewThreads(last: 10) { nodes { id comments(last: 1) { nodes { id ${AUTHOR} createdAt lastEditedAt } } } }`;

/** One call for up to 20 pull requests; numbers are validated integers so nothing user-written reaches the query text. */
export function prStatusQuery(numbers: readonly number[]): string {
  if (numbers.length < 1 || numbers.length > GITHUB_PR_BATCH_MAX || !numbers.every((n) => Number.isSafeInteger(n) && n > 0)) {
    throw new RangeError(`Ask for 1 to ${GITHUB_PR_BATCH_MAX} pull requests by number.`);
  }
  const aliases = numbers.map((n) => `pr${n}: pullRequest(number: ${n}) { ${PR_STATUS_FIELDS} }`).join('\n');
  return `query($owner: String!, $name: String!) { rateLimit { cost remaining resetAt } repository(owner: $owner, name: $name) { ${aliases} } }`;
}

export const GITHUB_PR_DETAIL_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    number title state url headRefName headRefOid mergeable
    commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100) { nodes {
      __typename ... on CheckRun { name databaseId status conclusion detailsUrl
        annotations(first: 10) { nodes { path message annotationLevel location { start { line } } } } }
      ... on StatusContext { context state targetUrl } } } } } } }
    reviews(last: 20) { nodes { id ${AUTHOR} state body createdAt submittedAt lastEditedAt } }
    reviewThreads(last: 20) { nodes { id isResolved path comments(first: 10) { nodes { id ${AUTHOR} body createdAt lastEditedAt } } } }
    comments(last: 20) { nodes { id ${AUTHOR} body createdAt lastEditedAt } }
  } } }`;

export const GITHUB_ISSUES_QUERY = `query($q: String!, $first: Int!, $after: String) {
  search(query: $q, type: ISSUE, first: $first, after: $after) { issueCount pageInfo { hasNextPage endCursor }
    nodes { __typename ... on Issue { id number title state url createdAt updatedAt ${AUTHOR} labels(first: 10) { nodes { name } }
      milestone { title } comments { totalCount } } } } }`;

export interface GithubIssueFilter { state?: 'open' | 'closed' | 'all'; mine?: boolean; label?: string; milestone?: string; text?: string }

/** Search qualifiers are rebuilt from checked parts: quotes and qualifier characters in free text are removed, never passed on. */
export function issueSearchString(repo: string, filter: GithubIssueFilter = {}): string {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new RangeError('A repository is written owner/name.');
  const quoted = (s: string): string => `"${s.replace(/["\\\n\r]/g, ' ').trim()}"`;
  const parts = [`repo:${repo}`, 'is:issue'];
  const state = filter.state ?? 'open';
  if (state !== 'all') parts.push(`is:${state}`);
  if (filter.mine) parts.push('assignee:@me');
  if (filter.label?.trim()) parts.push(`label:${quoted(filter.label)}`);
  if (filter.milestone?.trim()) parts.push(`milestone:${quoted(filter.milestone)}`);
  const text = filter.text?.replace(/\b[\w-]+:\S*/g, ' ').replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim();
  if (text) parts.push(text.slice(0, 160));
  return parts.join(' ');
}

// ---------- pull-request status ----------

interface GithubFailedCheck { name: string; runId: number | null }
interface GithubReviewMark { id: string; at: string; editedAt: string | null }
export interface GithubPrStatus {
  number: number;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  headOid: string;
  /** `null` while GitHub is still working it out: keep the last known answer. */
  conflicting: boolean | null;
  failedChecks: GithubFailedCheck[];
  latestReview: GithubReviewMark | null;
}

const FAILED_CONCLUSIONS = new Set(['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE']);
const FAILED_STATES = new Set(['FAILURE', 'ERROR']);

/** A failing check run or commit status (pending, neutral, skipped and cancelled never count). */
function failedContext(c: Json): { name: string; runId: number | null } | null {
  if (c.__typename === 'CheckRun') {
    const name = str(c.name);
    return name && FAILED_CONCLUSIONS.has(str(c.conclusion) ?? '') ? { name, runId: num(c.databaseId) } : null;
  }
  const name = str(c.context);
  return c.__typename === 'StatusContext' && name && FAILED_STATES.has(str(c.state) ?? '') ? { name, runId: null } : null;
}

/** Contexts of the newest commit, only when that commit is the head: a rollup for another commit says nothing about it. */
function headContexts(pr: Json, headOid: string): Json[] {
  const commit = obj(nodes(pr.commits)[0]?.commit);
  return commit?.oid === headOid ? nodes(obj(commit.statusCheckRollup)?.contexts) : [];
}

function failedChecks(pr: Json, headOid: string): GithubFailedCheck[] {
  return headContexts(pr, headOid).map(failedContext).filter((c): c is GithubFailedCheck => c !== null)
    .sort((a, b) => a.name.localeCompare(b.name) || (a.runId ?? 0) - (b.runId ?? 0));
}

const activity = (m: GithubReviewMark): string => (m.editedAt && m.editedAt > m.at ? m.editedAt : m.at);

/** A review's `createdAt` is when its draft began; `submittedAt` is when others could first see it. */
const shownAt = (n: Json): string | null => str(n.submittedAt) ?? str(n.createdAt);
/** Draft reviews are private to their author and have no submission time yet. */
const visibleReviews = (pr: Json): Json[] => nodes(pr.reviews).filter((n) => n.state !== 'PENDING');

function latestOutsideOwner(pr: Json, owner: string): GithubReviewMark | null {
  const candidates = [...visibleReviews(pr), ...nodes(pr.comments), ...nodes(pr.reviewThreads).flatMap((t) => nodes(t.comments))];
  let best: GithubReviewMark | null = null;
  for (const n of candidates) {
    const id = str(n.id);
    const at = shownAt(n);
    if (!id || !at || str(obj(n.author)?.login)?.toLowerCase() === owner.toLowerCase()) continue;
    const mark = { id, at, editedAt: str(n.lastEditedAt) };
    if (!best || activity(mark) > activity(best) || (activity(mark) === activity(best) && mark.id > best.id)) best = mark;
  }
  return best;
}

const PR_STATES = new Set(['OPEN', 'CLOSED', 'MERGED']);

function prStatus(pr: Json | null, owner: string): GithubPrStatus | null {
  const number = num(pr?.number);
  const headOid = str(pr?.headRefOid);
  const state = str(pr?.state) as GithubPrStatus['state'] | null;
  if (!pr || number === null || !headOid || !state || !PR_STATES.has(state)) return null; // deleted or inaccessible
  const mergeable = str(pr.mergeable);
  return {
    number, state, headOid,
    conflicting: mergeable === 'CONFLICTING' ? true : mergeable === 'MERGEABLE' ? false : null,
    failedChecks: failedChecks(pr, headOid),
    latestReview: latestOutsideOwner(pr, owner),
  };
}

export function parsePrStatusResponse(raw: unknown, ownerLogin: string): GithubResult<GithubPrStatus[]> {
  const failure = bodyFailure(raw);
  if (failure) return failure;
  const repo = obj(obj(obj(raw)!.data)!.repository);
  if (!repo) return { ok: false, code: 'github_error', message: 'GitHub could not find that repository.' };
  const value = Object.values(repo).map((pr) => prStatus(obj(pr), ownerLogin)).filter((p): p is GithubPrStatus => p !== null);
  return { ok: true, value: value.sort((a, b) => a.number - b.number) };
}

/** Keeps the earlier answer while GitHub says unknown. */
export const settleConflict = (prior: boolean | null, next: boolean | null): boolean | null => next ?? prior;

// ---------- fingerprints (null = nothing to alert) ----------

/** `github_ci`: head plus the sorted failed checks and run IDs, so a new commit or a re-run that fails comes back. */
export function ciFingerprint(pr: Pick<GithubPrStatus, 'headOid' | 'failedChecks'>): string | null {
  if (pr.failedChecks.length === 0) return null;
  return `${pr.headOid}|${pr.failedChecks.map((c) => `${c.name}#${c.runId ?? ''}`).join(',')}`;
}

/** `github_review`: newest comment, review or thread reply from anyone but the owner, with its edit time. */
export const reviewFingerprint = (pr: Pick<GithubPrStatus, 'latestReview'>): string | null =>
  pr.latestReview ? `${pr.latestReview.id}@${pr.latestReview.editedAt ?? ''}` : null;

/** `github_conflict`: the head, only while GitHub definitely says it conflicts. */
export const conflictFingerprint = (pr: Pick<GithubPrStatus, 'headOid' | 'conflicting'>): string | null => (pr.conflicting === true ? pr.headOid : null);

// ---------- pull-request detail ----------

interface GithubTextItem { id: string; author: GithubAuthor; body: string; at: string; editedAt: string | null; kind: 'review' | 'thread' | 'comment'; path: string | null }
interface GithubCheckDetail { name: string; runId: number | null; url: string | null; annotations: { path: string; line: number | null; level: string; message: string }[] }
export interface GithubPrDetail {
  number: number; title: string; state: string; url: string | null; branch: string | null; headOid: string;
  /** `null` while GitHub is still working it out. */
  conflicting: boolean | null; failedChecks: GithubCheckDetail[]; items: GithubTextItem[];
}

function textItem(n: Json, kind: GithubTextItem['kind'], path: string | null): GithubTextItem | null {
  const id = str(n.id);
  const at = shownAt(n);
  if (!id || !at) return null;
  return { id, author: githubAuthor(n as AuthoredNode), body: sanitizeGithubText(str(n.body) ?? ''), at, editedAt: str(n.lastEditedAt), kind, path };
}

function checkDetail(c: Json): GithubCheckDetail | null {
  const failed = failedContext(c);
  if (!failed) return null;
  const run = c.__typename === 'CheckRun';
  return {
    ...failed, url: str(run ? c.detailsUrl : c.targetUrl),
    annotations: nodes(c.annotations).map((a) => ({
      path: str(a.path) ?? '', line: num(obj(obj(a.location)?.start)?.line), level: str(a.annotationLevel) ?? 'FAILURE',
      message: sanitizeGithubText(str(a.message) ?? ''),
    })),
  };
}

export function parsePrDetailResponse(raw: unknown): GithubResult<GithubPrDetail> {
  const failure = bodyFailure(raw);
  if (failure) return failure;
  const pr = obj(obj(obj(obj(raw)!.data)!.repository)?.pullRequest);
  const number = num(pr?.number);
  const headOid = str(pr?.headRefOid);
  if (!pr || number === null || !headOid) return { ok: false, code: 'github_error', message: 'GitHub could not find that pull request.' };
  const checks = headContexts(pr, headOid).map(checkDetail).filter((c): c is GithubCheckDetail => c !== null);
  const items = [
    ...visibleReviews(pr).map((n) => textItem(n, 'review', null)),
    ...nodes(pr.reviewThreads).flatMap((t) => nodes(t.comments).map((n) => textItem(n, 'thread', str(t.path)))),
    ...nodes(pr.comments).map((n) => textItem(n, 'comment', null)),
  ].filter((x): x is GithubTextItem => x !== null).sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  const mergeable = str(pr.mergeable);
  const conflicting = mergeable === 'CONFLICTING' ? true : mergeable === 'MERGEABLE' ? false : null;
  return { ok: true, value: { number, title: sanitizeGithubText(str(pr.title) ?? ''), state: str(pr.state) ?? 'OPEN', url: str(pr.url), branch: str(pr.headRefName), headOid, conflicting, failedChecks: checks.sort((a, b) => a.name.localeCompare(b.name)), items } };
}

// ---------- issues ----------

interface GithubIssue {
  id: string; number: number; title: string; state: string; url: string; createdAt: string; updatedAt: string;
  author: GithubAuthor; labels: string[]; milestone: string | null; commentCount: number;
}
export interface GithubIssuePage { issues: GithubIssue[]; total: number; nextCursor: string | null }

function issueOf(n: Json): GithubIssue | null {
  const [id, number, url] = [str(n.id), num(n.number), str(n.url)];
  if (n.__typename !== 'Issue' || !id || number === null || !url) return null;
  const text = (v: unknown): string => str(v) ?? '';
  return {
    id, number, title: sanitizeGithubText(str(n.title) ?? ''), state: str(n.state) ?? 'OPEN', url,
    createdAt: text(n.createdAt), updatedAt: text(n.updatedAt), author: githubAuthor(n as AuthoredNode),
    labels: nodes(n.labels).map((l) => sanitizeGithubText(str(l.name) ?? '')).filter(Boolean),
    milestone: str(obj(n.milestone)?.title) ?? null, commentCount: num(obj(n.comments)?.totalCount) ?? 0,
  };
}

/** Search can return pull requests too; only `Issue` nodes pass. */
export function parseIssuesResponse(raw: unknown): GithubResult<GithubIssuePage> {
  const failure = bodyFailure(raw);
  if (failure) return failure;
  const search = obj(obj(obj(raw)!.data)!.search);
  if (!search) return { ok: false, code: 'invalid_response', message: 'GitHub sent an answer without issues.' };
  const issues = nodes(search).map(issueOf).filter((i): i is GithubIssue => i !== null);
  const page = obj(search.pageInfo);
  return { ok: true, value: { issues, total: num(search.issueCount) ?? issues.length, nextCursor: page?.hasNextPage === true ? str(page.endCursor) : null } };
}

// ---------- one issue ----------

/** One issue by its node id, with its body and first 50 comments. */
export const GITHUB_ISSUE_DETAIL_QUERY = `query($id: ID!) { node(id: $id) { __typename ... on Issue {
  id number title body state url createdAt updatedAt ${AUTHOR} labels(first: 10) { nodes { name } } milestone { title }
  comments(first: 50) { totalCount nodes { id ${AUTHOR} body createdAt } } } } }`;

export interface GithubIssueDetail { issue: GithubIssue; body: string; comments: { id: string; author: GithubAuthor; body: string; createdAt: string }[] }

export function parseIssueDetailResponse(raw: unknown): GithubResult<GithubIssueDetail> {
  const failure = bodyFailure(raw);
  if (failure) return failure;
  const node = obj(obj(obj(raw)!.data)!.node);
  const issue = node ? issueOf(node) : null;
  if (!node || !issue) return { ok: false, code: 'github_error', message: 'GitHub could not find that issue.' };
  const comments = nodes(node.comments).flatMap((c) => {
    const id = str(c.id);
    return id ? [{ id, author: githubAuthor(c as AuthoredNode), body: sanitizeGithubText(str(c.body) ?? ''), createdAt: str(c.createdAt) ?? '' }] : [];
  });
  return { ok: true, value: { issue, body: sanitizeGithubText(str(node.body) ?? ''), comments } };
}
