// The worker's half of signing an AI tool in: it runs one of a fixed set of the tool's own commands and passes its
// output back and the owner's code in. The credential the tool saves stays in this machine's own settings. A sign-in
// lasts no longer than the connection that asked for it.
import { WORKER_LIMITS, WORKER_SIGN_IN_COMMANDS, type ServerFrame } from '@relay-v3/contract';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkerSession } from './link';
import { probeSignedIn, type Capabilities } from './probe';
import type { Supervise } from './supervision';

/** Outlasts the server's longest sign-in (a 15 minute device code), in case its cancel never arrives. */
const MAX_LIFE_MS = 16 * 60_000;
const MAX_RUNNING = 4;

type SignInFrame = Extract<ServerFrame, { type: `signin.${string}` }>;
type RunFrame = Extract<SignInFrame, { type: 'signin.run' }>;

export interface SignInHostOptions {
  readonly capabilities: Pick<Capabilities, 'setSignedIn'>;
  readonly start?: (command: string, args: readonly string[], cwd: string) => ChildProcess;
  readonly signedIn?: typeof probeSignedIn;
  readonly supervise?: Supervise;
  /** Where a failure is noted. */
  readonly report?: (message: string, error: unknown) => void;
}

/** Its own process group, so ending it also ends whatever it started. No shell, and nothing of Relay's in its environment. */
const startProgram = (command: string, args: readonly string[], cwd: string): ChildProcess => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('RELAY_')));
  // the owner opens the link on their own device, so the tool must not try to open a browser here
  return spawn(command, [...args], { cwd, detached: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'], env: { ...env, BROWSER: 'true', NO_COLOR: '1' } });
};

function kill(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (child.pid === undefined) throw new Error('not started');
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

const allowed = ({ tool, args }: RunFrame): boolean =>
  WORKER_SIGN_IN_COMMANDS[tool].some((command) => command.length === args.length && command.every((part, index) => part === args[index]));

export function createSignInHost({ capabilities, start = startProgram, signedIn = probeSignedIn, supervise, report = console.error }: SignInHostOptions) {
  const running = new Map<string, ChildProcess>();

  const run = (frame: RunFrame, session: WorkerSession): void => {
    const { signInId, tool, args } = frame;
    const exit = (code: number | null): void => session.send({ type: 'signin.exit', signInId, code });
    if (session.signal.aborted) return;
    if (!allowed(frame) || running.has(signInId) || running.size >= MAX_RUNNING) return exit(null);
    const cwd = mkdtempSync(join(tmpdir(), 'relay-sign-in-'));
    const child = start(tool, args, cwd);
    running.set(signInId, child);
    const forget = supervise?.(child.pid, cwd);
    const stop = (): void => kill(child);
    session.signal.addEventListener('abort', stop, { once: true });
    const life = setTimeout(stop, MAX_LIFE_MS);
    life.unref();
    for (const stream of ['stdout', 'stderr'] as const) {
      child[stream]?.setEncoding('utf8').on('data', (text: string) => {
        for (let at = 0; at < text.length; at += WORKER_LIMITS.chunk) {
          session.send({ type: 'signin.output', signInId, stream, chunk: text.slice(at, at + WORKER_LIMITS.chunk) });
        }
      });
    }
    child.stdin?.on('error', () => undefined);
    let ended = false;
    const end = (code: number | null): void => {
      if (ended) return;
      ended = true;
      clearTimeout(life);
      session.signal.removeEventListener('abort', stop);
      running.delete(signInId);
      forget?.();
      rmSync(cwd, { recursive: true, force: true });
      exit(code);
    };
    // a program that cannot be started reports an error, and its `close` may carry no usable code
    child.once('error', () => end(null));
    child.once('close', end);
  };

  const check = async (frame: Extract<SignInFrame, { type: 'signin.check' }>, session: WorkerSession): Promise<void> => {
    const found = await capabilities.setSignedIn(frame.tool, await signedIn(frame.tool));
    session.send({ type: 'signin.checked', signInId: frame.signInId, capabilities: found });
  };

  return {
    /** Takes a sign-in frame; false for any other. */
    handle(frame: ServerFrame, session: WorkerSession): boolean {
      switch (frame.type) {
        case 'signin.run':
          run(frame, session);
          return true;
        case 'signin.input':
          running.get(frame.signInId)?.stdin?.write(frame.chunk);
          return true;
        case 'signin.cancel': {
          const child = running.get(frame.signInId);
          if (child) kill(child);
          return true;
        }
        case 'signin.check':
          // left unanswered on failure: the server gives up on its own
          check(frame, session).catch((error: unknown) => report('relay-worker: could not check a sign-in:', error));
          return true;
        default:
          return false;
      }
    },
  };
}
