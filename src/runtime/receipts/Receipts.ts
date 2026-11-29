import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FileChange } from '../../shared/contracts/changes';
import type { Check, Loop, Run } from '../../shared/contracts/orchestration';
import type { Changes } from '../changes/Changes';
import type { GitRunner } from '../git/Git';
import { loopVerdict, type LoopVerdict, type RequiredReviewer } from '../review/verdict';
import type { JournalStore } from '../store/JournalStore';
import type { OrchestrationStore } from '../store/OrchestrationStore';
import type { Clock, RuntimeLog } from '../store/StoreCore';
import type { Worktrees } from '../worktrees/Worktrees';
import { recordsRoot } from '../records';

export interface ReceiptData {
  /** The loop ended approved with nobody there to check it. */
  quick?: boolean;
  title: string;
  date: string;
  spec: string;
  runId: string;
  baseSha: string | undefined;
  headSha: string | undefined;
  /** The verdict and the reviewer rows, from one computation: the header cannot disagree with the table. */
  verdict: LoopVerdict;
  rounds: number;
  endedReason: string | null;
  checks: Check[];
  /** Files the run changed inside the lanes it was given, and outside them. Without lanes, all are inside. */
  filesInside: string[];
  filesOutside: string[];
  lanes: string[];
  stalePacks: string[];
  /** How each of the spec's acceptance items was ruled, when they were checked. */
  acceptance?: AcceptanceRuling;
}

/** One acceptance item's ruling: met only with evidence that exists and a passing check. */
export interface AcceptanceRow {
  n: number;
  hash: string;
  status: 'met' | 'not-met' | 'unknown';
  reason?: string;
  evidence: string[];
  /** The reviewer whose answer this ruling is from, when several answered. */
  by?: string;
}

/** The acceptance items of a spec as they were ruled, against the spec's text at the time. */
export interface AcceptanceRuling {
  /** The fingerprint of the spec's body the items were judged against. */
  spec: string;
  results: AcceptanceRow[];
  /** The agent that claimed each item. */
  verifier: string;
}

/** One front matter value on one line; quoted when plain text would be misread (the format the roadmap code reads). */
const yamlValue = (value: string) => {
  const one = value.replace(/\s*\r?\n\s*/g, ' ').trim();
  return /^[#"'\s]|:\s|:$|\s#|^---/.test(one) ? JSON.stringify(one) : one;
};
const listItem = (value: string) => value.replace(/[\r\n,[\]]+/g, ' ').trim();
const list = (values: string[]) => `[${values.map(listItem).filter(Boolean).join(', ')}]`;
const cell = (value: string) => value.replace(/[|\r\n]+/g, ' ').trim();
const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'run';

/** Whether a path lies in a lane: `**` crosses folders, `*` stays in one, a plain folder name covers what is under it. */
export function inLane(file: string, lane: string): boolean {
  const pattern = lane.replace(/\/+$/, '');
  const source = pattern
    .split(/(\*\*\/?|\*|\?)/)
    .map((part) => (part === '**/' ? '(?:.*/)?' : part === '**' ? '.*' : part === '*' ? '[^/]*' : part === '?' ? '[^/]' : part.replace(/[.+^${}()|[\]\\]/g, '\\$&')))
    .join('');
  return new RegExp(`^${source}(?:/.*)?$`).test(file);
}

/**
 * Run receipts (brief, section 10.4): what a run did, written from the store when it ends. A
 * receipt holds structure only: paths, ids, commits, counts, verdicts. Its file list is the run's
 * own worktree diff, so it can never list another run's files; its own report folder is left out.
 */
export class Receipts {
  constructor(
    private readonly deps: {
      store: OrchestrationStore;
      journal: JournalStore;
      worktrees: Worktrees | undefined;
      changes: Changes;
      git: GitRunner;
      clock: Clock;
      log: RuntimeLog;
      /** Knowledge packs whose review is overdue, by name. */
      stalePacks?(folder: string): string[];
    },
  ) {}

  /** Everything a receipt says, read from the store and the run's folder in one go. */
  async build(run: Run, loop: Loop | undefined, acceptance?: AcceptanceRuling): Promise<{ data: ReceiptData; root: string }> {
    const { store, journal, worktrees, changes, git } = this.deps;
    const coordinator = journal.getSession(run.coordinatorSessionId);
    const worktree = run.worktreeId ? worktrees?.get(run.worktreeId) : undefined;
    const folder = worktree?.state === 'ready' ? worktree.path : (coordinator?.cwd ?? process.cwd());
    const root = worktree?.repoRoot ?? coordinator?.cwd ?? process.cwd();
    // (its own copy's start; else where the folder stood when this build began; never the chat's own pending changes)
    const loopBase = typeof loop?.config.base === 'string' ? loop.config.base : undefined;
    const base = worktree?.state === 'ready' ? (worktree.baseTree ?? loopBase) : (loopBase ?? coordinator?.baseTree ?? undefined);
    const now = await changes.snapshot(folder, { runId: run.id });
    const changed: FileChange[] = base && now ? await changes.diff(folder, base, now) : [];
    // Relay's own reports are never "what the run changed"
    const files = changed.map((file) => file.path).filter((file) => !file.startsWith('.relay/reports/'));

    const config = (loop?.config ?? {}) as { reviewers?: RequiredReviewer[]; lanes?: string[]; specPath?: string; checkRequired?: boolean };
    const lanes = config.lanes ?? [];
    const inside = lanes.length ? files.filter((file) => lanes.some((lane) => inLane(file, lane))) : files;
    const checks = store.listChecks(run.id);
    // (with what its check found, as the loop judged it: a header never disagrees with how the build ended)
    const verdict = loopVerdict({ reviews: store.listReviews(run.id), checks, required: config.reviewers ?? [], stamp: now ?? '', checkRequired: config.checkRequired ?? checks.length > 0, findings: loop && loop.kind === 'review_loop' ? store.listFindings({ loopId: loop.id }) : undefined });
    const head = await git.run(folder, ['rev-parse', 'HEAD']);
    const spec = (run.specPath ?? config.specPath ?? '').replace(/\\/g, '/');
    return {
      root,
      data: {
        quick: loop?.endedReason === 'not_reviewed',
        title: `Run receipt: ${spec ? path.posix.basename(spec, '.md') : (loop?.title ?? run.objective)}`,
        date: new Date(this.deps.clock.now()).toISOString().slice(0, 10),
        spec,
        runId: run.id,
        baseSha: worktree?.baseCommit,
        headSha: head.code === 0 ? head.stdout.trim() : undefined,
        verdict,
        rounds: loop?.round ?? 0,
        endedReason: loop?.endedReason ?? null,
        checks,
        filesInside: inside,
        filesOutside: files.filter((file) => !inside.includes(file)),
        lanes,
        stalePacks: this.deps.stalePacks?.(root) ?? [],
        ...(acceptance ? { acceptance } : {}),
      },
    };
  }

  render(data: ReceiptData): string {
    const sha = (value: string | undefined) => (value && /^[0-9a-f]{7,40}$/i.test(value) ? value : 'none');
    const files = [...data.filesInside, ...data.filesOutside].sort();
    // (nobody there to check it: built and tested only. With passing tests that is "clean"; without, it stays unreviewed.)
    const verdict = data.verdict.verdict === 'changes_needed' ? 'changes-needed' : data.verdict.verdict === 'unreviewed' && data.quick && data.verdict.checkPassed === true ? 'clean' : data.verdict.verdict;
    const check = data.verdict.checkPassed;
    const head = [
      '---',
      `title: ${yamlValue(data.title)}`,
      `date: ${data.date}`,
      'kind: receipt',
      `spec: ${yamlValue(data.spec)}`,
      `run: ${yamlValue(data.runId)}`,
      `base-sha: ${sha(data.baseSha)}`,
      `head-sha: ${sha(data.headSha)}`,
      `check-passed: ${check === undefined ? 'none' : String(check)}`,
      `verdict: ${verdict}`,
      `rounds: ${Math.max(0, Math.floor(data.rounds))}`,
      `files: ${list(files)}`,
      `stale-packs: ${list(data.stalePacks)}`,
      // (the three lines the roadmap reads to call a slice "built and checked")
      ...(data.acceptance ? [`acceptance-met: ${data.acceptance.results.filter((row) => row.status === 'met').length}`, `acceptance-total: ${data.acceptance.results.length}`, `acceptance-spec: ${data.acceptance.spec}`] : []),
      '---',
    ];
    const body = [
      '',
      `# ${data.title}`,
      '',
      '| | |',
      '| --- | --- |',
      `| Spec | \`${cell(data.spec) || 'none'}\` |`,
      `| Run | \`${cell(data.runId)}\` |`,
      `| Commits | ${sha(data.baseSha)} → ${sha(data.headSha)} |`,
      `| Project check | ${check === undefined ? 'none ran on the final tree' : check ? 'passed' : 'failed'} |`,
      `| Verdict | ${verdict} |`,
      `| Rounds | ${data.rounds} |`,
      ...(data.endedReason ? [`| Ended because | ${cell(data.endedReason)} |`] : []),
      `| Stale packs | ${data.stalePacks.map(cell).join(', ') || 'none'} |`,
    ];
    const table = (heading: string, columns: string[], rows: string[][]) => {
      if (rows.length) {
        body.push('', `## ${heading}`, '', `| ${columns.join(' | ')} |`, `| ${columns.map(() => '---').join(' | ')} |`, ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`));
      }
    };
    table(
      'Reviewers',
      ['Reviewer', 'Part', 'Verdict', 'Round', 'On the final tree', 'Asked because'],
      data.verdict.rows.map((row) => [row.reviewer, row.shard || 'all', row.verdict === 'changes_needed' ? 'changes-needed' : row.verdict, String(row.round), row.verdict === 'none' ? '—' : row.current ? 'yes' : 'no', row.reason]),
    );
    table(
      'Checks',
      ['Command', 'Result', 'Exit code', 'Passed', 'Failed', 'Tree'],
      data.checks.map((entry) => [`\`${entry.command}\``, entry.state, entry.exitCode === null ? '—' : String(entry.exitCode), entry.passCount === null ? '—' : String(entry.passCount), entry.failCount === null ? '—' : String(entry.failCount), `\`${entry.treeStamp.slice(0, 12)}\``]),
    );
    table('Changed files', ['File'], data.filesInside.map((file) => [`\`${file}\``]));
    table(`Changed outside the task's lanes (${data.lanes.join(', ')})`, ['File'], data.filesOutside.map((file) => [`\`${file}\``]));
    if (data.acceptance) {
      body.push('', '## Acceptance', '', `Judged against spec body \`${data.acceptance.spec}\`.`);
      table(
        'Acceptance items',
        ['Item', 'Hash', 'Status', 'Reason', 'Evidence', 'Verifier'],
        data.acceptance.results.map((row) => [String(row.n), `\`${row.hash}\``, row.status, row.reason ?? '—', row.evidence.slice(0, 5).map((file) => `\`${file}\``).join(', ') || '—', row.by ?? data.acceptance?.verifier ?? 'none']),
      );
    }
    return `${head.join('\n')}\n${body.join('\n')}\n`;
  }

  /**
   * Writes a run's receipt into the project's `.relay/reports/` (the checkout the run came from, not
   * its worktree). The file is created, never replaced: a finished run's receipt is not rewritten.
   */
  async write(run: Run, loop: Loop | undefined, acceptance?: AcceptanceRuling): Promise<string | undefined> {
    const { data, root } = await this.build(run, loop, acceptance);
    const dir = path.join(recordsRoot(root), 'reports');
    const name = `${data.date}-receipt-${slug(`${data.spec ? path.posix.basename(data.spec, '.md') : (loop?.title ?? 'run')}-${run.id.slice(0, 8)}`)}`;
    try {
      await fs.promises.mkdir(dir, { recursive: true });
      for (let n = 1; n < 100; n++) {
        const file = path.join(dir, `${name}${n === 1 ? '' : `-${n}`}.md`);
        try {
          await fs.promises.writeFile(file, this.render(data), { flag: 'wx' });
          this.deps.log.info('receipt.written', { runId: run.id, verdict: data.verdict.verdict, files: data.filesInside.length + data.filesOutside.length });
          return file;
        } catch (error) {
          if ((error as { code?: string }).code !== 'EEXIST') {
            throw error;
          }
        }
      }
    } catch {
      this.deps.log.warn('receipt.write_failed', { runId: run.id });
    }
    return undefined;
  }
}
