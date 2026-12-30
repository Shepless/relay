import {
  ciFingerprint, conflictFingerprint, GITHUB_PR_DETAIL_QUERY, GITHUB_VIEWER_PULLS_QUERY, parsePrDetailResponse, parsePrStatusResponse, parseViewerPullsResponse,
  prStatusQuery, reviewFingerprint,
  settleConflict, type GithubPrDetail, type GithubWebhookTarget, type GithubPrStatus,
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
  readonly onLinkedPrSettled?: (projectId: string) => void;
}

const TICK_MS = 30_000;
const GH_TIMEOUT_MS = 30_000;
/** A healthy pull request is looked at about this often; GitHub's limit is 5,000 points an hour and a batch costs one. */
const POLL_MS = 2 * 60_000;
/** A pull request GitHub no longer shows (deleted or inaccessible) is looked at hourly until its project reports it gone. */
/** A repository with a verified webhook is only re-read this often, as a silent safety net. */
const INSTANT_POLL_MS = 10 * 60_000;
/** After a read that a webhook caused, one more read follows this much later to catch a state GitHub had not settled yet. */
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
/** The signed-in user's own pull requests are looked for this often, in at most three pages of a hundred. */
const DISCOVER_MS = 5 * 60_000;
/** With every watched repository verified, new pull requests also arrive by webhook, so discovery is only a safety net. */
const DISCOVER_INSTANT_MS = 30 * 60_000;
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
  private lastNudgeDiscoverAt = -Infinity;
  /** The wake timer of a nudge burst, and when that burst began (for the cap). */
  private cancelWake: (() => void) | undefined;
  private burstStart = 0;
  /** A nudge landed during a look: it runs once more, and the rows the nudge touched are made due again first. */
  private again = false;
  private lateNudges: Parameters<GlobalStore['githubPulls']['nudge']>[] = [];
  /** One follow-up timer per look that read nudged rows, so a later nudged check never waits behind an earlier one's timer. */
  private readonly followUps = new Set<() => void>();
  private followUpArmed = false;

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
    for (const cancel of this.followUps) cancel();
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
    this.followUpArmed = false;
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
      if (found === null) return;
      store.githubPulls.claimAuthored(found.pulls.map((p) => ({ repo: p.repo, prNumber: p.number, title: p.title, url: p.url, branch: p.branch })));
      if (found.lowBudget || found.nextCursor === null) return;
      after = found.nextCursor;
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
    const fetched = await this.detailFor(repo, due, prior.detail, changed && (ci ?? review ?? conflict) !== null, changed);
    if ('stop' in fetched) return !fetched.stop;
    const { detail } = fetched;
    store.githubPulls.recordObservation(due.projectId, due.prNumber, {
      headSha: status.headOid, ci, review, conflict, summary: { conflicting, state: status.state, detail }, nextAt: now() + this.pollMs(repo, due.nudged, open),
    }, { baselineReview: isHistory(due, status) });
    this.afterRecord(due, open, prior.state);
    return true;
  }

  private afterRecord(due: Due, open: boolean, priorState: string | null): void {
    if (open) {
      if (due.nudged) this.followUp();
    } else if (due.linked && priorState !== 'MERGED' && priorState !== 'CLOSED') this.options.onLinkedPrSettled?.(due.projectId);
  }

  /** The alert detail to keep: fetched when a fingerprint moved to something alertable, else kept or cleared. `stop` says whether the failure was a rate limit that holds back the rest of the batch. */
  private async detailFor(repo: string, due: Due, prior: unknown, alertable: boolean, changed: boolean): Promise<{ detail: unknown } | { stop: boolean }> {
    if (!alertable) return { detail: changed ? null : prior };
    const reply = await this.ask(repo, GITHUB_PR_DETAIL_QUERY, due.prNumber);
    const parsed = reply.ok ? parsePrDetailResponse(reply.value) : reply;
    if (!parsed.ok) {
      // Nothing is recorded, so the fingerprints still differ and the next look tries the detail again.
      this.fail([due], parsed, reply.resetAt);
      return { stop: parsed.code === 'rate_limited' };
    }
    return { detail: summarize(parsed.value) };
  }

  /** The wait until a healthy open pull request is read again: a nudged one is read once more shortly, to catch what GitHub had not settled. */
  private pollMs(repo: string, nudged: boolean, open: boolean): number {
    if (!open) return GONE_POLL_MS;
    if (nudged) return FOLLOW_UP_MS;
    return this.options.instantRepos?.().has(repo) ? INSTANT_POLL_MS : POLL_MS;
  }

  /**
   * The follow-up read is woken by its own timer, since the ordinary tick is slower than twenty seconds. Rows nudged in one
   * look share their timer; each look arms its own, so overlapping nudged checks each get theirs on time. A timer that fires
   * during a look asks for one more look afterwards, so the rows it was set for are not skipped.
   */
  private followUp(): void {
    if (this.followUpArmed) return;
    this.followUpArmed = true;
    const cancel = this.schedule(() => {
      this.followUps.delete(cancel);
      if (this.running) this.again = true;
      else void this.tick();
    }, FOLLOW_UP_MS);
    this.followUps.add(cancel);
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

function parseSummary(json: string): { conflicting: boolean | null; detail: unknown; state: string | null } {
  try {
    const value = JSON.parse(json) as { conflicting?: unknown; detail?: unknown; state?: unknown };
    return { conflicting: typeof value.conflicting === 'boolean' ? value.conflicting : null, detail: value.detail ?? null, state: typeof value.state === 'string' ? value.state : null };
  } catch {
    return { conflicting: null, detail: null, state: null };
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

/** The host's own `gh`, signed in by the owner; secrets of the sidecar are stripped from its environment. `env` is laid over it so callers sending secrets can switch `gh`'s debug trace off. */
export const runGh = (args: readonly string[], stdin: string, env: Readonly<Record<string, string>> = {}): Promise<GhOutput> => runProgram('gh', args, GH_TIMEOUT_MS, env, stdin);
