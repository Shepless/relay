import {
  ciFingerprint, completePrDetailResponse, completePullRequest, conflictFingerprint, GITHUB_PR_DETAIL_QUERY, GITHUB_VIEWER_PULLS_QUERY, parsePrDetailResponse, parsePrStatusResponse, parseViewerPullsResponse,
  prStatusQuery, reviewFingerprint, sanitizeGithubText,
  settleConflict, type GithubPageFetch, type GithubPrDetail, type GithubWebhookTarget, type GithubPrStatus,
} from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { runProgram } from '../providers/launch';
import { resetTime, splitResponse } from './gh-reply';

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
  /** Repositories whose webhook is verified: they fall back to slow safety checks. Read fresh at each use. */
  readonly instantRepos?: () => ReadonlySet<string>;
  /** Starts a one-shot timer and returns its cancel; injected so tests never wait on real time. */
  readonly schedule?: (fn: () => void, ms: number) => () => void;
  /** Called when a linked Relay pull request is seen merged or closed, so its project can be told without waiting. */
  readonly onPendingPulls?: () => void;
}

const TICK_MS = 30_000;
const GH_TIMEOUT_MS = 30_000;
/** A healthy pull request is looked at about this often; GitHub's limit is 5,000 points an hour and a batch costs one. */
const POLL_MS = 2 * 60_000;
/** A pull request GitHub no longer shows (deleted or inaccessible) is looked at hourly until its project reports it gone. */
/** A repository with a verified webhook is only re-read this often, as a silent safety net. */
const INSTANT_POLL_MS = 10 * 60_000;
/** GitHub's check rollup can lag the webhook. Retry early and keep the original deadline for slower updates. */
const FAST_FOLLOW_UP_MS = 5_000;
const FOLLOW_UP_MS = 20_000;
/** A burst of webhooks is read once: after this much quiet, or at most this long after the first. */
const NUDGE_QUIET_MS = 1_000;
const NUDGE_CAP_MS = 5_000;
/** Webhooks announcing new pull requests trigger a discovery at most this often. */
const NUDGE_DISCOVER_MIN_MS = 15_000;
const GONE_POLL_MS = 60 * 60_000;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 60 * 60_000;
const BATCH = 20;
/** Most pull requests one tick takes on, so a large backlog is spread over ticks rather than bursting. */
const DUE_LIMIT = 100;
/**
 * The signed-in user's own pull requests are looked for this often, in at most three pages of a hundred: the newest page
 * every time, then on from where the last look stopped, so every one is reached in turn.
 */
const DISCOVER_MS = 5 * 60_000;
/** With every watched repository verified, new pull requests also arrive by webhook, so discovery is only a safety net. */
const DISCOVER_INSTANT_MS = 30 * 60_000;
const DISCOVER_PAGES = 3;
const DISCOVER_PAGE_SIZE = 100;
/** Below this many GitHub points left, discovery waits for the reset so the status checks of owned pull requests keep their budget. */
const DISCOVER_MIN_BUDGET = 500;
const SUMMARY_VERSION = 1;
const SUMMARY_MAX_BYTES = 4_096;
/** Room reserved for GithubPullsStore's `alertTimes` (3 MAX_SAFE_INTEGER timestamps = 93 bytes). */
const ALERT_TIMES_RESERVE_BYTES = 96;
const SUMMARY_BUDGET_BYTES = SUMMARY_MAX_BYTES - ALERT_TIMES_RESERVE_BYTES;
const MAX_GROUPS = 3;
const MAX_ITEMS = 5;
const MAX_FAILED_CHECKS = 3;
const MAX_ANNOTATIONS = 2;
const ANNOTATION_WINDOW = 10; // GITHUB_PR_DETAIL_QUERY requests first: 10 without totalCount.
const MAX_TITLE_CHARS = 140;
const MAX_PATH_CHARS = 160;
const MAX_NAME_CHARS = 80;
const MAX_BODY_CHARS = 240;
const MAX_ANNOTATION_CHARS = 200;
const MAX_ID_CHARS = 96;
const MAX_LOGIN_CHARS = 64;
const MAX_TIME_CHARS = 40;
const MAX_LEVEL_CHARS = 24;
const MAX_VERDICT_CHARS = 32;
const MAX_REVIEW_DECISION_CHARS = 32;
const MAX_URL_CHARS = 512;
const REPO_PART_RE = /^[A-Za-z0-9_.-]+$/;
const ACTIONS_PATH_RE = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/actions\/runs\/([1-9]\d*)(?:\/job\/([1-9]\d*))?$/;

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
  /** Where the next discovery carries on; null once it has reached the end. */
  private discoverCursor: string | null = null;
  private lastNudgeDiscoverAt = -Infinity;
  /** The wake timer of a nudge burst, and when that burst began (for the cap). */
  private cancelWake: (() => void) | undefined;
  private burstStart = 0;
  /** A nudge landed during a look: it runs once more, and the rows the nudge touched are made due again first. */
  private again = false;
  private lateNudges: Parameters<GlobalStore['githubPulls']['nudge']>[] = [];
  private readonly followUps = new Map<number, () => void>();
  private nudgedAt: number | undefined;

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
    this.cancelWake?.();
    this.cancelWake = undefined;
    for (const cancel of this.followUps.values()) cancel();
    this.followUps.clear();
    await this.running;
  }

  /** A webhook arrived for `target.repo`: the affected pull requests become due and one look follows once the burst settles. */
  nudge(target: GithubWebhookTarget): void {
    const { store, now } = this.options;
    if (target.repo === null || this.stopped) return;
    const rows = { prNumbers: target.prNumbers, ...(target.headSha === null ? {} : { headSha: target.headSha }), wholeRepo: target.wholeRepo };
    store.githubPulls.nudge(target.repo, rows);
    if (target.discover && now() - this.lastNudgeDiscoverAt >= NUDGE_DISCOVER_MIN_MS) {
      this.lastNudgeDiscoverAt = now();
      this.discoverAt = 0;
    }
    if (this.running) {
      // the row being read would have its nudge overwritten when its check is stored, so it is re-applied afterwards
      this.again = true;
      this.lateNudges.push([target.repo, rows]);
      return;
    }
    this.burstStart = this.cancelWake === undefined ? now() : this.burstStart;
    this.cancelWake?.();
    const wait = Math.max(0, Math.min(NUDGE_QUIET_MS, this.burstStart + NUDGE_CAP_MS - now()));
    this.cancelWake = this.schedule(() => {
      this.cancelWake = undefined;
      void this.tick();
    }, wait);
  }

  private schedule(fn: () => void, ms: number): () => void {
    if (this.options.schedule) return this.options.schedule(fn, ms);
    const handle = setTimeout(fn, ms);
    handle.unref();
    return () => clearTimeout(handle);
  }

  /** One look at every due pull request; also what the timer runs. Never throws and never overlaps itself. */
  tick(): Promise<void> {
    this.running ??= this.look().finally(() => {
      this.running = undefined;
      if (this.armed) this.start();
      if (this.again && !this.stopped) {
        this.again = false;
        for (const [repo, rows] of this.lateNudges.splice(0)) this.options.store.githubPulls.nudge(repo, rows);
        void this.tick();
      }
    });
    return this.running;
  }

  private async look(): Promise<void> {
    const { store, now } = this.options;
    this.nudgedAt = undefined;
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
    this.discoverAt = now() + (this.allInstant() ? DISCOVER_INSTANT_MS : DISCOVER_MS);
    let after: string | null = null;
    for (let page = 0; page < DISCOVER_PAGES && !this.stopped; page++) {
      const found = await this.discoverPage(after);
      // A failed page keeps the saved place, so the next look asks for it again.
      if (found === null) return;
      store.githubPulls.claimAuthored(found.pulls.map((p) => ({ repo: p.repo, prNumber: p.number, title: p.title, url: p.url, branch: p.branch })));
      // After the newest page, jump to where the last look stopped, unless there is nothing past this page at all.
      after = page === 0 && found.nextCursor !== null ? this.discoverCursor ?? found.nextCursor : found.nextCursor;
      this.discoverCursor = after;
      if (found.lowBudget || after === null) return;
    }
  }

  private allInstant(): boolean {
    const instant = this.options.instantRepos?.();
    return instant !== undefined && this.options.store.githubPulls.watchedRepos().every((w) => instant.has(w.repo));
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
    if (!reply.ok) return this.fail(batch, reply, reply.resetAt);
    const parsed = parsePrStatusResponse(reply.value);
    if (!parsed.ok) return this.fail(batch, parsed, reply.resetAt);
    const { data } = reply.value as { data: { repository: Record<string, unknown> } };
    const nodes = data.repository;
    const size = Object.keys(nodes).length;
    const nodeOf = (prNumber: number): unknown => nodes[Object.hasOwn(nodes, `pr${prNumber}`) ? `pr${prNumber}` : `pr${prNumber}of${size}`];
    const byNumber = new Map(parsed.value.map((p) => [p.number, p]));
    const unfinished = await this.completeBatch(byNumber, nodeOf);
    let pending = false;
    for (const due of batch) {
      if (this.stopped) break;
      const status = byNumber.get(due.prNumber);
      const node = nodeOf(due.prNumber);
      const incomplete = unfinished.get(due.prNumber);
      if (incomplete) {
        this.fail([due], incomplete.failure, incomplete.resetAt);
      } else if (!status) {
        if (node === null) this.gone(due);
        else this.fail([due], { code: 'github_error', message: 'Missing pull request in GitHub batch.' });
      } else {
        const result = await this.record(repo, due, status, node);
        if (result === 'stop') break;
        if (result === 'queued') pending = true;
      }
    }
    if (pending) this.options.onPendingPulls?.();
  }

  /**
   * Reads every further page of each batched pull request that has more, updating its status in place. Answers those
   * that could not be finished: a partial list is never recorded.
   */
  private async completeBatch(byNumber: Map<number, GithubPrStatus>, nodeOf: (prNumber: number) => unknown) {
    const unfinished = new Map<number, { failure: { code: string; message: string }; resetAt: number | null }>();
    const pages = this.pages();
    for (const number of byNumber.keys()) {
      if (this.stopped) break;
      const node = nodeOf(number);
      const filled = await completePullRequest(node, false, pages.fetch);
      if (!filled.ok) {
        unfinished.set(number, { failure: filled, resetAt: pages.resetAt() });
      } else if (filled.value) {
        const parsed = parsePrStatusResponse({ data: { repository: { [`pr${number}of1`]: node } } });
        if (parsed.ok && parsed.value[0]) byNumber.set(number, parsed.value[0]);
        else unfinished.set(number, { failure: parsed.ok ? { code: 'github_error', message: 'Missing pull request in GitHub pages.' } : parsed, resetAt: null });
      }
    }
    return unfinished;
  }

  /** Stores one pull request's check; stop when the limit was hit and the rest of the batch should wait. */
  private async record(repo: string, due: Due, status: GithubPrStatus, node: unknown): Promise<'stop' | 'queued' | 'continue'> {
    const { store } = this.options;
    const prior = parseSummary(due.summaryJson, repo, due.review);
    const conflicting = settleConflict(prior.conflicting, status.conflicting);
    const open = status.state === 'OPEN';
    const { ci, review: current, conflict } = fingerprints(status, conflicting);
    const { review, latest } = reviewObservation(due, prior, status, current);
    const changed = ci !== due.ci || review !== due.review || conflict !== due.conflict;
    let detail: ParsedSummary['detail'] = null;
    let legacy = false;
    if (changed && [ci, review, conflict].some(marker => marker !== null)) {
      const fetched = await this.detailFor(repo, due, status);
      if ('stop' in fetched) return fetched.stop ? 'stop' : 'continue';
      detail = fetched;
    } else if (!changed && (!prior.headOid || prior.headOid === status.headOid)) {
      detail = pruneConversation(prior, node);
      legacy = prior.legacy;
    }
    const { nextAt, finalAt } = this.nextCheck(due, open, prior.finalAt);
    const summary = encodeSummary(repo, due.prNumber, status, conflicting, detail, finalAt, legacy, latest);
    const queued = store.githubPulls.recordObservation(due.projectId, due.prNumber, {
      headSha: status.headOid, ci, review, conflict, summary,
      nextAt,
    }, { identity: due.identity, baselineReview: isHistory(due, status) });
    return queued ? 'queued' : 'continue';
  }

  /** Only commit the batch together with matching evidence. A rate limit also stops the rest of this batch. */
  private async detailFor(repo: string, due: Due, status: GithubPrStatus): Promise<SummaryDetail | { stop: boolean }> {
    const reply = await this.ask(repo, GITHUB_PR_DETAIL_QUERY, due.prNumber);
    const pages = this.pages();
    const filled = reply.ok ? await completePrDetailResponse(reply.value, pages.fetch) : reply;
    const parsed = !filled.ok ? filled : reply.ok ? parsePrDetailResponse(reply.value) : reply;
    if (!parsed.ok) {
      // Nothing is recorded, so the fingerprints still differ and the next look tries the detail again.
      this.fail([due], parsed, pages.resetAt() ?? reply.resetAt);
      return { stop: parsed.code === 'rate_limited' };
    }
    const detail = parsed.value;
    if (detail.number !== status.number || detail.headOid !== status.headOid || detail.state !== status.state ||
        detail.conflicting !== status.conflicting || ciFingerprint(detail) !== ciFingerprint(status) ||
        reviewFingerprint(detail) !== reviewFingerprint(status)) {
      this.fail([due], { code: 'github_error', message: 'Pull request changed while reading GitHub details.' });
      return { stop: false };
    }
    return summarize(repo, detail);
  }

  private nextCheck(due: Due, open: boolean, pending: number): { nextAt: number; finalAt?: number } {
    const at = this.options.now();
    if (!open) return { nextAt: at + GONE_POLL_MS };
    if (due.nudged) {
      // Only a nudge stores a final deadline. The early read consumes it even across a restart.
      this.nudgedAt ??= at;
      const nextAt = this.nudgedAt + FAST_FOLLOW_UP_MS;
      this.followUp(nextAt);
      return { nextAt, finalAt: this.nudgedAt + FOLLOW_UP_MS };
    }
    if (pending > at) {
      this.followUp(pending);
      return { nextAt: pending };
    }
    return { nextAt: at + (this.options.instantRepos?.().has(due.repo) ? INSTANT_POLL_MS : POLL_MS) };
  }

  /** Share a wake across rows with the same deadline, including when two webhook bursts overlap. */
  private followUp(at: number): void {
    if (this.followUps.has(at)) return;
    const cancel = this.schedule(() => {
      this.followUps.delete(at);
      if (this.running) this.again = true;
      else void this.tick();
    }, Math.max(0, at - this.options.now()));
    this.followUps.set(at, cancel);
  }

  /** GitHub does not show this pull request: nothing to alert about; its project's next report drops or revives it. */
  private gone(due: Due): void {
    const { store, now } = this.options;
    const prUrl = derivePullUrl(due.repo, due.prNumber);
    store.githubPulls.recordObservation(due.projectId, due.prNumber, {
      headSha: null, ci: null, review: null, conflict: null,
      summary: { v: SUMMARY_VERSION, conflicting: null, state: 'GONE', ...(prUrl ? { prUrl } : {}), detail: null },
      nextAt: now() + GONE_POLL_MS,
    }, { identity: due.identity });
  }

  /** Counts a failure for each of `pulls`; a rate limit also holds back every other request until its reset. */
  private fail(pulls: readonly Due[], failure: { readonly code: string; readonly message: string }, resetAt: number | null = null): void {
    const { store, now } = this.options;
    const limited = failure.code === 'rate_limited';
    for (const due of pulls) {
      const wait = Math.min(BACKOFF_MAX_MS, Math.max(backoffMs(due.failures), limited && resetAt !== null ? resetAt - now() : 0));
      store.githubPulls.recordFailure(due, now() + wait);
      if (limited) this.pausedUntil = Math.max(this.pausedUntil, now() + wait);
    }
    console.error(`relay-server: GitHub watcher: ${failure.message}`);
  }

  private ask(repo: string, query: string, prNumber?: number): Promise<Reply> {
    const [owner, name] = repo.split('/');
    const variables = ['-f', `owner=${owner}`, '-f', `name=${name}`, ...(prNumber === undefined ? [] : ['-F', `number=${prNumber}`])];
    return this.graphql(query, variables);
  }

  /** Further pages of a pull request's lists. Once GitHub limits one, the rest are not sent. */
  private pages(): { fetch: GithubPageFetch; resetAt: () => number | null } {
    let resetAt: number | null = null;
    let limited: Extract<Awaited<ReturnType<GithubPageFetch>>, { ok: false }> | undefined;
    const fetch: GithubPageFetch = async (query, { id, cursor }) => {
      if (limited) return limited;
      const reply = await this.graphql(query, ['-f', `id=${id}`, '-f', `cursor=${cursor}`]);
      resetAt = reply.resetAt;
      if (!reply.ok) return { ok: false, code: reply.code === 'rate_limited' ? 'rate_limited' : 'invalid_response', message: reply.message };
      // A limit can arrive inside an answer GitHub otherwise accepted.
      const failure = parsePrStatusResponse(reply.value);
      if (!failure.ok && failure.code === 'rate_limited') limited = failure;
      return limited ?? { ok: true, value: reply.value };
    };
    return { fetch, resetAt: () => resetAt };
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

function reviewObservation(due: Due, prior: ParsedSummary, status: GithubPrStatus, current: string | null) {
  // A resolved thread can expose older activity. Keep the high-water mark even across empty windows.
  const mark = latestSummaryMark(status.latestReview);
  // With no recoverable ordering, baseline a checked legacy row silently. A modern empty window can receive its first comment.
  const newer = mark && (prior.latest ? compareByActivity(mark, prior.latest) > 0
    : due.firstCheck || (due.review === null && !!prior.headOid));
  const latest = newer ? mark : prior.latest ?? mark;
  const review = newer || current === due.review ? current : null;
  return { review, latest };
}

interface SummaryAnnotation {
  path?: string;
  line?: number;
  level: string;
  message: string;
  excerpted?: true;
}

interface SummaryFailedCheck {
  name: string;
  checkId?: number;
  url?: string;
  annotations: SummaryAnnotation[];
  totalAnnotations?: number;
  truncated?: true;
}

interface SummaryGroup {
  kind: 'review' | 'thread' | 'comment';
  threadId?: string;
  path?: string;
  line?: number;
  startLine?: number;
  outdated?: true;
  totalMessages?: number;
  partial?: true;
}

interface SummaryItem {
  id: string;
  g: number;
  at: string;
  editedAt?: string;
  author: { login: string; role?: 'team' | 'bot' | 'outsider' };
  verdict?: string;
  body: string;
  excerpted?: true;
}

interface SummaryDetail {
  title: string;
  focusId?: string;
  checksPartial?: true;
  activityPartial?: true;
  partial?: true;
  totalFailedChecks?: number;
  totalGroups?: number;
  totalItems?: number;
  failedChecks: SummaryFailedCheck[];
  groups: SummaryGroup[];
  items: SummaryItem[];
}

interface LegacyDetail {
  failedChecks: { name: string }[];
  items: { author: { login: string }; body: string }[];
}

interface SummaryEnvelope {
  // Review fingerprints omit the head, and listDue doesn't expose the row's head SHA.
  headOid: string;
  v?: number;
  state: GithubPrStatus['state'] | 'GONE';
  conflicting: boolean | null;
  finalAt?: number;
  prUrl?: string;
  draft?: boolean;
  checks?: Exclude<GithubPrStatus['checks'], 'UNKNOWN'>;
  review?: string;
  conflictCertain?: boolean;
  openThreads?: number;
  threadsPartial?: true;
  latest?: { id: string; at: string; editedAt?: string };
  checksPartial?: true;
  activityPartial?: true;
  detail: SummaryDetail | LegacyDetail | null;
}

interface ParsedSummary {
  headOid?: string | undefined;
  latest?: SummaryEnvelope['latest'];
  conflicting: boolean | null;
  detail: SummaryDetail | LegacyDetail | null;
  legacy: boolean;
  finalAt: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const positiveInt = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : undefined);
const utf8Bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

function clipCodePoints(text: string, maxChars: number): { value: string; truncated: boolean } {
  if (maxChars <= 0) return { value: '', truncated: text.length > 0 };
  const chars = [...text];
  if (chars.length <= maxChars) return { value: text, truncated: false };
  return { value: chars.slice(0, maxChars).join(''), truncated: true };
}

function sanitizeText(raw: unknown, maxChars: number): { value: string; truncated: boolean } {
  if (typeof raw !== 'string') return { value: '', truncated: false };
  return clipCodePoints(sanitizeGithubText(raw), maxChars);
}

function sanitizePath(raw: unknown, maxChars = MAX_PATH_CHARS): { value: string; truncated: boolean } {
  if (typeof raw !== 'string') return { value: '', truncated: false };
  const clean = sanitizeGithubText(raw).replace(/[\t\n]+/g, ' ').replace(/\\/g, '/').trim();
  return clipCodePoints(clean, maxChars);
}

function validRepoParts(repo: string): readonly [string, string] | null {
  const parts = repo.split('/');
  if (parts.length !== 2) return null;
  const [owner, name] = parts;
  if (!owner || !name || owner === '.' || owner === '..' || name === '.' || name === '..') return null;
  if (!REPO_PART_RE.test(owner) || !REPO_PART_RE.test(name)) return null;
  return [owner.toLowerCase(), name.toLowerCase()];
}

function derivePullUrl(repo: string, prNumber: number): string | null {
  const parts = validRepoParts(repo);
  if (!parts || !Number.isSafeInteger(prNumber) || prNumber <= 0) return null;
  return `https://github.com/${parts[0]}/${parts[1]}/pull/${prNumber}`;
}

function parseSafeGithubUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.length > MAX_URL_CHARS) return null;
  try {
    const parsed = new URL(trimmed);
    const ok = parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'github.com'
      && parsed.port === '' && parsed.username === '' && parsed.password === '' && parsed.search === '' && parsed.hash === '';
    return ok ? parsed : null;
  } catch {
    return null;
  }
}

/** Accepts only HTTPS GitHub Actions run/job links for the trusted repository; never fabricates URLs from check IDs. */
function validateActionsUrl(raw: unknown, repo: string): string | null {
  const parts = validRepoParts(repo);
  const parsed = parts ? parseSafeGithubUrl(raw) : null;
  const match = parsed ? ACTIONS_PATH_RE.exec(parsed.pathname) : null;
  if (!parts || !match) return null;
  const [, owner, name, runId, jobId] = match;
  if (owner!.toLowerCase() !== parts[0] || name!.toLowerCase() !== parts[1]) return null;
  const base = `https://github.com/${parts[0]}/${parts[1]}/actions/runs/${runId}`;
  return jobId === undefined ? base : `${base}/job/${jobId}`;
}

// Saved evidence must satisfy the same bounds as fresh evidence before it reaches trimming or Inbox.
// Clipping a sanitized excerpt may leave a trailing space.
const textField = (limit: number) => (value: unknown): boolean =>
  typeof value === 'string' && [...value].length <= limit && sanitizeGithubText(value) === value.trimEnd();
const fields = (row: Record<string, unknown>, allowed: Record<string, (value: unknown) => boolean>): boolean =>
  Object.entries(row).every(([key, value]) => Object.hasOwn(allowed, key) && allowed[key]!(value));
const count = (value: unknown): boolean => positiveInt(value) !== undefined;
const flag = (value: unknown): boolean => value === true;
const pathField = (value: unknown): boolean => typeof value === 'string' && sanitizePath(value).value === value.trimEnd() && [...value].length <= MAX_PATH_CHARS;
const idField = textField(MAX_ID_CHARS);
const timeField = textField(MAX_TIME_CHARS);

function validAnnotation(a: unknown): boolean {
  return isRecord(a) && typeof a.level === 'string' && typeof a.message === 'string'
    && fields(a, { path: pathField, line: count, level: textField(MAX_LEVEL_CHARS), message: textField(MAX_ANNOTATION_CHARS), excerpted: flag });
}

function validCheck(c: unknown, repo: string): boolean {
  if (!isRecord(c) || typeof c.name !== 'string' || !Array.isArray(c.annotations)) return false;
  if (c.url !== undefined) {
    const url = validateActionsUrl(c.url, repo);
    if (url) c.url = url;
    else delete c.url;
  }
  // Older writers treated a full window as an exact count.
  if (c.totalAnnotations === ANNOTATION_WINDOW) {
    delete c.totalAnnotations;
    c.truncated = true;
  }
  return fields(c, {
    name: textField(MAX_NAME_CHARS), checkId: count, url: (v) => typeof v === 'string',
    annotations: (v) => Array.isArray(v) && v.length <= MAX_ANNOTATIONS && v.every(validAnnotation),
    totalAnnotations: (v) => count(v) && Number(v) < ANNOTATION_WINDOW, truncated: flag,
  });
}

function validGroup(g: unknown): boolean {
  return isRecord(g) && (g.kind === 'review' || g.kind === 'thread' || g.kind === 'comment')
    && fields(g, { kind: () => true, threadId: idField, path: pathField, line: count, startLine: count, outdated: flag, totalMessages: count, partial: flag });
}

function validItem(i: unknown, groupCount: number): boolean {
  return isRecord(i) && typeof i.id === 'string' && typeof i.at === 'string' && typeof i.body === 'string'
    && typeof i.g === 'number' && Number.isInteger(i.g) && i.g >= 0 && i.g < groupCount && isRecord(i.author)
    && fields(i, {
      id: idField, at: timeField, editedAt: timeField, g: () => true, body: textField(MAX_BODY_CHARS),
      verdict: textField(MAX_VERDICT_CHARS), excerpted: flag,
      author: (a) => isRecord(a) && typeof a.login === 'string' && fields(a, {
        login: textField(MAX_LOGIN_CHARS), role: (v) => v === 'team' || v === 'bot' || v === 'outsider',
      }),
    });
}

function isV1Detail(d: unknown, repo: string): d is SummaryDetail {
  if (!isRecord(d) || typeof d.title !== 'string' || !Array.isArray(d.groups) || !Array.isArray(d.items) || !Array.isArray(d.failedChecks)) return false;
  const groupCount = d.groups.length;
  return fields(d, {
    title: textField(MAX_TITLE_CHARS), focusId: idField, checksPartial: flag, activityPartial: flag, partial: flag,
    totalFailedChecks: count, totalGroups: count, totalItems: count,
    groups: (v) => Array.isArray(v) && v.length <= MAX_GROUPS && v.every(validGroup),
    items: (v) => Array.isArray(v) && v.length <= MAX_ITEMS && v.every((item) => validItem(item, groupCount)),
    failedChecks: (v) => Array.isArray(v) && v.length <= MAX_FAILED_CHECKS && v.every((c) => validCheck(c, repo)),
  }) && (d.focusId === undefined || d.items.some((item: SummaryItem) => item.id === d.focusId));
}

function legacyDetail(d: unknown): LegacyDetail | null {
  if (!isRecord(d) || !Array.isArray(d.failedChecks) || !Array.isArray(d.items)) return null;
  const failedChecks = d.failedChecks.slice(0, MAX_FAILED_CHECKS).flatMap((c: unknown) =>
    isRecord(c) && typeof c.name === 'string' ? [{ name: sanitizeText(c.name, MAX_NAME_CHARS).value }] : []);
  const items = d.items.slice(-MAX_ITEMS).flatMap((i: unknown) =>
    isRecord(i) && isRecord(i.author) && typeof i.author.login === 'string' && typeof i.body === 'string'
      ? [{ author: { login: sanitizeText(i.author.login, MAX_LOGIN_CHARS).value }, body: sanitizeText(i.body, MAX_BODY_CHARS).value }] : []);
  return failedChecks.length || items.length ? { failedChecks, items } : null;
}

function legacyTime(value: unknown): value is string {
  return typeof value === 'string' && timeField(value) && Number.isFinite(Date.parse(value));
}

// Legacy items saved creation time only. The matching fingerprint carries the last edit.
function legacyMark(detail: unknown, fingerprint: string | null): SummaryEnvelope['latest'] {
  if (!fingerprint || !isRecord(detail) || !Array.isArray(detail.items)) return undefined;
  const [id, editedAt] = fingerprint.split('@');
  if (!id || !idField(id) || editedAt === undefined || (editedAt && !legacyTime(editedAt))) return undefined;
  const item = detail.items.find((i: unknown): i is { id: string; at: string } =>
    isRecord(i) && i.id === id && legacyTime(i.at));
  return item ? { id, at: item.at, ...optional('editedAt', editedAt) } : undefined;
}

function savedMark(mark: unknown): SummaryEnvelope['latest'] {
  if (!isRecord(mark) || typeof mark.id !== 'string' || !idField(mark.id) || typeof mark.at !== 'string' || !timeField(mark.at)) return undefined;
  const editedAt = typeof mark.editedAt === 'string' && timeField(mark.editedAt) ? { editedAt: mark.editedAt } : {};
  return { id: mark.id, at: mark.at, ...editedAt };
}

function savedDeadline(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function parseSummary(json: string, repo: string, fingerprint: string | null): ParsedSummary {
  try {
    const value: unknown = JSON.parse(json);
    if (!isRecord(value)) return { conflicting: null, detail: null, legacy: false, finalAt: 0 };
    const finalAt = savedDeadline(value.finalAt);
    const conflicting = typeof value.conflicting === 'boolean' ? value.conflicting : null;
    if (Buffer.byteLength(json) > SUMMARY_MAX_BYTES) return { conflicting, detail: null, legacy: false, finalAt };
    const latest = savedMark(value.latest);
    const headOid = typeof value.headOid === 'string' ? value.headOid : undefined;
    if (value.v === SUMMARY_VERSION) {
      return { conflicting, latest, headOid, detail: isV1Detail(value.detail, repo) ? value.detail : null, legacy: false, finalAt };
    }
    // Unsupported future versions or malformed detail objects fall back safely without triggering extra reads.
    if (value.v !== undefined) return { conflicting, detail: null, legacy: false, finalAt };
    const previous = latest ?? legacyMark(value.detail, fingerprint);
    const detail = legacyDetail(value.detail);
    return { conflicting, latest: previous, headOid, detail, legacy: detail !== null, finalAt };
  } catch {
    return { conflicting: null, detail: null, legacy: false, finalAt: 0 };
  }
}

type Activity = { id: string; at: string; editedAt?: string | null };
const activityOf = (item: Activity): string => (item.editedAt && item.editedAt > item.at ? item.editedAt : item.at);

function compareByActivity(a: Activity, b: Activity): number {
  const left = activityOf(a);
  const right = activityOf(b);
  if (left !== right) return left > right ? 1 : -1;
  return a.id === b.id ? 0 : a.id > b.id ? 1 : -1;
}

function pruneConversation(prior: ParsedSummary, pullRequest: unknown): ParsedSummary['detail'] {
  const { detail } = prior;
  if (!detail?.items.length) return detail;
  // Batch nodes carry the same activity fields. Reuse the contract's visibility and edit rules without another request.
  if (!('groups' in detail)) return { ...detail, items: [] };
  const parsed = parsePrDetailResponse({ data: { repository: { pullRequest } } });
  const visible = new Map(parsed.ok ? parsed.value.items.map(item => [item.id, item]) : []);
  const before = detail.items.length;
  detail.items = detail.items.filter(item => {
    const live = visible.get(item.id);
    if (!prior.headOid || !live || live.at !== item.at || live.editedAt !== (item.editedAt ?? null)) return false;
    // Dismissal changes a review's state without editing its text.
    const verdict = summaryVerdict(live);
    if (verdict) item.verdict = verdict;
    else delete item.verdict;
    return true;
  });
  if (before === detail.items.length && visible.size === (detail.totalItems ?? before)) return detail;
  if (detail.focusId && !detail.items.some(item => item.id === detail.focusId)) delete detail.focusId;
  if (detail.items.length !== visible.size) {
    detail.partial = true;
    detail.totalItems = visible.size;
  } else delete detail.totalItems;
  delete detail.totalGroups;
  for (const group of detail.groups) delete group.totalMessages;
  pruneEmptyGroups(detail);
  return detail;
}

const annotationRank = (level: string): number => (level === 'FAILURE' ? 0 : level === 'WARNING' ? 1 : 2);
type RawDetailItem = GithubPrDetail['items'][number];
interface GroupBucket { key: string; sample: RawDetailItem; messages: RawDetailItem[]; latest: RawDetailItem }
const groupKeyOf = (item: RawDetailItem): string => (item.kind === 'thread' ? `thread:${item.thread?.id || item.path || item.id}` : `${item.kind}:${item.id}`);
const optional = <K extends string, V>(key: K, value: V | null | undefined | '' | false): Partial<Record<K, Exclude<V, null | undefined | '' | false>>> =>
  (value === null || value === undefined || value === '' || value === false ? {} : { [key]: value }) as Partial<Record<K, Exclude<V, null | undefined | '' | false>>>;

function summarizeAnnotations(raw: GithubPrDetail['failedChecks'][number]['annotations']): { annotations: SummaryAnnotation[]; truncated: boolean } {
  const ranked = raw
    .map((a, index) => ({ a, index, level: sanitizeText(a.level, MAX_LEVEL_CHARS).value || 'FAILURE' }))
    .sort((x, y) => annotationRank(x.level) - annotationRank(y.level) || x.index - y.index);
  let truncated = ranked.length > MAX_ANNOTATIONS;
  const annotations = ranked.slice(0, MAX_ANNOTATIONS).map((entry) => {
    const path = sanitizePath(entry.a.path);
    const message = sanitizeText(entry.a.message, MAX_ANNOTATION_CHARS);
    truncated ||= path.truncated || message.truncated;
    return {
      ...optional('path', path.value),
      ...optional('line', positiveInt(entry.a.line)),
      level: entry.level,
      message: message.value,
      ...optional('excerpted', message.truncated ? (true as const) : false),
    };
  });
  return { annotations, truncated };
}

function summarizeCheck(repo: string, check: GithubPrDetail['failedChecks'][number]): { check: SummaryFailedCheck; truncated: boolean } {
  const name = sanitizeText(check.name, MAX_NAME_CHARS);
  const { annotations, truncated: annTruncated } = summarizeAnnotations(check.annotations);
  const truncated = name.truncated || annTruncated;
  return {
    truncated,
    check: {
      name: name.value,
      ...optional('checkId', positiveInt(check.runId)),
      ...optional('url', validateActionsUrl(check.url, repo)),
      annotations,
      ...optional('totalAnnotations', check.annotations.length > MAX_ANNOTATIONS && check.annotations.length < ANNOTATION_WINDOW ? check.annotations.length : undefined),
      ...optional('truncated', truncated ? (true as const) : false),
    },
  };
}

function groupDetailItems(items: readonly RawDetailItem[], focusKey: string | null): GroupBucket[] {
  const byKey = new Map<string, GroupBucket>();
  for (const item of items) {
    const key = groupKeyOf(item);
    const bucket = byKey.get(key);
    if (!bucket) byKey.set(key, { key, sample: item, messages: [item], latest: item });
    else {
      bucket.messages.push(item);
      if (compareByActivity(item, bucket.latest) > 0) bucket.latest = item;
    }
  }
  return [...byKey.values()].sort((a, b) => {
    const focusDiff = Number(b.key === focusKey) - Number(a.key === focusKey);
    return focusDiff !== 0 ? focusDiff : compareByActivity(b.latest, a.latest);
  });
}

function pickDetailItems(keptBuckets: readonly GroupBucket[], focus: RawDetailItem | undefined, focusKey: string | null): Map<string, RawDetailItem[]> {
  const chosen = new Map<string, RawDetailItem[]>();
  const usedIds = new Set<string>();
  const add = (bucket: GroupBucket, item: RawDetailItem): void => {
    if (usedIds.has(item.id) || usedIds.size >= MAX_ITEMS) return;
    usedIds.add(item.id);
    const list = chosen.get(bucket.key) ?? [];
    list.push(item);
    chosen.set(bucket.key, list);
  };
  // Reserve the triggering message first, then one anchor per other kept group, then replies in the triggering group.
  const focusBucket = focus && focusKey ? keptBuckets.find((b) => b.key === focusKey) : undefined;
  if (focus && focusBucket) add(focusBucket, focus);
  for (const bucket of keptBuckets) if (bucket.key !== focusKey) add(bucket, bucket.latest);
  for (const bucket of keptBuckets) for (const msg of [...bucket.messages].reverse()) add(bucket, msg);
  return chosen;
}

function threadGroupMeta(sample: RawDetailItem): { fields: Partial<SummaryGroup>; truncated: boolean } {
  if (sample.kind !== 'thread' || !sample.thread) return { fields: {}, truncated: false };
  const threadId = sample.thread.id ? sanitizeText(sample.thread.id, MAX_ID_CHARS) : null;
  const line = positiveInt(sample.thread.line);
  const startLine = positiveInt(sample.thread.startLine);
  return {
    truncated: threadId?.truncated === true,
    fields: {
      ...optional('threadId', threadId?.value),
      ...optional('line', line),
      ...optional('startLine', startLine !== line ? startLine : undefined),
      ...optional('outdated', sample.thread.outdated ? (true as const) : false),
    },
  };
}

function buildSummaryGroup(bucket: GroupBucket, partialGroup: boolean): { group: SummaryGroup; truncated: boolean } {
  const path = sanitizePath(bucket.sample.path);
  const thread = threadGroupMeta(bucket.sample);
  return {
    truncated: path.truncated || thread.truncated || partialGroup,
    group: {
      kind: bucket.sample.kind,
      ...thread.fields,
      ...optional('path', path.value),
      ...optional('totalMessages', partialGroup ? bucket.messages.length : undefined),
      ...optional('partial', partialGroup ? (true as const) : false),
    },
  };
}

const summaryVerdict = (msg: RawDetailItem) => msg.verdict ? sanitizeText(msg.verdict, MAX_VERDICT_CHARS).value : '';

function buildSummaryItem(msg: RawDetailItem, groupIndex: number): { item: SummaryItem; truncated: boolean } {
  const id = sanitizeText(msg.id, MAX_ID_CHARS);
  const at = sanitizeText(msg.at, MAX_TIME_CHARS);
  const editedAt = msg.editedAt ? sanitizeText(msg.editedAt, MAX_TIME_CHARS).value : '';
  const login = sanitizeText(msg.author.login, MAX_LOGIN_CHARS);
  const body = sanitizeText(msg.body, MAX_BODY_CHARS);
  return {
    truncated: id.truncated || body.truncated || login.truncated,
    item: {
      id: id.value,
      g: groupIndex,
      at: at.value,
      ...optional('editedAt', editedAt),
      author: { login: login.value || 'ghost', role: msg.author.kind },
      ...optional('verdict', summaryVerdict(msg)),
      body: body.value,
      ...optional('excerpted', body.truncated ? (true as const) : false),
    },
  };
}

function sortItemsFocusLast(items: SummaryItem[], focusId: string | undefined): void {
  // Keep chronological order with the triggering message last so subtitle readers using `.at(-1)` show the right comment.
  items.sort((a, b) => {
    const focusDiff = Number(focusId !== undefined && a.id === focusId) - Number(focusId !== undefined && b.id === focusId);
    return focusDiff !== 0 ? focusDiff : a.at.localeCompare(b.at) || a.id.localeCompare(b.id);
  });
}

function summarizeConversation(detail: GithubPrDetail): {
  groups: SummaryGroup[]; items: SummaryItem[]; focusId: string | undefined;
  totalGroups: number; totalItems: number; partial: boolean;
} {
  const focus = (detail.latestReview ? detail.items.find((i) => i.id === detail.latestReview!.id) : undefined)
    ?? [...detail.items].sort(compareByActivity).at(-1);
  const focusKey = focus ? groupKeyOf(focus) : null;
  const sortedBuckets = groupDetailItems(detail.items, focusKey);
  const keptBuckets = sortedBuckets.slice(0, MAX_GROUPS);
  const chosen = pickDetailItems(keptBuckets, focus, focusKey);
  const groups: SummaryGroup[] = [];
  const items: SummaryItem[] = [];
  let partial = sortedBuckets.length > MAX_GROUPS;
  for (const bucket of keptBuckets) {
    const msgs = chosen.get(bucket.key);
    if (!msgs?.length) continue;
    const builtGroup = buildSummaryGroup(bucket, msgs.length < bucket.messages.length);
    partial ||= builtGroup.truncated;
    const groupIndex = groups.push(builtGroup.group) - 1;
    for (const msg of msgs) {
      const builtItem = buildSummaryItem(msg, groupIndex);
      partial ||= builtItem.truncated;
      items.push(builtItem.item);
    }
  }
  const focusId = focus ? sanitizeText(focus.id, MAX_ID_CHARS).value : undefined;
  sortItemsFocusLast(items, focusId);
  partial ||= items.length < detail.items.length;
  return { groups, items, focusId, totalGroups: sortedBuckets.length, totalItems: detail.items.length, partial };
}

/** Compact, prioritized summary of a pull request's failing checks and review conversation. */
function summarize(repo: string, detail: GithubPrDetail): SummaryDetail {
  const title = sanitizeText(detail.title, MAX_TITLE_CHARS);
  const checkResults = detail.failedChecks.slice(0, MAX_FAILED_CHECKS).map((c) => summarizeCheck(repo, c));
  const conv = summarizeConversation(detail);
  const partial = title.truncated || detail.checksPartial || detail.activityPartial || detail.failedChecks.length > MAX_FAILED_CHECKS
    || checkResults.some((r) => r.truncated) || conv.partial;
  return {
    title: title.value,
    ...optional('focusId', conv.focusId),
    ...optional('checksPartial', detail.checksPartial ? (true as const) : false),
    ...optional('activityPartial', detail.activityPartial ? (true as const) : false),
    ...optional('partial', partial ? (true as const) : false),
    ...optional('totalFailedChecks', detail.failedChecks.length > MAX_FAILED_CHECKS ? detail.failedChecks.length : undefined),
    ...optional('totalGroups', conv.totalGroups > MAX_GROUPS ? conv.totalGroups : undefined),
    ...optional('totalItems', conv.items.length < conv.totalItems ? conv.totalItems : undefined),
    failedChecks: checkResults.map((r) => r.check),
    groups: conv.groups,
    items: conv.items,
  };
}

function latestSummaryMark(mark: GithubPrStatus['latestReview']): SummaryEnvelope['latest'] | undefined {
  if (!mark) return undefined;
  const id = sanitizeText(mark.id, MAX_ID_CHARS).value;
  const at = sanitizeText(mark.at, MAX_TIME_CHARS).value;
  const editedAt = mark.editedAt ? sanitizeText(mark.editedAt, MAX_TIME_CHARS).value : '';
  return id && at ? { id, at, ...optional('editedAt', editedAt) } : undefined;
}

function encodeSummary(
  repo: string, prNumber: number, status: GithubPrStatus, conflicting: boolean | null,
  detail: SummaryDetail | LegacyDetail | null, finalAt: number | undefined, legacy: boolean, latest: SummaryEnvelope['latest'],
): Record<string, unknown> {
  const review = status.reviewDecision ? sanitizeText(status.reviewDecision, MAX_REVIEW_DECISION_CHARS).value : '';
  const envelope: SummaryEnvelope = {
    ...optional('v', legacy ? undefined : SUMMARY_VERSION),
    state: status.state,
    headOid: sanitizeText(status.headOid, MAX_ID_CHARS).value,
    conflicting,
    ...optional('finalAt', finalAt !== undefined && finalAt > 0 ? finalAt : undefined),
    ...optional('prUrl', derivePullUrl(repo, prNumber)),
    ...(status.draft === null ? {} : { draft: status.draft }),
    ...optional('checks', status.checks !== 'UNKNOWN' ? status.checks : undefined),
    ...optional('review', review),
    conflictCertain: status.conflicting !== null,
    ...optional('openThreads', status.openThreads),
    ...optional('threadsPartial', status.threadsPartial ? (true as const) : false),
    ...optional('latest', latest),
    ...optional('checksPartial', status.checksPartial ? (true as const) : false),
    ...optional('activityPartial', status.activityPartial ? (true as const) : false),
    detail,
  };
  return fitSummary(envelope, legacy) as unknown as Record<string, unknown>;
}

const fits = (envelope: SummaryEnvelope): boolean => utf8Bytes(envelope) <= SUMMARY_BUDGET_BYTES;

function pruneEmptyGroups(detail: SummaryDetail): void {
  const used = new Set(detail.items.map((item) => item.g));
  if (used.size === detail.groups.length) return;
  const remap = new Map<number, number>();
  const kept: SummaryGroup[] = [];
  detail.groups.forEach((group, oldIdx) => {
    if (!used.has(oldIdx)) return;
    remap.set(oldIdx, kept.length);
    kept.push(group);
  });
  detail.groups = kept;
  for (const item of detail.items) item.g = remap.get(item.g) ?? 0;
}

function shrinkField(text: string): string {
  const chars = [...text];
  return chars.length === 0 ? '' : chars.slice(0, Math.floor(chars.length / 2)).join('');
}

function dropNonFocusItems(envelope: SummaryEnvelope, detail: SummaryDetail, totalItems: number, totalGroups: number): void {
  // Drop non-focus messages (non-focus groups first, oldest first within a group), keeping the triggering message.
  while (!fits(envelope) && detail.items.length > 1) {
    const focusGroup = detail.focusId ? detail.items.find((i) => i.id === detail.focusId)?.g : undefined;
    let dropIdx = detail.items.findIndex((i) => i.id !== detail.focusId && i.g !== focusGroup);
    if (dropIdx === -1) dropIdx = detail.items.findIndex((i) => i.id !== detail.focusId);
    if (dropIdx === -1) break;
    const dropped = detail.items[dropIdx]!;
    const group = detail.groups[dropped.g];
    if (group) {
      group.totalMessages ??= detail.items.filter((i) => i.g === dropped.g).length;
      group.partial = true;
    }
    detail.items.splice(dropIdx, 1);
    detail.totalItems = totalItems;
    detail.partial = true;
    pruneEmptyGroups(detail);
    if (detail.groups.length < totalGroups) detail.totalGroups = totalGroups;
  }
}

function dropSecondaryChecks(envelope: SummaryEnvelope, detail: SummaryDetail, totalChecks: number): void {
  while (!fits(envelope) && detail.failedChecks.length > 1) {
    detail.failedChecks.pop();
    detail.totalFailedChecks = totalChecks;
    detail.partial = true;
  }
  const first = detail.failedChecks[0];
  if (first && !fits(envelope) && first.annotations.length > 1) trimAnnotations(first, detail, 1);
}

function trimAnnotations(check: SummaryFailedCheck, detail: SummaryDetail, keep: number): void {
  // A previously truncated check without a total may represent a full GitHub window.
  if (!check.truncated) check.totalAnnotations = check.annotations.length;
  check.annotations.length = keep;
  check.truncated = true;
  detail.partial = true;
}

function shrinkPrimaryTexts(envelope: SummaryEnvelope, detail: SummaryDetail): void {
  // Shrink by code points so surrogate pairs are never split, balancing the focus message and first annotation.
  const item = detail.items[0];
  const ann = detail.failedChecks[0]?.annotations[0];
  while (!fits(envelope)) {
    const itemLen = item ? [...item.body].length : 0;
    const annLen = ann ? [...ann.message].length : 0;
    if (itemLen === 0 && annLen === 0) break;
    if (item && itemLen >= annLen) {
      item.body = shrinkField(item.body);
      item.excerpted = true;
    } else if (ann) {
      ann.message = shrinkField(ann.message);
      ann.excerpted = true;
      detail.failedChecks[0]!.truncated = true;
    }
    detail.partial = true;
  }
  while (!fits(envelope) && detail.title.length > 0) {
    detail.title = shrinkField(detail.title);
    detail.partial = true;
  }
}

function stripPrimaryCheck(envelope: SummaryEnvelope, detail: SummaryDetail): void {
  const check = detail.failedChecks[0];
  if (!check || fits(envelope)) return;
  const ann = check.annotations[0];
  if (ann?.path) { delete ann.path; check.truncated = true; detail.partial = true; }
  if (!fits(envelope) && check.annotations.length > 0) trimAnnotations(check, detail, 0);
  if (!fits(envelope) && check.url) { delete check.url; detail.partial = true; }
  while (!fits(envelope) && check.name.length > 0) {
    check.name = shrinkField(check.name);
    check.truncated = true;
    detail.partial = true;
  }
}

function stripPrimaryItem(envelope: SummaryEnvelope, detail: SummaryDetail): void {
  const drops: [Record<string, unknown> | undefined, string][] = [
    [detail.items[0] as unknown as Record<string, unknown> | undefined, 'verdict'],
    [detail.items[0] as unknown as Record<string, unknown> | undefined, 'editedAt'],
    [detail.groups[0] as unknown as Record<string, unknown> | undefined, 'path'],
    [detail.groups[0] as unknown as Record<string, unknown> | undefined, 'threadId'],
  ];
  for (const [obj, key] of drops) {
    if (fits(envelope)) return;
    if (obj && key in obj) { delete obj[key]; detail.partial = true; }
  }
  const item = detail.items[0];
  if (!item) return;
  while (!fits(envelope) && item.author.login.length > 1) item.author.login = shrinkField(item.author.login) || 'g';
  while (!fits(envelope) && item.id.length > 0) item.id = shrinkField(item.id);
}

/** Enforces the strict UTF-8 byte cap while preserving the triggering message and first failure until last. */
function fitSummary(envelope: SummaryEnvelope, legacy: boolean): SummaryEnvelope {
  if (fits(envelope)) return envelope;
  if (legacy || !envelope.detail || !('groups' in envelope.detail)) {
    envelope.detail = null;
    envelope.v = SUMMARY_VERSION;
    return fits(envelope) ? envelope : trimEnvelope(envelope);
  }
  const detail = structuredClone(envelope.detail);
  envelope.detail = detail;
  const totalItems = detail.totalItems ?? detail.items.length;
  const totalChecks = detail.totalFailedChecks ?? detail.failedChecks.length;
  const totalGroups = detail.totalGroups ?? detail.groups.length;
  dropNonFocusItems(envelope, detail, totalItems, totalGroups);
  dropSecondaryChecks(envelope, detail, totalChecks);
  shrinkPrimaryTexts(envelope, detail);
  stripPrimaryCheck(envelope, detail);
  if (!fits(envelope)) stripPrimaryItem(envelope, detail);
  if (!fits(envelope)) {
    envelope.detail = null;
    return fits(envelope) ? envelope : trimEnvelope(envelope);
  }
  return envelope;
}

/** Final guard when even metadata without `detail` exceeds the budget. */
function trimEnvelope(envelope: SummaryEnvelope): SummaryEnvelope {
  if (!fits(envelope) && envelope.latest) delete envelope.latest;
  if (!fits(envelope) && envelope.review) delete envelope.review;
  if (!fits(envelope) && envelope.prUrl) delete envelope.prUrl;
  return envelope;
}

/** The host's own `gh`, signed in by the owner; secrets of the sidecar are stripped from its environment. `env` is laid over it so callers sending secrets can switch `gh`'s debug trace off. */
export const runGh = (args: readonly string[], stdin: string, env: Readonly<Record<string, string>> = {}): Promise<GhOutput> => runProgram('gh', args, GH_TIMEOUT_MS, env, stdin);
