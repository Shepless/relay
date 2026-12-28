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
const STEP_TIMEOUT_MS = 20_000;
const UNCHANGED = 'so nothing was changed';

/** Runs `sudo -n <args>`; resolves with its output, rejects when it fails. */
export type Sudo = (args: readonly string[]) => Promise<string>;

const sudo: Sudo = (args) => new Promise((done, fail) => {
  execFile('sudo', ['-n', ...args], { timeout: STEP_TIMEOUT_MS, killSignal: 'SIGKILL' }, (error, stdout) => (error ? fail(error) : done(stdout)));
});

/** Stages the marker under a fresh name beside the rule (sudo skips names with a dot), root-owned, 0440, checked by `visudo`. */
async function stageMarker(run: Sudo, file: string): Promise<string> {
  const folder = dirname(file);
  const staging = (await run(['mktemp', join(folder, '.relay.XXXXXX')]).catch(() => {
    throw new Error(`The replacement rule could not be created, ${UNCHANGED}`);
  })).trim();
  if (dirname(staging) !== folder || !staging.startsWith(join(folder, '.relay.'))) throw new Error(`The replacement rule was created somewhere unexpected, ${UNCHANGED}`);
  return staging;
}

/**
 * Checks the whole file is the legacy rule, stages the marker, and swaps it in as the last privileged command.
 * Rejects, leaving the file as it was, when the content is anything else or any step fails.
 */
export async function dropAdmin({ run = sudo, file = RELAY_SUDOERS.file }: { readonly run?: Sudo; readonly file?: string } = {}): Promise<void> {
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
    await run(['rm', '-f', staging]).catch(() => undefined);
    throw error;
  }
}

export interface AdminDropOptions {
  readonly capabilities: Capabilities;
  /** The install queue: the rule is never dropped while an install that already checked for `sudo` is still running. */
  readonly queue: <T>(work: () => Promise<T>) => Promise<T>;
  readonly run?: Sudo;
  /** Asked again after the attempt and recorded in the last answer, so the reply says what is true now even when the rest of the scan fails. */
  readonly probe?: () => Promise<Admin>;
  readonly log: (line: string) => void;
}

export function createAdminDrop({ capabilities, queue, run = sudo, probe = () => probeAdmin(), log }: AdminDropOptions) {
  const answer = async ({ requestId }: DropFrame, session: WorkerSession): Promise<void> => {
    const error = await queue(() => dropAdmin({ run })).then(() => null, (failed: unknown) => (failed instanceof Error ? failed.message : String(failed)).slice(0, 500));
    log(error === null ? 'Dropped Relay’s permanent admin rule' : `Could not drop Relay’s admin rule: ${error}`);
    await capabilities.idle();
    // a failed scan keeps the last answer, whatever its age, so the reply (and every later one) carries the status asked again
    const [, admin] = await Promise.all([capabilities.refresh().catch(() => undefined), probe()]);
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
