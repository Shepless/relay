import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { UsageLimit, UsageRow } from '../../shared/contracts/usage';
import type { CommandRunner } from '../commands/CommandRunner';
import type { RuntimeLog, StoreCore } from '../store/StoreCore';
import { parseAntigravityUsage } from './antigravityUsage';
import { claudeRateLimitEvent, limitLabel, parseUsageMarkdown } from './claudeUsage';
import { readCodexRateLimits } from './codexUsage';

/** An AI tool that said its own figures this recently is not asked on the timer… */
export const PUSHED_FRESH_MS = 5 * 60_000;
/** …unless its last full reading is older than this: what it says by itself is one limit at a time. */
export const FULL_READ_MS = 15 * 60_000;

export interface UsageDeps {
  core: StoreCore;
  commands: CommandRunner;
  log: RuntimeLog;
  /** The command that starts a runner kind's CLI (`agy` for Antigravity), when one is configured. */
  commandFor?(runnerKind: string): string | undefined;
  /**
   * Asks a runner a built-in command in a chat of Relay's own and returns what it answered. Used for
   * Claude Code's `/usage`, which its adapter answers by itself, with no model call.
   */
  askRunner?(runnerKind: string, command: string, cwd: string): Promise<string | undefined>;
  /** Reads Codex's own record of its limits. Replaced in tests. */
  readCodex?(): Promise<UsageLimit[] | undefined>;
  /** Told of every reading made here (not of one given from elsewhere), to share it with Relay's other projects. */
  noted?(runnerKind: string, limits: UsageLimit[]): void;
  /** The least time between two readings of the same runner. */
  minIntervalMs?: number;
}

/**
 * Usage as a service (docs/what-relay-is.md, section 12): every runner's
 * limits in one table, kept current without the user opening anything, so that routing and the
 * Usage tab never work from stale numbers. No reading costs a model call.
 *
 * - Claude Code says when a limit is near with every prompt (`_claude/sdkMessage`); its percentages
 *   come from its own `/usage` command, asked in a chat of Relay's own that is never listed.
 * - Codex records them in its own session files, which are read.
 * - Antigravity prints them for `agy -p /usage`.
 */
export class UsageService {
  private readonly lastRead = new Map<string, number>();
  /** When each runner last said its own figures (Claude Code's limit events). */
  private readonly lastPushed = new Map<string, number>();
  private readonly reading = new Map<string, Promise<void>>();

  constructor(private readonly deps: UsageDeps) {}

  /**
   * Every runner's limits, as they stand now. This is the one place that says so: a limit whose reset time has
   * passed has reset (it is not still full because it was when last read), and a Claude limit kept under an older
   * name of it is the same limit, the newest reading of it counting.
   */
  list(): UsageRow[] {
    const now = this.deps.core.clock.now();
    const rows = this.deps.core.all<UsageRow>(
      `SELECT runner_kind AS runnerKind, label, used_percent AS usedPercent, resets_at AS resetsAt, status, updated_at AS updatedAt
       FROM usage_limits ORDER BY runner_kind, label`,
    );
    const newest = new Map<string, UsageRow>();
    for (const row of rows) {
      const named = row.runnerKind === 'claude' ? { ...row, label: limitLabel(row.label) } : row;
      const current = typeof named.resetsAt === 'number' && named.resetsAt <= now ? { ...named, usedPercent: 0, status: null } : named;
      const key = `${current.runnerKind}\u0000${current.label}`;
      const kept = newest.get(key);
      if (!kept || (current.updatedAt ?? 0) > (kept.updatedAt ?? 0)) {
        newest.set(key, current);
      }
    }
    return [...newest.values()].sort((a, b) => a.runnerKind.localeCompare(b.runnerKind) || a.label.localeCompare(b.label));
  }

  /** Records limits for a runner; a newer reading of a window replaces the older one. */
  note(runnerKind: string, limits: UsageLimit[], from: { shared?: boolean } = {}): void {
    if (!limits.length) {
      return;
    }
    if (!from.shared) {
      this.deps.noted?.(runnerKind, limits);
    }
    const { core } = this.deps;
    core.transaction(() => {
      for (const limit of limits) {
        core.run(
          `INSERT INTO usage_limits (runner_kind, label, used_percent, resets_at, status, updated_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(runner_kind, label) DO UPDATE SET used_percent = excluded.used_percent, resets_at = excluded.resets_at, status = excluded.status, updated_at = excluded.updated_at`,
          runnerKind,
          limit.label,
          limit.usedPercent,
          limit.resetsAt ?? null,
          limit.status ?? null,
          core.clock.now(),
        );
      }
      core.emit({ table: 'usage_limits', op: 'update', id: runnerKind });
    });
    this.deps.log.info('usage.noted', { runner: runnerKind, limits: limits.length, highest: Math.max(...limits.map((limit) => limit.usedPercent)) });
  }

  /** A notification a runner sent outside the protocol proper. Claude's carries its limits. */
  notification(runnerKind: string, method: string, params: Record<string, unknown>): void {
    if (method === '_claude/sdkMessage') {
      const limit = claudeRateLimitEvent(params);
      if (limit) {
        this.lastPushed.set(runnerKind, this.deps.core.clock.now());
        this.note(runnerKind, [limit]);
      }
    }
  }

  /**
   * Reads a runner's limits from its own source, at most once per interval unless forced. Safe to
   * call often (after every reply, on a timer): a reading already under way is joined, not repeated.
   *
   * `background` (the timer): a runner that said its own figures in the last five minutes is not asked, unless its
   * last full reading is over fifteen minutes old. A reading can mean starting the AI tool (Claude Code's `/usage`),
   * which is not worth doing every five minutes for figures it has just given.
   */
  refresh(runnerKind: string, options: { force?: boolean; background?: boolean } = {}): Promise<void> {
    const running = this.reading.get(runnerKind);
    if (running) {
      return running;
    }
    const now = this.deps.core.clock.now();
    const last = this.lastRead.get(runnerKind) ?? -Infinity;
    if (!options.force && now - last < (this.deps.minIntervalMs ?? 60_000)) {
      return Promise.resolve();
    }
    if (!options.force && options.background && now - (this.lastPushed.get(runnerKind) ?? -Infinity) < PUSHED_FRESH_MS && now - last < FULL_READ_MS) {
      return Promise.resolve();
    }
    this.lastRead.set(runnerKind, now);
    const read = this.read(runnerKind)
      .catch(() => this.deps.log.warn('usage.read_failed', { runner: runnerKind }))
      .finally(() => this.reading.delete(runnerKind));
    this.reading.set(runnerKind, read);
    return read;
  }

  private async read(runnerKind: string): Promise<void> {
    if (runnerKind === 'codex') {
      this.note('codex', (await (this.deps.readCodex ?? readCodexRateLimits)()) ?? []);
    } else if (runnerKind === 'antigravity') {
      const command = this.deps.commandFor?.('antigravity');
      if (!command) {
        return;
      }
      // Run in a folder of its own, so the CLI never picks up a project's settings or files
      const scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'relay-usage-'));
      try {
        const result = await this.deps.commands.run({ cwd: scratch, command: `'${command.replace(/'/g, `'\\''`)}' -p /usage`, timeoutMs: 30_000, tailChars: 20_000 });
        if (result.code === 0) {
          this.note('antigravity', parseAntigravityUsage(result.tail));
        } else {
          this.deps.log.warn('usage.read_failed', { runner: runnerKind, code: result.code, timedOut: result.timedOut });
        }
      } finally {
        await fs.promises.rm(scratch, { recursive: true, force: true });
      }
    }
    else if (runnerKind === 'claude' && this.deps.askRunner) {
      // Its pushed events say when a limit is near; the percentages come from its own /usage command
      const scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'relay-usage-'));
      try {
        const answer = await this.deps.askRunner('claude', '/usage', scratch);
        this.note('claude', answer ? parseUsageMarkdown(answer) : []);
      } finally {
        await fs.promises.rm(scratch, { recursive: true, force: true });
      }
    }
  }
}
