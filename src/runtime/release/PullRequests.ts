import { execFile } from 'node:child_process';
import type { GitRunner } from '../git/Git';
import type { RuntimeLog, StoreCore } from '../store/StoreCore';
import { remoteOf } from './recipe';

/** A slice's pull request, as the store keeps it: one for each job whose work was put up in place of being merged. */
export interface PullRequest {
  runId: string;
  project: string;
  specPath: string;
  branch: string;
  number: number | null;
  url: string | null;
  state: 'open' | 'merged' | 'closed';
  mergeCommit: string | null;
  openedAt: number;
  checkedAt: number | null;
}

/** Runs a program with its arguments, never through a shell: what it printed, and how it ended. */
export type Exec = (cwd: string, file: string, args: string[], timeoutMs?: number) => Promise<{ code: number | null; stdout: string; stderr: string }>;

export const nodeExec: Exec = (cwd, file, args, timeoutMs = 60_000) =>
  new Promise((resolve) => {
    execFile(file, args, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? ((error as { code: number }).code) : null) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) || (error && code === null ? error.message : '') });
    });
  });

const COLUMNS = 'run_id AS runId, project, spec_path AS specPath, branch, number, url, state, merge_commit AS mergeCommit, opened_at AS openedAt, checked_at AS checkedAt';
/** The line a pull request ends with where the project's own history asks for it, and only there. */
const GENERATED = '🤖 Generated with [Claude Code](https://claude.com/claude-code)';
const firstLine = (text: string) => text.trim().split('\n')[0] ?? '';

export interface PullRequestsDeps {
  core: StoreCore;
  git: GitRunner;
  log: RuntimeLog;
  exec?: Exec;
  /** The job's own copy of the project, with its work committed on its branch. */
  copyOf(runId: string): { path: string; branch: string; project: string; specPath: string } | undefined;
  /** What the pull request says: the slice's title; what was asked, what it does now, its proof, and its files with their reasons. */
  describe(runId: string): { title: string; asked: string | null; doesNow: string | null; proof: string | null; files: { path: string; why: string | null }[] };
  /** A pull request was closed without being merged: the slice says so now. */
  closed?(runId: string): void;
  /** Why it could not be put up, said on the slice (it is then "not merged", with that line). */
  failed(runId: string, text: string): void;
  /**
   * A pull request was merged on the remote: the project's folder is brought up to date, and the slice becomes
   * merged, by the engine's own merge.
   */
  bringIn(runId: string, mergeCommit: string | null): Promise<unknown>;
}

/**
 * Pull-request mode (docs/plans/relay-core.md, decision 6): for a project that asks for it, a slice that passed its
 * tests and its check is not merged by Relay. Its branch is pushed and a pull request is opened with `gh`, so the
 * project's own checks gate the merge. The slice then says "Pull request open" (nothing is asked of the owner) and
 * Relay watches it: merged, the slice is merged; closed without being merged, the slice says so.
 */
export class PullRequests {
  private readonly exec: Exec;
  private timer: NodeJS.Timeout | undefined;
  private checking: Promise<void> | undefined;

  constructor(private readonly deps: PullRequestsDeps) {
    this.exec = deps.exec ?? nodeExec;
  }

  /** Looks at every open pull request every few minutes, while Relay runs. */
  start(everyMs = 3 * 60_000): void {
    this.timer = setInterval(() => void this.check().catch(() => undefined), everyMs);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  of(runId: string): PullRequest | undefined {
    return this.deps.core.get<PullRequest>(`SELECT ${COLUMNS} FROM slice_prs WHERE run_id = ?`, runId);
  }

  /**
   * Whether pull requests can be opened for a project, or why not, in a line: `gh` is installed and signed in, and
   * the project has a remote. The setting cannot be turned on until this says nothing.
   */
  async cannot(project: string): Promise<string | null> {
    if (!(await remoteOf(this.deps.git, project))) {
      return 'This project has no remote to open pull requests on.';
    }
    const installed = await this.exec(project, 'gh', ['--version'], 15_000).catch(() => ({ code: null }));
    if (installed.code !== 0) {
      return "GitHub's own tool, gh, is not installed on this computer. Relay opens pull requests with it.";
    }
    const signedIn = await this.exec(project, 'gh', ['auth', 'status'], 20_000);
    return signedIn.code === 0 ? null : 'gh is not signed in to GitHub on this computer, so Relay cannot open pull requests yet.';
  }

  /** Whether the project's own history ends its pull requests and commits with the "Generated with Claude Code" line. */
  private async asksForLine(project: string): Promise<boolean> {
    const log = await this.deps.git.run(project, ['log', '-40', '--format=%B']);
    return log.code === 0 && log.stdout.includes('Generated with [Claude Code]');
  }

  /** The pull request's words, from the slice's own record. */
  async body(runId: string, project: string): Promise<{ title: string; body: string }> {
    const said = this.deps.describe(runId);
    const parts = [
      said.asked ? `## What was asked\n\n${said.asked}` : '',
      said.doesNow ? `## What it does now\n\n${said.doesNow}` : '',
      said.proof ? `## Proof\n\n${said.proof}` : '',
      said.files.length ? `## Files\n\n${said.files.map((file) => `- \`${file.path}\`${file.why ? `: ${file.why}` : ''}`).join('\n')}` : '',
      (await this.asksForLine(project)) ? GENERATED : '',
    ];
    return { title: said.title, body: parts.filter(Boolean).join('\n\n') };
  }

  /**
   * Puts a job's approved work up as a pull request: its branch is pushed, and the request opened. Once for each
   * job: asked again (a restart), nothing more is done.
   */
  async open(runId: string): Promise<PullRequest | undefined> {
    const known = this.of(runId);
    if (known) {
      return known;
    }
    const copy = this.deps.copyOf(runId);
    if (!copy) {
      return undefined;
    }
    const { core, git, log } = this.deps;
    const remote = await remoteOf(git, copy.project);
    if (!remote) {
      this.deps.failed(runId, 'this project has no remote to open a pull request on');
      return undefined;
    }
    const pushed = await git.run(copy.path, ['push', '--force-with-lease', '-u', remote, `${copy.branch}:${copy.branch}`], { timeoutMs: 120_000 });
    if (pushed.code !== 0) {
      this.deps.failed(runId, `its branch could not be pushed for a pull request: ${firstLine(pushed.stderr).slice(0, 200)}`);
      return undefined;
    }
    const { title, body } = await this.body(runId, copy.project);
    const made = await this.exec(copy.path, 'gh', ['pr', 'create', '--head', copy.branch, '--title', title, '--body', body], 120_000);
    const url = /https?:\/\/\S+/.exec(made.stdout)?.[0] ?? null;
    if (made.code !== 0) {
      this.deps.failed(runId, `its pull request could not be opened: ${firstLine(made.stderr).slice(0, 200) || 'gh said nothing'}`);
      return undefined;
    }
    const number = Number(/\/pull\/(\d+)/.exec(url ?? '')?.[1]) || null;
    core.run('INSERT INTO slice_prs (run_id, project, spec_path, branch, number, url, state, opened_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', runId, copy.project, copy.specPath, copy.branch, number, url, 'open', core.clock.now());
    core.emit({ table: 'slices', op: 'update', id: runId, runId });
    log.info('pr.opened', { runId, number });
    return this.of(runId);
  }

  /**
   * Looks at every pull request that is open: merged, the project is brought up to date and the slice is merged;
   * closed without being merged, the slice says so. One look at a time.
   */
  check(): Promise<void> {
    this.checking ??= (async () => {
      const { core, log } = this.deps;
      for (const pr of core.all<PullRequest>(`SELECT ${COLUMNS} FROM slice_prs WHERE state = 'open'`)) {
        const seen = await this.exec(pr.project, 'gh', ['pr', 'view', pr.number ? String(pr.number) : pr.branch, '--json', 'state,mergedAt,mergeCommit'], 60_000);
        let read: { state?: string; mergedAt?: string | null; mergeCommit?: { oid?: string } | null } = {};
        try {
          read = seen.code === 0 ? (JSON.parse(seen.stdout) as typeof read) : {};
        } catch {
          read = {};
        }
        const state = read.state === 'MERGED' || read.mergedAt ? 'merged' : read.state === 'CLOSED' ? 'closed' : 'open';
        const mergeCommit = read.mergeCommit?.oid ?? null;
        core.run('UPDATE slice_prs SET state = ?, merge_commit = ?, checked_at = ? WHERE run_id = ?', state, mergeCommit, core.clock.now(), pr.runId);
        if (state === 'open') {
          continue;
        }
        log.info('pr.settled', { runId: pr.runId, state });
        core.emit({ table: 'slices', op: 'update', id: pr.runId, runId: pr.runId });
        if (state === 'merged') {
          await this.deps.bringIn(pr.runId, mergeCommit).catch(() => log.warn('pr.bring_in_failed', { runId: pr.runId }));
        } else {
          this.deps.closed?.(pr.runId);
        }
      }
    })().finally(() => {
      this.checking = undefined;
    });
    return this.checking;
  }
}
