import * as fs from 'node:fs';
import * as path from 'node:path';
import { composeDown } from '../core/compose';
import type { ProcessRegistry } from '../processes/ProcessRegistry';
import type { ProcessSpawner } from '../processes/ProcessSpawner';

export interface CommandResult {
  /** The exit code; null when the command was killed or never started. */
  code: number | null;
  timedOut: boolean;
  /** The end of what it printed (both streams), for a person to read. Never logged. */
  tail: string;
}

/** Runs a project's own command (a setup step, the project check). Replaced in tests that script the result. */
export interface CommandRunner {
  run(input: { cwd: string; command: string; sessionId?: string | null; timeoutMs?: number; tailChars?: number; /** Added to the environment it runs in. */ env?: Record<string, string>; /** Told what it prints, as it prints it (both streams): a step that says its latest line. */ onOutput?(chunk: string): void; /** A file the whole output is written to as it comes (both streams), for whoever must find what failed. */ saveTo?: string }): Promise<CommandResult>;
}

/**
 * Runs the command through the user's login shell, as they would in a terminal. Its process is
 * recorded like every other child the runtime starts, and killed with its whole group on timeout.
 */
export class ShellCommandRunner implements CommandRunner {
  constructor(
    private readonly spawner: ProcessSpawner,
    private readonly registry: ProcessRegistry,
    private readonly shell: 'login' | 'none' = 'login',
  ) {}

  async run(input: { cwd: string; command: string; sessionId?: string | null; timeoutMs?: number; tailChars?: number; env?: Record<string, string>; onOutput?(chunk: string): void; saveTo?: string }): Promise<CommandResult> {
    const keep = input.tailChars ?? 8000;
    let child;
    try {
      child = this.shell === 'login' ? this.spawner.spawn({ command: 'sh', args: ['-c', input.command], cwd: input.cwd, shell: 'login', env: input.env }) : this.spawner.spawn({ command: '/bin/sh', args: ['-c', input.command], cwd: input.cwd, shell: 'none', env: input.env });
    } catch {
      return { code: null, timedOut: false, tail: 'The command could not be started.' };
    }
    this.registry.track(child, input.sessionId ?? null);
    child.stdin.end();
    let tail = '';
    // (the whole of it, to a file, when asked: the end alone may not hold what failed)
    let whole: number | undefined;
    if (input.saveTo) {
      try {
        fs.mkdirSync(path.dirname(input.saveTo), { recursive: true });
        whole = fs.openSync(input.saveTo, 'w');
      } catch {
        whole = undefined;
      }
    }
    const gather = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      tail = (tail + text).slice(-keep);
      if (whole !== undefined) {
        try {
          fs.writeSync(whole, chunk);
        } catch {
          // (a full disk: the end is still kept)
        }
      }
      try {
        input.onOutput?.(text);
      } catch {
        // (what it prints is told as it comes; a listener that fails never stops the command)
      }
    };
    child.stdout.on('data', gather);
    child.stderr.on('data', gather);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }, input.timeoutMs ?? 30 * 60_000);
    const { code } = await child.exited;
    clearTimeout(timer);
    if (whole !== undefined) {
      fs.closeSync(whole);
    }
    // (ended by Relay in a copy of a project: the containers it started under the copy's own Compose name go with it,
    // or the next run in that copy waits on what this one left running)
    if (timedOut && input.env?.COMPOSE_PROJECT_NAME) {
      await composeDown(this, input.env.COMPOSE_PROJECT_NAME, input.cwd);
    }
    return { code: timedOut ? null : code, timedOut, tail };
  }
}
