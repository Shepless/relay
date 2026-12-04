import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { UsageLimit, UsageRow } from '../../shared/contracts/usage';
import { limitStanding } from '../../shared/limits';
import type { CommandRunner } from '../commands/CommandRunner';
import type { RuntimeLog, StoreCore } from '../store/StoreCore';
import { parseAntigravityUsage } from './antigravityUsage';
import { claudeRateLimitEvent, limitLabel, parseUsageMarkdown } from './claudeUsage';
import { readCodexRateLimits } from './codexUsage';

/** An AI tool that said its own figures this recently is not asked on the timer… */
export const PUSHED_FRESH_MS = 5 * 60_000;
/** …unless its last full reading is older than this: what it says by itself is one limit at a time. */
export const FULL_READ_MS = 15 * 60_000;
/** Automatic probes back off on an exhausted tool until its reset is this close. */
export const RESET_APPROACH_MS = 2 * 60_000;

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
  noted?(runnerKind: string, limits: UsageLimit[], full: boolean): void;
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
/** A limit as the store keeps it, with when a full reading last reported it (null: only ever said by itself). */
type KeptLimit = UsageRow & { readAt: number | null };

/**
 * Whether a kept limit is current: THE rule for it. Not when the newest full reading of its AI tool (`newestRead`)
 * did not report it and nothing has said it since (a full reading replaces the tool's limits), nor when it was only
 * ever said by itself (a refusal as a reply was cut off, not a reading) and its reset has passed. A limit read in
 * full whose reset has passed stays: it shows as reset until the next reading (`UsageService.list`).
 */
export function limitIsCurrent(row: Pick<KeptLimit, 'updatedAt' | 'readAt' | 'resetsAt'>, newestRead: number | undefined, now: number): boolean {
  if (row.readAt === null && typeof row.resetsAt === 'number' && row.resetsAt <= now) {
    return false;
  }
  // (a second's grace: before each reading was noted at one time, its rows' times could differ by a millisecond)
  return newestRead === undefined || row.updatedAt >= newestRead - READ_GRACE_MS;
}

const READ_GRACE_MS = 1000;

/** Group name for provider-grouped limits (e.g. `Gemini · Weekly limit`), else empty for tool-wide or model-only limits. */
function groupScope(label: string): string {
  const sep = label.indexOf(' · ');
  return sep >= 0 ? label.slice(0, sep) : '';
}

function isModelScopedLimit(label: string): boolean {
  return /^Weekly (?!limit\b)/i.test(label);
}

/** The kept limits that are current (`limitIsCurrent`), each tool's newest full reading worked out from them. */
function currentRows(rows: KeptLimit[], now: number): KeptLimit[] {
  const newestRead = new Map<string, number>();
  for (const row of rows) {
    if (row.readAt !== null && row.readAt > (newestRead.get(row.runnerKind) ?? -Infinity)) {
      newestRead.set(row.runnerKind, row.readAt);
    }
  }
  return rows.filter((row) => limitIsCurrent(row, newestRead.get(row.runnerKind), now));
}

export class UsageService {
  private readonly lastRead = new Map<string, number>();
  /** When each runner last said its own figures (Claude Code's limit events). */
  private readonly lastPushed = new Map<string, number>();
  private readonly reading = new Map<string, Promise<void>>();

  constructor(private readonly deps: UsageDeps) {}

  /**
   * Every runner's limits, as they stand now. This is the one place that says so: only a limit that is current
   * (`limitIsCurrent`); a limit whose reset time has passed has reset (it is not still full because it was when last
   * read); and a Claude limit kept under an older name of it is the same limit, the newest reading of it counting.
   */
  list(): UsageRow[] {
    const now = this.deps.core.clock.now();
    const newest = new Map<string, UsageRow>();
    for (const kept of currentRows(this.rows(), now)) {
      const row: UsageRow = { runnerKind: kept.runnerKind, label: kept.label, usedPercent: kept.usedPercent, resetsAt: kept.resetsAt, status: kept.status, updatedAt: kept.updatedAt };
      const named = row.runnerKind === 'claude' ? { ...row, label: limitLabel(row.label) } : row;
      const current = typeof named.resetsAt === 'number' && named.resetsAt <= now ? { ...named, usedPercent: 0, status: null } : named;
      const key = `${current.runnerKind}\u0000${current.label}`;
      const before = newest.get(key);
      if (!before || (current.updatedAt ?? 0) > (before.updatedAt ?? 0)) {
        newest.set(key, current);
      }
    }
    return [...newest.values()].sort((a, b) => a.runnerKind.localeCompare(b.runnerKind) || a.label.localeCompare(b.label));
  }

  /**
   * Removes every limit that is no longer current (`limitIsCurrent`): one the newest full reading of its AI tool no
   * longer reports, or one only said by itself whose reset has passed. Run after each note and when the engine
   * starts, so a store kept from before this rule stops showing a tool as out on a stale refusal.
   */
  prune(): void {
    const { core } = this.deps;
    const rows = this.rows();
    const kept = new Set(currentRows(rows, core.clock.now()));
    const gone = rows.filter((row) => !kept.has(row));
    if (!gone.length) {
      return;
    }
    core.transaction(() => {
      for (const row of gone) {
        core.run('DELETE FROM usage_limits WHERE runner_kind = ? AND label = ?', row.runnerKind, row.label);
      }
      for (const runnerKind of new Set(gone.map((row) => row.runnerKind))) {
        core.emit({ table: 'usage_limits', op: 'update', id: runnerKind });
      }
    });
    this.deps.log.info('usage.pruned', { limits: gone.map((row) => `${row.runnerKind}: ${row.label}`).join('; ') });
  }

  private rows(): KeptLimit[] {
    return this.deps.core.all<KeptLimit>(
      `SELECT runner_kind AS runnerKind, label, used_percent AS usedPercent, resets_at AS resetsAt, status, updated_at AS updatedAt, read_at AS readAt
       FROM usage_limits ORDER BY runner_kind, label`,
    );
  }

  /**
   * Records limits for a runner. `full`: a full reading of the tool's usage (Claude Code's `/usage`, Codex's own
   * record, Antigravity's `/usage`), which replaces that tool's limits: one it no longer reports is removed. Otherwise
   * a limit said by itself (Claude Code's limit event, as when a reply is cut off), which replaces only its own row
   * and ends at its reset or at the next full reading that does not report it.
   */
  note(runnerKind: string, limits: UsageLimit[], from: { full: boolean; shared?: boolean }): void {
    if (!limits.length) {
      if (!from.full) {
        return;
      }
      if (!from.shared) {
        this.deps.noted?.(runnerKind, limits, true);
      }
      const { core } = this.deps;
      const changed = core.run('DELETE FROM usage_limits WHERE runner_kind = ?', runnerKind);
      if (changed.changes > 0) {
        core.emit({ table: 'usage_limits', op: 'update', id: runnerKind });
        this.deps.log.info('usage.pruned', { limits: `${runnerKind}: all cleared` });
      }
      return;
    }
    if (!from.shared) {
      this.deps.noted?.(runnerKind, limits, from.full);
    }
    const { core } = this.deps;
    // (one time for the whole reading: a row it did not touch is older than it)
    const at = core.clock.now();
    core.transaction(() => {
      for (const limit of limits) {
        core.run(
          `INSERT INTO usage_limits (runner_kind, label, used_percent, resets_at, status, updated_at, read_at) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(runner_kind, label) DO UPDATE SET used_percent = excluded.used_percent, resets_at = excluded.resets_at, status = excluded.status, updated_at = excluded.updated_at, read_at = coalesce(excluded.read_at, usage_limits.read_at)`,
          runnerKind,
          limit.label,
          limit.usedPercent,
          limit.resetsAt ?? null,
          limit.status ?? null,
          at,
          from.full ? at : null,
        );
      }
      core.emit({ table: 'usage_limits', op: 'update', id: runnerKind });
    });
    this.deps.log.info('usage.noted', { runner: runnerKind, full: from.full, limits: limits.length, highest: Math.max(...limits.map((limit) => limit.usedPercent)) });
    this.prune();
  }

  /** A notification a runner sent outside the protocol proper. Claude's carries its limits. */
  notification(runnerKind: string, method: string, params: Record<string, unknown>): void {
    if (method === '_claude/sdkMessage') {
      const limit = claudeRateLimitEvent(params);
      if (limit) {
        this.lastPushed.set(runnerKind, this.deps.core.clock.now());
        this.note(runnerKind, [limit], { full: false });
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
    if (!options.force) {
      const until = this.backoffUntil(runnerKind, now);
      if (until !== undefined && now < until) {
        return Promise.resolve();
      }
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

  /**
   * Earliest time automatic probes for `runnerKind` should resume when the tool is already
   * exhausted with known future `resetsAt` timestamps; undefined when probing should run normally.
   */
  private backoffUntil(runnerKind: string, now: number): number | undefined {
    const rows = this.list().filter((row) => row.runnerKind === runnerKind);
    if (!rows.length) {
      return undefined;
    }
    const reachedReset = (group: UsageRow[]): number | undefined => {
      const reached = group.filter((row) => limitStanding(row, now) === 'reached');
      if (!reached.length || reached.some((row) => typeof row.resetsAt !== 'number' || row.resetsAt <= now)) {
        return undefined;
      }
      return Math.max(...reached.map((row) => row.resetsAt as number));
    };
    const toolWide = rows.filter((row) => !groupScope(row.label) && !isModelScopedLimit(row.label));
    if (toolWide.length) {
      const reset = reachedReset(toolWide);
      return reset === undefined ? undefined : reset - RESET_APPROACH_MS;
    }
    // Provider-grouped tools (e.g. Antigravity) have no tool-wide row: back off only when every group is exhausted, until the first resets.
    const groups = new Map<string, UsageRow[]>();
    for (const row of rows) {
      const scope = groupScope(row.label);
      if (!scope) {
        continue;
      }
      const list = groups.get(scope) ?? [];
      list.push(row);
      groups.set(scope, list);
    }
    if (!groups.size) {
      return undefined;
    }
    const resets = [...groups.values()].map(reachedReset);
    return resets.every((reset): reset is number => reset !== undefined) ? Math.min(...resets) - RESET_APPROACH_MS : undefined;
  }

  private async read(runnerKind: string): Promise<void> {
    if (runnerKind === 'codex') {
      const limits = await (this.deps.readCodex ?? readCodexRateLimits)();
      if (limits) {
        this.note('codex', limits, { full: true });
      }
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
          this.note('antigravity', parseAntigravityUsage(result.tail), { full: true });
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
        if (answer !== undefined) {
          this.note('claude', parseUsageMarkdown(answer), { full: true });
        }
      } finally {
        await fs.promises.rm(scratch, { recursive: true, force: true });
      }
    }
  }
}
