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
function bodyFailure(raw: unknown): GithubFailure | null {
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

const OLDER = 'pageInfo { hasPreviousPage startCursor }';
const NEWER = 'pageInfo { hasNextPage endCursor }';

// The node fields of each paged list, shared by its first page and every later one.
const commentFields = (detail: boolean): string => `id createdAt lastEditedAt ${detail ? `${AUTHOR} body` : ''}`;
const checkFields = (detail: boolean): string => `__typename ... on CheckRun { name databaseId status conclusion ${detail ? `detailsUrl
        annotations(first: 10) { nodes { path message annotationLevel location { start { line } } } }` : ''} }
      ... on StatusContext { context state ${detail ? 'targetUrl' : ''} }`;
const REVIEW_FIELDS = `id ${AUTHOR} state body createdAt submittedAt lastEditedAt`;
const replyFields = (detail: boolean): string => `${commentFields(detail)} ${detail ? 'diffHunk' : ''}`;
const threadFields = (detail: boolean): string => `id isResolved isOutdated path line startLine originalLine originalStartLine
      comments(last: 10) { totalCount ${OLDER} nodes { ${replyFields(detail)} } }`;

function pullFields(detail: boolean): string {
  return `id number state headRefOid mergeable isDraft reviewDecision
    commits(last: 1) { nodes { commit { id oid statusCheckRollup { state contexts(first: 100) { totalCount ${NEWER} nodes {
      ${checkFields(detail)} } } } } } }
    reviews(last: 20) { totalCount ${OLDER} nodes { ${REVIEW_FIELDS} } }
    comments(last: 20) { totalCount ${OLDER} nodes { ${commentFields(detail)} } }
    reviewThreads(last: 20) { totalCount ${OLDER} nodes { ${threadFields(detail)} } }`;
}

const PR_STATUS_FIELDS = pullFields(false);

/** One call for up to 20 pull requests; numbers are validated integers so nothing user-written reaches the query text. */
export function prStatusQuery(numbers: readonly number[]): string {
  if (numbers.length < 1 || numbers.length > GITHUB_PR_BATCH_MAX || !numbers.every((n) => Number.isSafeInteger(n) && n > 0)) {
    throw new RangeError(`Ask for 1 to ${GITHUB_PR_BATCH_MAX} pull requests by number.`);
  }
  // Echo the expected batch size in each alias so a dropped field cannot look like a deleted PR.
  const unique = [...new Set(numbers)];
  const aliases = unique.map((n) => `pr${n}of${unique.length}: pullRequest(number: ${n}) { ${PR_STATUS_FIELDS} }`).join('\n');
  return `query($owner: String!, $name: String!) { rateLimit { cost remaining resetAt } repository(owner: $owner, name: $name) { ${aliases} } }`;
}

export const GITHUB_PR_DETAIL_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) { viewerPermission pullRequest(number: $number) {
    title url headRefName isCrossRepository baseRefName ${AUTHOR}
    ${pullFields(true)}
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
interface GithubReviewMark {
  id: string; at: string; editedAt: string | null; kind: 'review' | 'thread' | 'comment';
  path: string | null; thread: Omit<GithubThreadInfo, 'diffHunk'> | null;
}
export const GITHUB_CHECKS = ['NONE', 'SUCCESS', 'PENDING', 'EXPECTED', 'ERROR', 'FAILURE'] as const;
export const GITHUB_DECISIONS = ['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED'] as const;

export interface GithubPrStatus {
  number: number;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  headOid: string;
  /** `null` while GitHub is still working it out: keep the last known answer. */
  conflicting: boolean | null;
  draft: boolean | null;
  reviewDecision: string | null;
  /** Only an explicit null rollup on the matching head means no checks. */
  checks: 'UNKNOWN' | typeof GITHUB_CHECKS[number];
  openThreads: number | null;
  threadsPartial: boolean;
  checksPartial: boolean;
  activityPartial: boolean;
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

function headRollup(pr: Json, headOid: string): unknown {
  const commit = obj(nodes(pr.commits)[0]?.commit);
  return commit?.oid === headOid ? commit.statusCheckRollup : undefined;
}

function checkState(rollup: unknown): GithubPrStatus['checks'] {
  if (rollup === null) return 'NONE';
  const state = obj(rollup)?.state;
  return GITHUB_CHECKS.find(value => value !== 'NONE' && value === state) ?? 'UNKNOWN';
}

function partial(connection: unknown): boolean {
  const count = num(obj(connection)?.totalCount);
  const window = obj(connection)?.nodes;
  return count !== null && count > (Array.isArray(window) ? window.length : 0);
}

function failureOrder(a: GithubFailedCheck, b: GithubFailedCheck): number {
  return a.name.localeCompare(b.name) || (a.runId ?? 0) - (b.runId ?? 0);
}

const activity = (m: GithubReviewMark): string => (m.editedAt && m.editedAt > m.at ? m.editedAt : m.at);

/** A review's `createdAt` is when its draft began; `submittedAt` is when others could first see it. */
const shownAt = (n: Json): string | null => str(n.submittedAt) ?? str(n.createdAt);
/** Alerts must point to visible items. Drafts are private and inline-only reviews have no text of their own. */
const visibleReviews = (pr: Json): Json[] => nodes(pr.reviews).filter((n) =>
  n.state !== 'PENDING' && !(n.state === 'COMMENTED' && sanitizeGithubText(str(n.body) ?? '') === ''));

function threadLocation(t: Json) {
  return {
    path: sanitizeGithubText(str(t.path) ?? '') || null,
    thread: {
      id: str(t.id) ?? '', line: num(t.line) ?? num(t.originalLine),
      startLine: num(t.startLine) ?? num(t.originalStartLine), outdated: t.isOutdated === true,
    },
  };
}

function isLater(mark: GithubReviewMark, best: GithubReviewMark): boolean {
  const at = activity(mark);
  const prior = activity(best);
  return at === prior ? mark.id > best.id : at > prior;
}

function latestActivity(pr: Json, items?: GithubTextItem[]): Pick<GithubPrStatus, 'latestReview' | 'activityPartial' | 'openThreads' | 'threadsPartial'> {
  let activityPartial = partial(pr.reviews) || partial(pr.comments) || partial(pr.reviewThreads);
  let best: GithubReviewMark | null = null;
  function consider(n: Json, kind: GithubReviewMark['kind'], path: string | null = null, thread: GithubReviewMark['thread'] = null, diffHunk = '') {
    const id = str(n.id);
    const at = shownAt(n);
    if (!id || !at) return;
    const mark = { id, at, editedAt: str(n.lastEditedAt), kind, path, thread };
    if (!best || isLater(mark, best)) best = mark;
    items?.push({
      ...mark, author: githubAuthor(n as AuthoredNode), body: sanitizeGithubText(str(n.body) ?? ''),
      verdict: kind === 'review' ? str(n.state) : null, thread: thread && { ...thread, diffHunk },
    });
  }
  for (const n of visibleReviews(pr)) consider(n, 'review');
  for (const n of nodes(pr.comments)) consider(n, 'comment');
  const counts = reviewThreads(pr.reviewThreads, (t) => {
    activityPartial ||= partial(t.comments);
    const comments = nodes(t.comments);
    const { path, thread } = threadLocation(t);
    const diffHunk = sanitizeGithubText(str(comments[0]?.diffHunk) ?? '');
    for (const n of comments) consider(n, 'thread', path, thread, diffHunk);
  });
  return { latestReview: best, activityPartial, ...counts };
}

function reviewThreads(connection: unknown, visit: (thread: Json) => void) {
  const threads = nodes(connection);
  const total = num(obj(connection)?.totalCount);
  let threadsPartial = !Array.isArray(obj(connection)?.nodes) || total !== threads.length;
  let open = 0;
  for (const t of threads) {
    if (t.isResolved === true) continue;
    if (t.isResolved === false) open++;
    else threadsPartial = true;
    visit(t);
  }
  return { openThreads: threadsPartial && !open ? null : open, threadsPartial };
}

/** `null` while GitHub is still working it out. */
const conflictOf = (mergeable: string | null): boolean | null => (mergeable === 'CONFLICTING' ? true : mergeable === 'MERGEABLE' ? false : null);

const PR_STATES = new Set(['OPEN', 'CLOSED', 'MERGED']);

function prStatus<T extends GithubFailedCheck>(pr: Json | null, readCheck: (c: Json) => T | null, items?: GithubTextItem[]) {
  const number = num(pr?.number);
  const headOid = str(pr?.headRefOid);
  const state = str(pr?.state) as GithubPrStatus['state'] | null;
  if (!pr || number === null || !headOid || !state || !PR_STATES.has(state)) return null; // deleted or inaccessible
  const rollup = headRollup(pr, headOid);
  const contexts = obj(rollup)?.contexts;
  return {
    number, state, headOid, conflicting: conflictOf(str(pr.mergeable)),
    draft: typeof pr.isDraft === 'boolean' ? pr.isDraft : null, reviewDecision: str(pr.reviewDecision),
    checks: checkState(rollup), checksPartial: partial(contexts),
    failedChecks: nodes(contexts).map(readCheck).filter((c): c is T => c !== null).sort(failureOrder),
    ...latestActivity(pr, items),
  };
}

const incompletePull = (): GithubFailure => ({ ok: false, code: 'github_error', message: 'GitHub returned incomplete pull request data.' });

// Only a NOT_FOUND at the exact null pull field proves absence. Nested errors can hide live activity.
function confirmsMissingPull(error: Json, repo: Json): boolean {
  const path = error.path;
  return error.type === 'NOT_FOUND' && Array.isArray(path) && path.length === 2 &&
    path[0] === 'repository' && typeof path[1] === 'string' && repo[path[1]] === null;
}

function pullNumberFromAlias(alias: string, batchSize: number): number | null {
  const match = /^pr([1-9]\d*)(?:of(\d+))?$/.exec(alias);
  if (!match || (match[2] && Number(match[2]) !== batchSize)) return null;
  return Number(match[1]);
}

export function parsePrStatusResponse(raw: unknown): GithubResult<GithubPrStatus[]> {
  const failure = bodyFailure(raw);
  if (failure) return failure;
  const repo = obj(obj(obj(raw)!.data)!.repository);
  if (!repo) return { ok: false, code: 'github_error', message: 'GitHub could not find that repository.' };
  if (!arr(obj(raw)?.errors).every((error) => confirmsMissingPull(error, repo))) return incompletePull();
  const entries = Object.entries(repo);
  if (!entries.length || entries.length > GITHUB_PR_BATCH_MAX) return incompletePull();
  const value: GithubPrStatus[] = [];
  for (const [alias, node] of entries) {
    const number = pullNumberFromAlias(alias, entries.length);
    if (number === null) return incompletePull();
    if (node === null) continue;
    const status = prStatus(obj(node), failedContext);
    if (!status || status.number !== number) return incompletePull();
    value.push(status);
  }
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

/** `github_review`: newest comment, review or thread reply from anyone (the owner included), with its edit time. */
export const reviewFingerprint = (pr: Pick<GithubPrStatus, 'latestReview'>): string | null =>
  pr.latestReview ? `${pr.latestReview.id}@${pr.latestReview.editedAt ?? ''}` : null;

/** `github_conflict`: the head, only while GitHub definitely says it conflicts. */
export const conflictFingerprint = (pr: Pick<GithubPrStatus, 'headOid' | 'conflicting'>): string | null => (pr.conflicting === true ? pr.headOid : null);

// ---------- pull-request detail ----------

/** Where a review thread sits: the lines it covers (the original ones once outdated) and the code GitHub showed beside it. */
interface GithubThreadInfo { id: string; line: number | null; startLine: number | null; outdated: boolean; diffHunk: string }
interface GithubTextItem extends GithubReviewMark {
  author: GithubAuthor; body: string;
  /** A review's verdict (`CHANGES_REQUESTED`, `APPROVED`, `COMMENTED`); null for other kinds. */
  verdict: string | null;
  /** Set on every comment of an unresolved review thread. */
  thread: GithubThreadInfo | null;
}
interface GithubCheckDetail extends GithubFailedCheck { url: string | null; annotations: { path: string; line: number | null; level: string; message: string }[] }
export interface GithubPrDetail extends GithubPrStatus {
  title: string; url: string | null; branch: string | null;
  author: GithubAuthor;
  /** The signed-in user opened it. */
  mine: boolean;
  /** Missing facts read as the unsafe answer (`fork: true`, `canPush: false`, `baseBranch: null`) so a fix is never offered on a guess. */
  fork: boolean; baseBranch: string | null; canPush: boolean;
  failedChecks: GithubCheckDetail[]; items: GithubTextItem[];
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
  const data = obj(obj(raw)!.data)!;
  const repository = obj(data.repository);
  const pr = obj(repository?.pullRequest);
  if (arr(obj(raw)?.errors).length) return incompletePull();
  const items: GithubTextItem[] = [];
  const status = prStatus(pr, checkDetail, items);
  if (!pr || !status) return incompletePull();
  items.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  const author = githubAuthor(pr as AuthoredNode);
  const viewer = str(obj(data.viewer)?.login);
  return { ok: true, value: {
    ...status, title: sanitizeGithubText(str(pr.title) ?? ''), url: str(pr.url), branch: str(pr.headRefName),
    author, mine: isViewer(author.login, viewer), fork: pr.isCrossRepository !== false, baseBranch: str(pr.baseRefName),
    canPush: canPushWith(str(repository?.viewerPermission)), items,
  } };
}

// ---------- further pages ----------

/**
 * Reads one further page: the caller's only part, so no transport lives here. It answers the raw GraphQL body, or why
 * there is none.
 */
export type GithubPageFetch = (query: string, variables: { readonly id: string; readonly cursor: string }) => Promise<GithubResult<unknown>>;

/** A list this long (100 items a page) is not followed further: the read fails rather than passing on part of it. */
const GITHUB_PAGE_GUARD = 100;

interface PagedList {
  /** The GraphQL type that holds the list, and that holder's node id. */
  on: 'PullRequest' | 'Commit' | 'PullRequestReviewThread' | 'Issue';
  id: string | null;
  key: string;
  fields: string;
  /** `older` lists start at their newest end and page backwards; `newer` ones start at their oldest. */
  toward: 'older' | 'newer';
  /** A commit's check list sits one level down, in its rollup. */
  within?: 'statusCheckRollup';
}

const unread = (message: string): GithubFailure => ({ ok: false, code: 'invalid_response', message });

function pageQuery({ on, key, fields, toward, within }: PagedList): string {
  const list = `${key}(${toward === 'older' ? 'last: 100, before' : 'first: 100, after'}: $cursor) { ${toward === 'older' ? OLDER : NEWER} nodes { ${fields} } }`;
  return `query($id: ID!, $cursor: String!) { node(id: $id) { ... on ${on} { ${within ? `${within} { ${list} }` : list} } } }`;
}

/** The cursor of the page after what `connection` holds; `null` once it holds the end of the list. */
function nextCursor(connection: Json, toward: PagedList['toward']): string | null {
  const info = obj(connection.pageInfo);
  if (toward === 'older') return info?.hasPreviousPage === true ? str(info.startCursor) ?? '' : null;
  return info?.hasNextPage === true ? str(info.endCursor) ?? '' : null;
}

/** The list a raw `pageQuery` answer holds, if it has one. */
function pageOf(raw: unknown, { key, within }: PagedList): Json | null {
  const node = obj(obj(obj(raw)?.data)?.node);
  return obj((within ? obj(node?.[within]) : node)?.[key]);
}

/** One page's `nodes` and `pageInfo`, or why the answer cannot be used. */
function readPage(raw: unknown, list: PagedList): GithubResult<{ nodes: unknown[]; pageInfo: unknown }> {
  const failure = bodyFailure(raw);
  if (failure?.code === 'rate_limited') return failure;
  const page = pageOf(raw, list);
  const clean = !failure && arr(obj(raw)?.errors).length === 0;
  if (!clean || !Array.isArray(page?.nodes)) return unread('GitHub returned an incomplete page.');
  return { ok: true, value: { nodes: page.nodes as unknown[], pageInfo: page.pageInfo } };
}

/** Follows one list's cursors, adding every page's nodes to `connection` in place. Answers whether it read any. */
async function followPages(connection: unknown, list: PagedList, fetch: GithubPageFetch): Promise<GithubResult<boolean>> {
  const target = obj(connection);
  if (!target) return { ok: true, value: false };
  const query = pageQuery(list);
  const seen = new Set<string>();
  for (let cursor = nextCursor(target, list.toward); cursor !== null; cursor = nextCursor(target, list.toward)) {
    if (!list.id || !cursor || seen.has(cursor) || seen.size >= GITHUB_PAGE_GUARD) return unread('GitHub did not finish listing this item.');
    seen.add(cursor);
    const reply = await fetch(query, { id: list.id, cursor });
    if (!reply.ok) return reply;
    const page = readPage(reply.value, list);
    if (!page.ok) return page;
    const held = Array.isArray(target.nodes) ? (target.nodes as unknown[]) : [];
    target.nodes = list.toward === 'older' ? [...page.value.nodes, ...held] : [...held, ...page.value.nodes];
    target.pageInfo = page.value.pageInfo;
  }
  return { ok: true, value: seen.size > 0 };
}

/** Runs each read in turn, stopping at the first failure; answers whether any of them read a page. */
async function followAll(reads: readonly (() => Promise<GithubResult<boolean>>)[]): Promise<GithubResult<boolean>> {
  let any = false;
  for (const read of reads) {
    const done = await read();
    if (!done.ok) return done;
    any ||= done.value;
  }
  return { ok: true, value: any };
}

/**
 * Completes a raw pull request (from the status batch or, with `detail`, the detail query) in place: every check,
 * review, comment, unresolved thread and reply past its first page. Resolved threads are never shown, so their
 * replies are not read. Answers whether anything was added.
 */
export async function completePullRequest(pullRequest: unknown, detail: boolean, fetch: GithubPageFetch): Promise<GithubResult<boolean>> {
  const pr = obj(pullRequest);
  if (!pr) return { ok: true, value: false };
  const id = str(pr.id);
  const commit = obj(nodes(pr.commits)[0]?.commit);
  const own = (key: string, fields: string) => () => followPages(pr[key], { on: 'PullRequest', id, key, fields, toward: 'older' }, fetch);
  const lists = await followAll([
    () => followPages(obj(commit?.statusCheckRollup)?.contexts, {
      on: 'Commit', id: str(commit?.id), key: 'contexts', fields: checkFields(detail), toward: 'newer', within: 'statusCheckRollup',
    }, fetch),
    own('reviews', REVIEW_FIELDS), own('comments', commentFields(detail)), own('reviewThreads', threadFields(detail)),
  ]);
  if (!lists.ok) return lists;
  const replies = await followAll(nodes(pr.reviewThreads).filter((t) => t.isResolved !== true).map((t) => () =>
    followPages(t.comments, { on: 'PullRequestReviewThread', id: str(t.id), key: 'comments', fields: replyFields(detail), toward: 'older' }, fetch)));
  return replies.ok ? { ok: true, value: lists.value || replies.value } : replies;
}

/** `completePullRequest` for a raw detail reply; a reply that already failed is left for the parser to report. */
export async function completePrDetailResponse(raw: unknown, fetch: GithubPageFetch): Promise<GithubResult<boolean>> {
  if (bodyFailure(raw) || arr(obj(raw)?.errors).length) return { ok: true, value: false };
  return completePullRequest(obj(obj(obj(raw)?.data)?.repository)?.pullRequest, true, fetch);
}

/** Completes a raw issue detail reply in place with every comment past the first page. */
export async function completeIssueResponse(raw: unknown, fetch: GithubPageFetch): Promise<GithubResult<boolean>> {
  if (bodyFailure(raw)) return { ok: true, value: false };
  const node = obj(obj(obj(raw)?.data)?.node);
  return followPages(node?.comments, { on: 'Issue', id: str(node?.id), key: 'comments', fields: ISSUE_COMMENT_FIELDS, toward: 'newer' }, fetch);
}

// ---------- ownership and fix safety ----------

/** `authored` = the signed-in user opened it; `adopted` = taken over from someone else; `relay` = Relay's own fix slice owns it. */
export const PULL_OWNERSHIPS = ['relay', 'adopted', 'authored'] as const;
type PullOwnership = (typeof PULL_OWNERSHIPS)[number];
export const pullOwnership = ({ linked, adopted }: { linked: boolean; adopted: boolean }): PullOwnership => (linked ? 'relay' : adopted ? 'adopted' : 'authored');

/** One source for every refusal sentence. */
export const PULL_BLOCKS = {
  fork: 'This pull request comes from a fork, so Relay cannot push fixes to its branch.',
  read_only: 'This GitHub sign-in cannot push to this repository.',
  target_branch: "This pull request's branch is the project's main branch, which Relay never pushes fixes onto.",
  other_base: "This pull request merges into a branch other than the project's main branch, and Relay can only push fixes onto pull requests that merge into the main branch.",
  alerts_off: 'Turn on GitHub pull-request alerts for this project to own pull requests.',
  owned_elsewhere: 'Another project on this computer already watches this pull request.',
  not_owned: 'Own this pull request before starting a fix on it.',
} as const;
type PullBlock = keyof typeof PULL_BLOCKS;
type PullFixBlock = Extract<PullBlock, 'fork' | 'read_only' | 'target_branch' | 'other_base'>;

/** First safety rule that fails, in a fixed order. A missing fact (`null`) counts as the unsafe answer. */
export function pullFixBlock(
  pull: { fork: boolean | null; canPush: boolean | null; branch: string | null; baseBranch: string | null }, mainBranch: string,
): PullFixBlock | null {
  if (pull.fork !== false) return 'fork';
  if (pull.canPush !== true) return 'read_only';
  if (!pull.branch || pull.branch === mainBranch) return 'target_branch';
  if (pull.baseBranch !== mainBranch) return 'other_base';
  return null;
}

const PUSH_PERMISSIONS = new Set(['WRITE', 'MAINTAIN', 'ADMIN']);
const canPushWith = (permission: string | null): boolean => PUSH_PERMISSIONS.has(permission ?? '');
const isViewer = (login: string, viewer: string | null): boolean => viewer !== null && login.toLowerCase() === viewer.toLowerCase();

// ---------- open pull requests ----------

export const GITHUB_REPO_PULLS_QUERY = `query($owner: String!, $name: String!, $first: Int!, $after: String) {
  rateLimit { cost remaining resetAt }
  viewer { login }
  repository(owner: $owner, name: $name) { viewerPermission
    pullRequests(states: OPEN, first: $first, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) {
      totalCount pageInfo { hasNextPage endCursor }
      nodes { number title url isDraft isCrossRepository headRefName baseRefName headRefOid mergeable reviewDecision updatedAt ${AUTHOR}
        commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } } } } } }`;

export const GITHUB_VIEWER_PULLS_QUERY = `query($first: Int!, $after: String) {
  rateLimit { cost remaining resetAt }
  viewer { login pullRequests(states: OPEN, first: $first, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) {
    pageInfo { hasNextPage endCursor }
    nodes { number title url headRefName isCrossRepository repository { nameWithOwner } } } } }`;

interface GithubRepoPull {
  number: number; title: string; url: string; draft: boolean; fork: boolean; branch: string; baseBranch: string; headOid: string;
  conflicting: boolean | null; reviewDecision: string | null; updatedAt: string; author: GithubAuthor; mine: boolean;
  /** Rolled-up check state of the head commit; `null` when it has none or the rollup is for another commit. */
  checks: string | null;
}
interface GithubRepoPulls { viewer: string; canPush: boolean; pulls: GithubRepoPull[]; total: number; nextCursor: string | null }

function repoPull(n: Json, viewer: string): GithubRepoPull | null {
  const [number, url, branch, baseBranch, headOid] = [num(n.number), str(n.url), str(n.headRefName), str(n.baseRefName), str(n.headRefOid)];
  if (number === null || !url || !branch || !baseBranch || !headOid) return null;
  const author = githubAuthor(n as AuthoredNode);
  return {
    number, title: sanitizeGithubText(str(n.title) ?? ''), url, draft: n.isDraft === true, fork: n.isCrossRepository !== false, branch, baseBranch, headOid,
    conflicting: conflictOf(str(n.mergeable)), reviewDecision: str(n.reviewDecision),
    updatedAt: str(n.updatedAt) ?? '', author, mine: isViewer(author.login, viewer),
    checks: str(obj(headRollup(n, headOid))?.state),
  };
}

/** One page of a repository's open pull requests, newest activity first. */
export function parseRepoPullsResponse(raw: unknown): GithubResult<GithubRepoPulls> {
  const failure = bodyFailure(raw);
  if (failure) return failure;
  const data = obj(obj(raw)!.data)!;
  const viewer = str(obj(data.viewer)?.login);
  const repo = obj(data.repository);
  const list = obj(repo?.pullRequests);
  if (!viewer || !repo || !list) return { ok: false, code: 'github_error', message: 'GitHub could not find that repository.' };
  const pulls = nodes(list).map((n) => repoPull(n, viewer)).filter((p): p is GithubRepoPull => p !== null);
  const page = obj(list.pageInfo);
  return { ok: true, value: {
    viewer, canPush: canPushWith(str(repo.viewerPermission)), pulls, total: num(list.totalCount) ?? pulls.length,
    nextCursor: page?.hasNextPage === true ? str(page.endCursor) : null,
  } };
}

interface GithubViewerPull { repo: string; number: number; title: string; url: string; branch: string; fork: boolean }
interface GithubViewerPulls { viewer: string; pulls: GithubViewerPull[]; nextCursor: string | null; remaining: number | null; resetAt: string | null }

/** The signed-in user's open pull requests across GitHub; `repo` is the base repository, lower-cased. */
export function parseViewerPullsResponse(raw: unknown): GithubResult<GithubViewerPulls> {
  const failure = bodyFailure(raw);
  if (failure) return failure;
  const data = obj(obj(raw)!.data)!;
  const viewer = obj(data.viewer);
  const login = str(viewer?.login);
  const list = obj(viewer?.pullRequests);
  if (!login || !list) return { ok: false, code: 'invalid_response', message: 'GitHub sent an answer without pull requests.' };
  const pulls = nodes(list).flatMap((n): GithubViewerPull[] => {
    const [number, url, branch, repo] = [num(n.number), str(n.url), str(n.headRefName), str(obj(n.repository)?.nameWithOwner)];
    if (number === null || !url || !branch || !repo) return [];
    return [{ repo: repo.toLowerCase(), number, title: sanitizeGithubText(str(n.title) ?? ''), url, branch, fork: n.isCrossRepository !== false }];
  });
  const page = obj(list.pageInfo);
  const limit = obj(data.rateLimit);
  return { ok: true, value: { viewer: login, pulls, nextCursor: page?.hasNextPage === true ? str(page.endCursor) : null, remaining: num(limit?.remaining), resetAt: str(limit?.resetAt) } };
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

const ISSUE_COMMENT_FIELDS = `id ${AUTHOR} body createdAt`;

/** One issue by its node id, with its body and first page of comments (`completeIssueResponse` reads the rest). */
export const GITHUB_ISSUE_DETAIL_QUERY = `query($id: ID!) { node(id: $id) { __typename ... on Issue {
  id number title body state url createdAt updatedAt ${AUTHOR} labels(first: 10) { nodes { name } } milestone { title }
  comments(first: 50) { totalCount ${NEWER} nodes { ${ISSUE_COMMENT_FIELDS} } } } } }`;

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
