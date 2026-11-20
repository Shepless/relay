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

export class NodeGitRunner implements GitRunner {
  constructor(private readonly program = 'git') {}

  run(cwd: string, args: string[], options: { env?: Record<string, string>; timeoutMs?: number } = {}): Promise<GitResult> {
    return new Promise((resolve) => {
      execFile(
        this.program,
        // Paths come back as they are, not quoted or escaped
        ['-c', 'core.quotePath=false', ...args],
        {
          cwd,
          env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', ...(options.env ?? {}) },
          timeout: options.timeoutMs ?? 60_000,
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
export async function gitText(cwd: string, args: string[], timeoutMs = 10_000): Promise<string | undefined> {
  const result = await git.run(cwd, args, { timeoutMs });
  return result.code === 0 ? result.stdout : undefined;
}
