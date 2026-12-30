import { randomBytes } from 'node:crypto';
import {
  deliveryProblem, GITHUB_WEBHOOK_PROBLEMS, githubWebhookUrl, hookNeedsUpdate, type GithubHook, type GithubWebhookProblem, type WebhookStatus,
} from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import type { SecretBox } from '../control/secret-box';
import { createHook, deleteHook, listHooks, patchHook, pingHook, type HookResult, type RunHookGh } from './github-hook-api';

export interface GithubWebhooksOptions {
  readonly store: Pick<GlobalStore, 'githubWebhooks' | 'githubPulls' | 'hostAccess'>;
  /** Sealed with `SecretBox(hostKey, 1, 'github_webhook')`; the repository is the sealed secret's id. */
  readonly box: SecretBox;
  readonly run: RunHookGh;
  readonly now: () => number;
  /** A fresh signing secret; tests pass a counter. */
  readonly makeSecret?: () => string;
}

type Row = NonNullable<ReturnType<GlobalStore['githubWebhooks']['get']>>;
type SyncOptions = { readonly force?: boolean };

const DEBOUNCE_MS = 1_000;
const TICK_MS = 60_000;
const DUE_LIMIT = 50;
/** A hook that is not yet known to work is read back this soon after it was made or patched, if no signed delivery arrived. */
const FIRST_CHECK_MS = 15_000;
/** After a re-register, deliveries signed with the old secret still verify for this long: GitHub may have them in flight. */
const GRACE_MS = 60_000;
const REGISTERED_MS = 5 * 60_000;
const REGISTERED_PROBLEM_MS = 15 * 60_000;
const VERIFIED_MS = 60 * 60_000;
const BLOCKED_MS = 6 * 60 * 60_000;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 60 * 60_000;
const RATE_LIMIT_PAUSE_MS = 60_000;
/** Everything the owner can fix; these stop webhook registration for the repository, never its pull request alerts. */
const DURABLE: ReadonlySet<string> = new Set(['no_admin', 'gh_missing', 'gh_signed_out', 'hook_limit', 'rejected']);

const backoffMs = (failures: number): number => Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(failures, 16));
const asProblem = (value: string | null): GithubWebhookProblem | null => GITHUB_WEBHOOK_PROBLEMS.find((p) => p === value) ?? null;

/**
 * Keeps one GitHub webhook per watched repository registered, signed with its own sealed secret, and says whether it works.
 * Every failure leaves that repository on the watcher's background checks; nothing here can stop pull request alerts.
 * One `gh` call runs at a time host-wide, and a rate limit pauses them all.
 */
export class GithubWebhooks {
  private lane: Promise<unknown> = Promise.resolve();
  private readonly syncing = new Map<string, Promise<void>>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private debounce: NodeJS.Timeout | undefined;
  private ticker: NodeJS.Timeout | undefined;
  private reconciling: Promise<void> | undefined;
  private again = false;
  private stopped = false;
  private pausedUntil = 0;
  /** The webhook address every hook was last moved to; a new public address moves hooks at once instead of at their own pace. */
  private movedTo: string | undefined;
  /** The secret a hook had before its last re-register, until `until`. Memory only: it is worth one minute. */
  private readonly previous = new Map<number, { secret: string; until: number }>();

  constructor(private readonly options: GithubWebhooksOptions) {}

  /** Starts the one-minute timer that picks up due hooks. */
  start(): void {
    this.stopped = false;
    this.ticker ??= setInterval(() => this.reconcileSoon(), TICK_MS);
    this.ticker.unref();
    this.reconcileSoon();
  }

  /** Stops every timer and waits for the work in flight. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.ticker);
    clearTimeout(this.debounce);
    this.ticker = this.debounce = undefined;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    await this.reconciling;
    await this.lane;
  }

  /** Every secret a delivery on this hook may be signed with: the current one, and the old one right after a re-register. */
  secretForHook(hookId: number): string[] {
    const { githubWebhooks } = this.options.store;
    const row = githubWebhooks.getByHookId(hookId);
    if (row === undefined || row.secretBlob === null || row.secretKeyVersion === null) return [];
    const current = this.options.box.open(row.repo, row.secretBlob, row.secretKeyVersion);
    const old = this.previous.get(hookId);
    if (old !== undefined && old.until <= this.options.now()) this.previous.delete(hookId);
    return [current, old !== undefined && old.until > this.options.now() ? old.secret : null].filter((s): s is string => s !== null);
  }

  /** A correctly signed delivery arrived: marks the hook working. False when no hook has this id. */
  delivered(hookId: number, now: number): boolean {
    return this.options.store.githubWebhooks.markDelivered(hookId, now);
  }

  reconcileSoon(): void {
    if (this.stopped) return;
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => void this.reconcile(), DEBOUNCE_MS);
    this.debounce.unref();
  }

  /** Brings GitHub in line with what is watched. Never throws; calls made while one runs fold into one more pass. */
  reconcile(): Promise<void> {
    if (this.reconciling) {
      this.again = true;
      return this.reconciling;
    }
    this.reconciling = this.pass().finally(() => {
      this.reconciling = undefined;
      if (this.again) {
        this.again = false;
        this.reconcileSoon();
      }
    });
    return this.reconciling;
  }

  /** The state of one project's repository webhook; `refresh` reads the hook back from GitHub first. */
  async statusForProject(projectId: string, options: { refresh?: boolean } = {}): Promise<WebhookStatus> {
    const repo = this.repoOf(projectId);
    if (repo !== null && options.refresh === true && this.options.store.hostAccess.get().publicUrl !== null) {
      const row = this.options.store.githubWebhooks.get(repo);
      if (row !== undefined && row.state !== 'removed') await this.sync(repo);
    }
    return this.statusOf(repo);
  }

  /** The owner's "Re-register": starts over if removed, makes sure the hook exists and renews its secret. */
  async registerForProject(projectId: string): Promise<WebhookStatus> {
    const repo = this.repoOf(projectId);
    if (repo !== null && this.options.store.hostAccess.get().publicUrl !== null) {
      this.options.store.githubWebhooks.upsertPending(repo);
      await this.sync(repo, { force: true });
    }
    return this.statusOf(repo);
  }

  /** The owner's "Remove": deletes the hook and keeps a marker so it is never registered again by itself. */
  async removeForProject(projectId: string): Promise<WebhookStatus> {
    const repo = this.repoOf(projectId);
    const row = repo === null ? undefined : this.options.store.githubWebhooks.get(repo);
    if (repo !== null && row !== undefined && row.state !== 'removed') {
      const done = await this.deleteOurs(repo, row);
      if (done) this.leave(repo, row, () => this.options.store.githubWebhooks.setRemoved(repo));
    }
    return this.statusOf(repo);
  }

  /** "Check again": every hook that is not working reads back (and is pinged) now. Returns how many were made due. */
  async recheckAll(): Promise<number> {
    const due = this.options.store.githubWebhooks.markDueForRecheck('unverified');
    await this.reconcile();
    return due;
  }

  private repoOf(projectId: string): string | null {
    return this.options.store.githubPulls.watchedRepos().find((w) => w.projectId === projectId)?.repo ?? null;
  }

  private statusOf(repo: string | null): WebhookStatus {
    const { githubWebhooks, hostAccess } = this.options.store;
    const publicUrl = hostAccess.get().publicUrl;
    const webhookUrl = publicUrl === null ? null : githubWebhookUrl(publicUrl);
    const row = repo === null ? undefined : githubWebhooks.get(repo);
    const base = { repo, webhookUrl, bypassPath: githubWebhookUrl(''), problem: null, detail: null, hookId: null, lastDeliveryAt: null, lastSyncAt: null, lastResponseCode: null };
    const shared = repo === null ? 0 : githubWebhooks.sharedProjectCount(repo);
    if (repo === null) return { ...base, state: 'off', instant: false, sharedProjects: 0 };
    if (publicUrl === null) return { ...base, state: 'no_public_url', instant: false, sharedProjects: shared };
    if (row === undefined) return { ...base, state: 'pending', instant: false, sharedProjects: shared };
    return {
      ...base, state: row.state, instant: row.state === 'verified', problem: asProblem(row.problem), detail: row.problemDetail, hookId: row.hookId,
      lastDeliveryAt: row.lastDeliveryAt, lastSyncAt: row.lastSyncAt, lastResponseCode: row.lastResponseCode, sharedProjects: shared,
    };
  }

  // ---------- reconcile ----------

  private async pass(): Promise<void> {
    const { githubWebhooks, hostAccess } = this.options.store;
    const publicUrl = hostAccess.get().publicUrl;
    const wanted = new Set(publicUrl === null ? [] : githubWebhooks.wanted());
    // A removed row is the owner's choice and stays; only a repository with no row at all is registered by itself.
    for (const repo of wanted) if (githubWebhooks.get(repo) === undefined) githubWebhooks.upsertPending(repo);
    const rows = githubWebhooks.listDue(Number.MAX_SAFE_INTEGER, 1000);
    for (const row of rows) {
      if (this.stopped) return;
      if (!wanted.has(row.repo)) await this.dropUnwanted(row);
    }
    if (publicUrl === null) return;
    const due = githubWebhooks.listDue(this.options.now(), DUE_LIMIT);
    for (const row of [...due, ...this.movedRows(githubWebhookUrl(publicUrl), rows, wanted, due)]) {
      if (this.stopped) return;
      if (wanted.has(row.repo)) await this.sync(row.repo);
    }
  }

  /**
   * Once per address (and per start): hooks still pointing at an old address would keep delivering there for hours otherwise.
   * More than fit in one pass are picked up by the next one.
   */
  private movedRows(url: string, rows: readonly Row[], wanted: ReadonlySet<string>, due: readonly Row[]): Row[] {
    if (this.movedTo === url) return [];
    const room = Math.max(0, DUE_LIMIT - due.length);
    const moved = rows.filter((r) => wanted.has(r.repo) && r.hookUrl !== null && r.hookUrl !== url && !due.some((d) => d.repo === r.repo));
    if (moved.length <= room) this.movedTo = url;
    return moved.slice(0, room);
  }

  /** Nobody watches this repository (or there is no public address): its hook goes, then its row. */
  private async dropUnwanted(row: Row): Promise<void> {
    const done = row.hookId === null || (await this.deleteOurs(row.repo, row));
    if (done) this.leave(row.repo, row, () => this.options.store.githubWebhooks.remove(row.repo));
  }

  /** Deletes the repository's hook. False only when GitHub should be asked again later (rate limit or a hiccup). */
  private async deleteOurs(repo: string, row: Row): Promise<boolean> {
    if (row.hookId === null) return true;
    const result = await this.call(() => deleteHook(this.client(), repo, row.hookId as number));
    // No admin rights or a missing `gh`: nothing can be deleted by anyone here, and Relay stops accepting the hook either way.
    return result.ok || DURABLE.has(result.problem);
  }

  // ---------- sync ----------

  /** Reads, mends and (when needed) creates one repository's hook. Idempotent; at most one runs per repository. */
  sync(repo: string, options: SyncOptions = {}): Promise<void> {
    const key = repo.toLowerCase();
    const running = this.syncing.get(key);
    if (running) return running;
    const work = this.syncOnce(key, options).catch((error: unknown) => {
      console.error('relay-server: GitHub webhook sync failed:', error instanceof Error ? error.message : 'unknown error');
    }).finally(() => this.syncing.delete(key));
    this.syncing.set(key, work);
    return work;
  }

  private async syncOnce(repo: string, { force = false }: SyncOptions): Promise<void> {
    const { githubWebhooks, hostAccess } = this.options.store;
    const publicUrl = hostAccess.get().publicUrl;
    const row = githubWebhooks.get(repo);
    if (publicUrl === null || row === undefined || row.state === 'removed') return;
    const url = githubWebhookUrl(publicUrl);
    const listed = await this.call(() => listHooks(this.client(), repo));
    if (!listed.ok) return this.fail(repo, row, listed);
    const ours = listed.value.filter((h) => h.url === url || (row.hookUrl !== null && h.url === row.hookUrl) || h.id === row.hookId);
    const keep = ours.find((h) => h.id === row.hookId) ?? ours.toSorted((a, b) => a.id - b.id)[0];
    // Duplicates are best effort: a failed delete is simply retried by the next sync.
    for (const extra of ours) if (extra.id !== keep?.id) await this.call(() => deleteHook(this.client(), repo, extra.id));
    if (keep === undefined) return this.create(repo, row, url);
    return this.mend(repo, row, keep, url, force);
  }

  private async create(repo: string, row: Row, url: string): Promise<void> {
    const secret = this.newSecret();
    const created = await this.call(() => createHook(this.client(), repo, { url, secret }));
    if (!created.ok) return this.fail(repo, row, created);
    // Saved BEFORE the ping: GitHub's own first message can arrive before Relay knows the hook, and a ping needs a row to land on.
    this.save(repo, row, created.value.id, url, secret, { proven: false });
    await this.ping(repo, created.value.id);
  }

  private async mend(repo: string, row: Row, hook: GithubHook, url: string, force: boolean): Promise<void> {
    const current = row.secretBlob !== null && row.secretKeyVersion !== null && hook.id === row.hookId ? this.options.box.open(repo, row.secretBlob, row.secretKeyVersion) : null;
    const needsPatch = force || current === null || hookNeedsUpdate(hook, url);
    if (!needsPatch) return this.read(repo, row, hook, url, current as string);
    // A hook found or unreadable secret gets a fresh secret; a forced re-register renews it and keeps the old one for a minute.
    const renewed = force || current === null;
    const secret = renewed ? this.newSecret() : (current as string);
    const patched = await this.call(() => patchHook(this.client(), repo, hook.id, { url, secret }));
    if (!patched.ok) return this.fail(repo, row, patched);
    if (renewed && current !== null) this.previous.set(hook.id, { secret: current, until: this.options.now() + GRACE_MS });
    this.save(repo, row, hook.id, url, secret, { proven: false });
    await this.ping(repo, hook.id);
  }

  /** A hook that needed no change: read GitHub's own record of its last delivery. */
  private async read(repo: string, row: Row, hook: GithubHook, url: string, secret: string): Promise<void> {
    const problem = deliveryProblem(hook.lastResponse);
    if (problem !== null) {
      this.fail(repo, row, { ok: false, problem, message: hook.lastResponse?.message ?? '', resetAt: null }, hook.lastResponse?.code ?? null);
      // The hooks of other repositories share this address, so they are read back now rather than at their own pace.
      if (row.state === 'verified' && this.options.store.githubWebhooks.markDueForRecheck('verified') > 0) this.reconcileSoon();
      // GitHub never redelivers by itself and `last_response` only changes with a new delivery: without a ping, a fixed route would read as broken forever.
      return this.ping(repo, hook.id);
    }
    this.save(repo, row, hook.id, url, secret, { proven: true, code: hook.lastResponse?.code ?? null });
    if (row.state !== 'verified') await this.ping(repo, hook.id);
  }

  /** Records a hook GitHub has. A new or changed one is not `proven`: it is read back 15 seconds on unless a signed delivery verifies it first. */
  private save(repo: string, row: Row, hookId: number, url: string, secret: string, how: { proven: boolean; code?: number | null }): void {
    const { githubWebhooks } = this.options.store;
    const sealed = this.options.box.seal(repo, secret);
    // The same secret must keep the same bytes, or a verified hook would look renewed and lose its standing.
    const same = row.secretBlob !== null && row.secretKeyVersion === sealed.keyVersion && this.options.box.open(repo, row.secretBlob, row.secretKeyVersion) === secret;
    const blob = same ? (row.secretBlob as Uint8Array) : sealed.blob;
    const keepsStanding = row.state === 'verified' && same && row.hookId === hookId && row.hookUrl === url;
    const wait = !how.proven ? FIRST_CHECK_MS : keepsStanding ? VERIFIED_MS : REGISTERED_MS;
    this.leave(repo, row, () => githubWebhooks.saveSynced(repo, {
      hookId, hookUrl: url, secretBlob: blob, secretKeyVersion: sealed.keyVersion, lastResponseCode: how.code ?? null, nextSyncAt: this.options.now() + wait,
    }));
    if (!how.proven) this.checkSoon(repo);
  }

  private async ping(repo: string, hookId: number): Promise<void> {
    await this.call(() => pingHook(this.client(), repo, hookId));
  }

  /** Saves why this repository's hook is not working. A rate limit is only a pause and changes nothing. */
  private fail(repo: string, row: Row, result: Extract<HookResult<unknown>, { ok: false }>, responseCode: number | null = null): void {
    if (result.problem === 'rate_limited') return;
    const blocked = DURABLE.has(result.problem);
    const delivery = result.problem.startsWith('delivery_');
    const wait = blocked ? BLOCKED_MS : delivery ? REGISTERED_PROBLEM_MS : backoffMs(row.failures);
    this.leave(repo, row, () => this.options.store.githubWebhooks.saveProblem(repo, {
      problem: result.problem, detail: result.message === '' ? null : result.message, responseCode, nextSyncAt: this.options.now() + wait, blocked,
    }));
  }

  /** Runs a change to the row; if the hook stopped being verified, its pull requests are due now so the 2-minute checks resume at once. */
  private leave(repo: string, before: Row, change: () => void): void {
    change();
    const { githubWebhooks, githubPulls } = this.options.store;
    if (before.state === 'verified' && githubWebhooks.get(repo)?.state !== 'verified') {
      githubPulls.nudge(repo, { wholeRepo: true });
    }
  }

  /** One look 15 seconds on: a hook that no signed delivery has verified by then is read back and pinged again. */
  private checkSoon(repo: string): void {
    if (this.stopped) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (this.options.store.githubWebhooks.get(repo)?.state === 'registered') void this.sync(repo);
    }, FIRST_CHECK_MS);
    timer.unref();
    this.timers.add(timer);
  }

  // ---------- one gh call at a time ----------

  private client() {
    return { run: this.options.run, now: this.options.now };
  }

  private newSecret(): string {
    return (this.options.makeSecret ?? (() => randomBytes(32).toString('base64url')))();
  }

  /** Runs one `gh` call after any in flight; while a rate limit lasts, no call is made. */
  private call<T>(work: () => Promise<HookResult<T>>): Promise<HookResult<T>> {
    const next = this.lane.then(async (): Promise<HookResult<T>> => {
      const now = this.options.now();
      if (now < this.pausedUntil) return { ok: false, problem: 'rate_limited', message: 'GitHub rate limit reached.', resetAt: this.pausedUntil };
      const result = await work();
      if (!result.ok && result.problem === 'rate_limited') this.pausedUntil = result.resetAt ?? now + RATE_LIMIT_PAUSE_MS;
      return result;
    });
    this.lane = next.catch(() => undefined);
    return next;
  }
}
