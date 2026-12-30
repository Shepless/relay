import {
  ciFingerprint, conflictFingerprint, GITHUB_PR_DETAIL_QUERY, GITHUB_VIEWER_PULLS_QUERY, parsePrDetailResponse, parsePrStatusResponse, parseViewerPullsResponse,
  prStatusQuery, reviewFingerprint,
  settleConflict, type GithubPrDetail, type GithubPrStatus,
} from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { runProgram } from '../providers/launch';

/** What one `gh` call gave back: its exit code and output (headers first, because of `--include`). */
interface GhOutput { readonly code: number | null; readonly stdout: string; readonly stderr?: string }
/** Runs `gh` with fixed `args`; `stdin` carries the (long) GraphQL query. Rejects when `gh` cannot start. */
export type RunGh = (args: readonly string[], stdin: string) => Promise<GhOutput>;

export interface GithubWatcherOptions {
  readonly store: Pick<GlobalStore, 'githubPulls'>;
  readonly run: RunGh;
  readonly now: () => number;
  /** How often the timer looks for due pull requests. */
  readonly tickMs?: number;
}

const TICK_MS = 30_000;
const GH_TIMEOUT_MS = 30_000;
/** A healthy pull request is looked at about this often; GitHub's limit is 5,000 points an hour and a batch costs one. */
const POLL_MS = 2 * 60_000;
/** A pull request GitHub no longer shows (deleted or inaccessible) is looked at hourly until its project reports it gone. */
const GONE_POLL_MS = 60 * 60_000;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 60 * 60_000;
const BATCH = 20;
/** Most pull requests one tick takes on, so a large backlog is spread over ticks rather than bursting. */
const DUE_LIMIT = 100;
/** The signed-in user's own pull requests are looked for this often, in at most three pages of a hundred. */
const DISCOVER_MS = 5 * 60_000;
const DISCOVER_PAGES = 3;
const DISCOVER_PAGE_SIZE = 100;
/** Below this many GitHub points left, discovery waits for the reset so the status checks of owned pull requests keep their budget. */
const DISCOVER_MIN_BUDGET = 500;
const DETAIL_ITEMS = 5;
const DETAIL_BODY = 240;

type Due = ReturnType<GlobalStore['githubPulls']['listDue']>[number];

/** One `gh` answer: GitHub's JSON body, or why there is none; `resetAt` is when GitHub's headers say a limit lifts. */
type Reply = ({ ok: true; value: unknown } | { ok: false; code: string; message: string }) & { readonly resetAt: number | null };

/** The wait before retrying after `failures` earlier failures in a row: a minute, doubling, at most an hour. */
const backoffMs = (failures: number): number => Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(failures, 16));

/**
 * One shared server timer that keeps the open pull requests of every project up to date in `global.db`, using the host's
 * own `gh` sign-in. It reads only `global.db`, so a sleeping project is never woken to be watched. A cheap batched query
 * (up to twenty pull requests per repository) decides whether anything changed; the full detail is fetched only for a
 * pull request whose check, review or conflict fingerprint moved to something worth an alert.
 */
export class GithubWatcher {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  /** Set by `stop()`: a look under way ends early and no new one is scheduled. */
  private stopped = false;
  private armed = false;
  /** GitHub's limit is per sign-in, so a limit hit by one repository holds back them all until it lifts. */
  private pausedUntil = 0;
  /** When the next look for the user's own pull requests is due. */
  private discoverAt = 0;

  constructor(private readonly options: GithubWatcherOptions) {}

  /** Starts (or restarts) the timer; the first look is one tick away. */
  start(): void {
    this.stopped = false;
    this.armed = true;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), this.options.tickMs ?? TICK_MS);
    this.timer.unref();
  }

  /** Stops the timer and waits for a look under way to finish. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.armed = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.running;
  }

  /** One look at every due pull request; also what the timer runs. Never throws and never overlaps itself. */
  tick(): Promise<void> {
    this.running ??= this.look().finally(() => {
      this.running = undefined;
      if (this.armed) this.start();
    });
    return this.running;
  }

  private async look(): Promise<void> {
    const { store, now } = this.options;
    if (now() < this.pausedUntil) return;
    try {
      await this.discover();
      if (now() < this.pausedUntil) return;
      const byRepo = new Map<string, Due[]>();
      for (const due of store.githubPulls.listDue(now(), DUE_LIMIT)) byRepo.set(due.repo, [...(byRepo.get(due.repo) ?? []), due]);
      // One request at a time, repository by repository: the load never bursts and a limit hit stops the rest at once.
      for (const [repo, pulls] of byRepo) {
        for (let i = 0; i < pulls.length && !this.stopped; i += BATCH) {
          if (now() < this.pausedUntil) return;
          await this.checkBatch(repo, pulls.slice(i, i + BATCH));
        }
      }
    } catch (error) {
      console.error('relay-server: the GitHub watcher failed:', error);
    }
  }

  /** Claims the signed-in user's open pull requests in watched repositories (forks included) with one host-wide query. */
  private async discover(): Promise<void> {
    const { store, now } = this.options;
    if (now() < this.discoverAt || store.githubPulls.watchedRepos().length === 0) return;
    this.discoverAt = now() + DISCOVER_MS;
    let after: string | null = null;
    for (let page = 0; page < DISCOVER_PAGES && !this.stopped; page++) {
      const found = await this.discoverPage(after);
      if (found === null) return;
      store.githubPulls.claimAuthored(found.pulls.map((p) => ({ repo: p.repo, prNumber: p.number, title: p.title, url: p.url, branch: p.branch })));
      if (found.lowBudget || found.nextCursor === null) return;
      after = found.nextCursor;
    }
  }

  /** One page of the user's pull requests, or null after a failure; low budget moves the next discovery to GitHub's reset. */
  private async discoverPage(after: string | null) {
    const { now } = this.options;
    const reply = await this.graphql(GITHUB_VIEWER_PULLS_QUERY, ['-F', `first=${DISCOVER_PAGE_SIZE}`, ...(after === null ? [] : ['-f', `after=${after}`])]);
    const parsed = reply.ok ? parseViewerPullsResponse(reply.value) : reply;
    if (!parsed.ok) {
      if (parsed.code === 'rate_limited') this.pausedUntil = Math.max(this.pausedUntil, reply.resetAt ?? now() + BACKOFF_BASE_MS);
      console.error(`relay-server: GitHub watcher: ${parsed.message}`);
      return null;
    }
    const { remaining, resetAt, ...rest } = parsed.value;
    const lowBudget = remaining !== null && remaining < DISCOVER_MIN_BUDGET;
    if (lowBudget && resetAt !== null) this.discoverAt = Math.max(this.discoverAt, Date.parse(resetAt) || 0);
    return { ...rest, lowBudget };
  }

  private async checkBatch(repo: string, batch: readonly Due[]): Promise<void> {
    // Projects may share a repository and so a pull request number; one alias per number keeps the query valid.
    const reply = await this.ask(repo, prStatusQuery([...new Set(batch.map((p) => p.prNumber))]));
    const parsed = reply.ok ? parsePrStatusResponse(reply.value) : reply;
    if (!parsed.ok) return this.fail(batch, parsed, reply.resetAt);
    const byNumber = new Map(parsed.value.map((p) => [p.number, p]));
    for (const due of batch) {
      if (this.stopped) return;
      const status = byNumber.get(due.prNumber);
      if (!status) this.gone(due);
      else if (status.state !== 'OPEN' && !due.linked) this.resolveUnlinked(due);
      else if (!(await this.record(repo, due, status))) return;
    }
  }

  /** Stores one pull request's check; false when the limit was hit and the rest of the batch should wait. */
  private async record(repo: string, due: Due, status: GithubPrStatus): Promise<boolean> {
    const { store, now } = this.options;
    const prior = parseSummary(due.summaryJson);
    const conflicting = settleConflict(prior.conflicting, status.conflicting);
    const open = status.state === 'OPEN';
    // a closed or merged pull request nobody's slice owns has nothing left to watch; a linked one waits for its project's report
    const { ci, review, conflict } = fingerprints(status, conflicting);
    const changed = ci !== due.ci || review !== due.review || conflict !== due.conflict;
    let detail = prior.detail;
    if (changed && (ci ?? review ?? conflict) !== null) {
      const reply = await this.ask(repo, GITHUB_PR_DETAIL_QUERY, due.prNumber);
      const parsed = reply.ok ? parsePrDetailResponse(reply.value) : reply;
      if (!parsed.ok) {
        // Nothing is recorded, so the fingerprints still differ and the next look tries the detail again.
        this.fail([due], parsed, reply.resetAt);
        return parsed.code !== 'rate_limited';
      }
      detail = summarize(parsed.value);
    } else if (changed) detail = null;
    store.githubPulls.recordObservation(due.projectId, due.prNumber, {
      headSha: status.headOid, ci, review, conflict, summary: { conflicting, state: status.state, detail }, nextAt: now() + (open ? POLL_MS : GONE_POLL_MS),
    }, { baselineReview: isHistory(due, status) });
    return true;
  }

  /** An unlinked pull request that closed or merged has nothing left to watch; */
  private resolveUnlinked(due: Due): void {
    this.options.store.githubPulls.resolve(due.projectId, due.prNumber);
  }

  /** GitHub does not show this pull request: nothing to alert about; its project's next report drops or revives it. */
  private gone(due: Due): void {
    const { store, now } = this.options;
    if (!due.linked) return this.resolveUnlinked(due);
    store.githubPulls.recordObservation(due.projectId, due.prNumber, {
      headSha: null, ci: null, review: null, conflict: null, summary: { conflicting: null, state: 'GONE', detail: null }, nextAt: now() + GONE_POLL_MS,
    });
  }

  /** Counts a failure for each of `pulls`; a rate limit also holds back every other request until its reset. */
  private fail(pulls: readonly Due[], failure: { readonly code: string; readonly message: string }, resetAt: number | null = null): void {
    const { store, now } = this.options;
    const limited = failure.code === 'rate_limited';
    for (const due of pulls) {
      const wait = Math.min(BACKOFF_MAX_MS, Math.max(backoffMs(due.failures), limited && resetAt !== null ? resetAt - now() : 0));
      store.githubPulls.recordFailure(due.projectId, due.prNumber, now() + wait);
      if (limited) this.pausedUntil = Math.max(this.pausedUntil, now() + wait);
    }
    console.error(`relay-server: GitHub watcher: ${failure.message}`);
  }

  private ask(repo: string, query: string, prNumber?: number): Promise<Reply> {
    const [owner, name] = repo.split('/');
    const variables = ['-f', `owner=${owner}`, '-f', `name=${name}`, ...(prNumber === undefined ? [] : ['-F', `number=${prNumber}`])];
    return this.graphql(query, variables);
  }

  /** The query goes in on stdin: a 20-pull-request batch is longer than one command-line argument may be. */
  private async graphql(query: string, variables: readonly string[]): Promise<Reply> {
    const args = ['api', 'graphql', '--hostname', 'github.com', '--include', ...variables, '-F', 'query=@-'];
    let out: GhOutput;
    try {
      out = await this.options.run(args, query);
    } catch (error) {
      return { ok: false, code: 'github_error', message: `gh could not run: ${error instanceof Error ? error.message : String(error)}`, resetAt: null };
    }
    const { headers, body } = splitResponse(out.stdout);
    const resetAt = resetTime(headers, this.options.now());
    if (body !== undefined) return { ok: true, value: body, resetAt };
    const stderr = (out.stderr ?? '').trim();
    const message = out.code === 0 ? 'GitHub sent an unreadable answer.' : `gh failed: ${stderr.slice(0, 200) || `exit ${out.code}`}`;
    return { ok: false, code: /rate limit/i.test(stderr) ? 'rate_limited' : 'github_error', message, resetAt };
  }
}

/** A hand-opened pull request's first look stays quiet about conversation older than the project's watching: that is history, not news. */
function isHistory(due: Due, status: GithubPrStatus): boolean {
  const { latestReview: review } = status;
  if (!due.firstCheck || due.linked || due.adopted || review === null || due.watchedSince === null) return false;
  const at = Math.max(Date.parse(review.at), review.editedAt === null ? 0 : Date.parse(review.editedAt));
  return at < due.watchedSince;
}

/** A closed or merged pull request has nothing left to alert about. */
function fingerprints(status: GithubPrStatus, conflicting: boolean | null): { ci: string | null; review: string | null; conflict: string | null } {
  if (status.state !== 'OPEN') return { ci: null, review: null, conflict: null };
  return { ci: ciFingerprint(status), review: reviewFingerprint(status), conflict: conflictFingerprint({ headOid: status.headOid, conflicting }) };
}

function parseSummary(json: string): { conflicting: boolean | null; detail: unknown } {
  try {
    const value = JSON.parse(json) as { conflicting?: unknown; detail?: unknown };
    return { conflicting: typeof value.conflicting === 'boolean' ? value.conflicting : null, detail: value.detail ?? null };
  } catch {
    return { conflicting: null, detail: null };
  }
}

/** The part of a pull request's detail kept for the alert text: failed checks and the newest conversation items, kept short. */
function summarize(detail: GithubPrDetail): unknown {
  return {
    title: detail.title,
    failedChecks: detail.failedChecks.map((c) => ({ name: c.name, url: c.url, annotations: c.annotations.slice(0, 3) })),
    items: detail.items.slice(-DETAIL_ITEMS).map((i) => ({ id: i.id, kind: i.kind, path: i.path, at: i.at, author: i.author, body: i.body.slice(0, DETAIL_BODY) })),
  };
}

/** `gh api --include` prints the status line and headers, a blank line, then the body. */
function splitResponse(stdout: string): { headers: Map<string, string>; body: unknown } {
  const headers = new Map<string, string>();
  const split = /\r?\n\r?\n/.exec(stdout);
  const head = split ? stdout.slice(0, split.index) : '';
  for (const line of head.split(/\r?\n/).slice(1)) {
    const colon = line.indexOf(':');
    if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  try {
    return { headers, body: JSON.parse(split ? stdout.slice(split.index + split[0].length) : stdout) as unknown };
  } catch {
    return { headers, body: undefined };
  }
}

/** When GitHub says the limit lifts (`retry-after` seconds, else `x-ratelimit-reset` epoch seconds), or null. */
function resetTime(headers: ReadonlyMap<string, string>, now: number): number | null {
  const retry = Number(headers.get('retry-after'));
  if (headers.has('retry-after') && Number.isFinite(retry)) return now + retry * 1000;
  const reset = Number(headers.get('x-ratelimit-reset'));
  return headers.has('x-ratelimit-reset') && Number.isFinite(reset) ? reset * 1000 : null;
}

/** The host's own `gh`, signed in by the owner; secrets of the sidecar are stripped from its environment. */
export const runGh: RunGh = (args, stdin) => runProgram('gh', args, GH_TIMEOUT_MS, {}, stdin);
