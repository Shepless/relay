import { execFile } from 'node:child_process';

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs git. Replaced in tests that need a git that fails. */
export interface GitRunner {
  run(cwd: string, args: string[], options?: { env?: Record<string, string>; timeoutMs?: number }): Promise<GitResult>;
}

/** Git refused because another git process holds one of its locks (its index, a ref) for a moment. */
export function lockedOut(result: GitResult): boolean {
  return result.code !== 0 && /\.lock'?: File exists|Unable to create '[^']*\.lock'|could not lock|cannot lock ref|Another git process seems to be running/i.test(result.stderr);
}

export class NodeGitRunner implements GitRunner {
  /** How long to wait before each further try when git's lock is held by another process: about six seconds in all. */
  constructor(
    private readonly program = 'git',
    private readonly waits: readonly number[] = [50, 100, 200, 400, 800, 1200, 1500, 1800],
  ) {}

  /**
   * Runs git. When git refuses only because another git process holds its lock for a moment (VS Code's
   * own git panel refreshing, a status asked by anything else), the command is tried again after a short
   * wait rather than failing: nothing was changed by the refused try.
   */
  async run(cwd: string, args: string[], options: { env?: Record<string, string>; timeoutMs?: number } = {}): Promise<GitResult> {
    let result = await this.once(cwd, args, options);
    for (const wait of this.waits) {
      if (!lockedOut(result)) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
      result = await this.once(cwd, args, options);
    }
    return result;
  }

  private once(cwd: string, args: string[], options: { env?: Record<string, string>; timeoutMs?: number }): Promise<GitResult> {
    return new Promise((resolve) => {
      execFile(
        this.program,
        // Paths come back as they are, not quoted or escaped
        ['-c', 'core.quotePath=false', ...args],
        {
          cwd,
          env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', ...(options.env ?? {}) },
          // (a command that runs the project's own hooks, a pre-commit that runs its tests, may take minutes)
          timeout: options.timeoutMs ?? (HOOKED.has(args[0] ?? '') ? 15 * 60_000 : 60_000),
          maxBuffer: 64 * 1024 * 1024,
          encoding: 'utf8',
        },
        (error, stdout, stderr) => {
          const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? ((error as { code: number }).code) : 1) : 0;
          resolve({ code, stdout, stderr });
        },
      );
    });
  }
}

/** The one git Relay runs everywhere: never blocking, with a time limit, and without taking git's optional locks. */
export const git: GitRunner = new NodeGitRunner();

/** What a git command printed, or undefined when it failed or took too long. */
/** Git commands that run the project's own hooks. */
const HOOKED = new Set(['commit', 'merge', 'rebase', 'cherry-pick', 'am', 'push', 'pull', 'revert']);

export async function gitText(cwd: string, args: string[], timeoutMs = 10_000): Promise<string | undefined> {
  const result = await git.run(cwd, args, { timeoutMs });
  return result.code === 0 ? result.stdout : undefined;
}
