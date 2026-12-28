// Dropping Relay's old permanent admin rule from this worker. The rule file is replaced only if it holds exactly the
// rule an older setup wrote, so anything the owner put there (or any other rule) is never touched.
import { RELAY_SUDOERS, type ServerFrame } from '@relay-v3/contract';
import { probeAdmin } from '@relay-v3/storage/machine-probe';
import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import type { WorkerSession } from './link';
import type { Capabilities } from './probe';

type DropFrame = Extract<ServerFrame, { type: 'drop_admin' }>;
type Admin = Awaited<ReturnType<typeof probeAdmin>>;
/**
 * The server waits 60 s for the answer: the privileged steps share 15 s (plus 2 s to clean up), and the scan after them
 * gets 15 s beside the admin check, whose two `sudo -n` calls end within 20 s each.
 */
const CHANGE_MS = 15_000;
const CLEANUP_MS = 2_000;
const RESCAN_MS = 15_000;
const UNCHANGED = 'so nothing was changed';

/** Runs `sudo -n <args>`, ended after `timeoutMs`; resolves with its output, rejects when it fails. */
export type Sudo = (args: readonly string[], timeoutMs: number) => Promise<string>;

const sudo: Sudo = (args, timeoutMs) => new Promise((done, fail) => {
  execFile('sudo', ['-n', ...args], { timeout: timeoutMs, killSignal: 'SIGKILL' }, (error, stdout) => (error ? fail(error) : done(stdout)));
});

/** One privileged step of a change sharing one budget. */
type Step = (args: readonly string[]) => Promise<string>;

/**
 * The same `sudo`, each step given only the whole milliseconds left of one shared budget (`execFile` refuses a fractional
 * timeout and treats 0 as none); a step asked for once under 1 ms is left is refused.
 */
function withinBudget(run: Sudo, ms: number, now: () => number): Step {
  const end = now() + ms;
  return (args) => {
    const left = Math.floor(end - now());
    return left > 0 ? run(args, left) : Promise.reject(new Error(`Removing the rule took too long, ${UNCHANGED}`));
  };
}

/** Stages the marker under a fresh name beside the rule (sudo skips names with a dot), root-owned, 0440, checked by `visudo`. */
async function stageMarker(run: Step, file: string): Promise<string> {
  const folder = dirname(file);
  const staging = (await run(['mktemp', join(folder, '.relay.XXXXXX')]).catch(() => {
    throw new Error(`The replacement rule could not be created, ${UNCHANGED}`);
  })).trim();
  if (dirname(staging) !== folder || !staging.startsWith(join(folder, '.relay.'))) throw new Error(`The replacement rule was created somewhere unexpected, ${UNCHANGED}`);
  return staging;
}

/**
 * Checks the whole file is the legacy rule, stages the marker, and swaps it in as the last privileged command.
 * Rejects, leaving the file as it was, when the content is anything else, any step fails or the steps run out of time.
 */
export async function dropAdmin({ run: sudoRun = sudo, file = RELAY_SUDOERS.file, now = () => performance.now() }: {
  readonly run?: Sudo; readonly file?: string; readonly now?: () => number;
} = {}): Promise<void> {
  const run = withinBudget(sudoRun, CHANGE_MS, now);
  const current = await run(['cat', file]).catch(() => {
    throw new Error(`Relay’s admin rule could not be read, ${UNCHANGED}`);
  });
  if (current.replace(/\n$/, '') !== RELAY_SUDOERS.policy) throw new Error(`The admin rules on this machine are not exactly Relay’s old one, ${UNCHANGED}`);
  const staging = await stageMarker(run, file);
  try {
    await run(['sh', '-c', 'printf "%s\\n" "$1" > "$2"', 'relay-drop-admin', RELAY_SUDOERS.marker, staging]);
    await run(['chown', 'root:root', staging]);
    await run(['chmod', '0440', staging]);
    if ((await run(['cat', staging])) !== `${RELAY_SUDOERS.marker}\n`) throw new Error(`The replacement rule did not hold the expected text, ${UNCHANGED}`);
    await run(['visudo', '-cqf', staging]);
    await run(['mv', '-f', staging, file]);
  } catch (error) {
    // its own short budget, so a change that ran out of time still clears what it staged (a dotted name sudo skips anyway)
    await sudoRun(['rm', '-f', staging], CLEANUP_MS).catch(() => undefined);
    throw error;
  }
}

export interface AdminDropOptions {
  readonly capabilities: Capabilities;
  /** Runs the change only while no install is queued or running (one may have already checked for `sudo`), else refuses. */
  readonly whenIdle: <T>(work: () => Promise<T>) => Promise<T>;
  readonly run?: Sudo;
  readonly now?: () => number;
  /** Calls `fire` after `ms`; returns the call that cancels it. */
  readonly schedule?: (fire: () => void, ms: number) => () => void;
  /** Asked again after the attempt and recorded in the last answer, so the reply says what is true now even when the rest of the scan fails. */
  readonly probe?: () => Promise<Admin>;
  readonly log: (line: string) => void;
}

const scheduleTimeout = (fire: () => void, ms: number): (() => void) => {
  const timer = setTimeout(fire, ms);
  return () => clearTimeout(timer);
};

export function createAdminDrop({ capabilities, whenIdle, run = sudo, now, schedule = scheduleTimeout, probe = () => probeAdmin(), log }: AdminDropOptions) {
  /** The fresh scan, or nothing once `RESCAN_MS` has passed: a slow one carries on and is kept for later answers. */
  const rescan = async (): Promise<void> => {
    await new Promise<void>((done) => {
      const cancel = schedule(done, RESCAN_MS);
      void capabilities.idle().then(() => capabilities.refresh()).catch(() => undefined).finally(() => {
        cancel();
        done();
      });
    });
  };
  const answer = async ({ requestId }: DropFrame, session: WorkerSession): Promise<void> => {
    const error = await whenIdle(() => dropAdmin({ run, ...(now && { now }) })).then(() => null, (failed: unknown) => (failed instanceof Error ? failed.message : String(failed)).slice(0, 500));
    log(error === null ? 'Dropped Relay’s permanent admin rule' : `Could not drop Relay’s admin rule: ${error}`);
    // a failed or late scan keeps the last answer, whatever its age, so the reply (and every later one) carries the status asked again
    const [, admin] = await Promise.all([rescan(), probe()]);
    session.send({ type: 'admin_dropped', requestId, ok: error === null, error, capabilities: await capabilities.setAdmin(admin) });
  };
  return {
    /** Takes a `drop_admin` frame; false for any other. */
    handle(frame: ServerFrame, session: WorkerSession): boolean {
      if (frame.type !== 'drop_admin') return false;
      answer(frame, session).catch((error: unknown) => log(`Could not report dropping the admin rule: ${error instanceof Error ? error.message : String(error)}`));
      return true;
    },
  };
}
