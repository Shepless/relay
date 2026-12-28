// Dropping Relay's old permanent admin rule from this worker. The rule file is replaced only if it holds exactly the
// rule an older setup wrote, so anything the owner put there (or any other rule) is never touched.
import { RELAY_SUDOERS, type ServerFrame } from '@relay-v3/contract';
import { execFile } from 'node:child_process';
import type { WorkerSession } from './link';
import type { Capabilities } from './probe';

type DropFrame = Extract<ServerFrame, { type: 'drop_admin' }>;
const STEP_TIMEOUT_MS = 20_000;
/** Same path as the rule, so the final `mv` is an atomic replace on one filesystem. */
const STAGING = `${RELAY_SUDOERS.file}.dropping`;

/** Runs `sudo -n <args>`; resolves with its output, rejects when it fails. */
export type Sudo = (args: readonly string[]) => Promise<string>;

const sudo: Sudo = (args) => new Promise((done, fail) => {
  execFile('sudo', ['-n', ...args], { timeout: STEP_TIMEOUT_MS, killSignal: 'SIGKILL' }, (error, stdout) => (error ? fail(error) : done(stdout)));
});

/**
 * Checks the whole file is the legacy rule, stages the marker, and swaps it in as the last privileged command.
 * Rejects, leaving the file as it was, when the content is anything else.
 */
export async function dropAdmin(run: Sudo = sudo): Promise<void> {
  const current = await run(['cat', RELAY_SUDOERS.file]).catch(() => {
    throw new Error('Relay’s admin rule could not be read, so nothing was changed');
  });
  if (current.replace(/\n$/, '') !== RELAY_SUDOERS.policy) throw new Error('The admin rules on this machine are not exactly Relay’s old one, so nothing was changed');
  try {
    await run(['sh', '-c', 'umask 0227 && printf "%s\\n" "$1" > "$2"', 'relay-drop-admin', RELAY_SUDOERS.marker, STAGING]);
    await run(['chmod', '0440', STAGING]);
    await run(['mv', '-f', STAGING, RELAY_SUDOERS.file]);
  } catch (error) {
    await run(['rm', '-f', STAGING]).catch(() => undefined);
    throw error;
  }
}

export function createAdminDrop({ capabilities, run = sudo, log }: { readonly capabilities: Capabilities; readonly run?: Sudo; readonly log: (line: string) => void }) {
  const answer = async ({ requestId }: DropFrame, session: WorkerSession): Promise<void> => {
    const error = await dropAdmin(run).then(() => null, (failed: unknown) => (failed instanceof Error ? failed.message : String(failed)).slice(0, 500));
    log(error === null ? 'Dropped Relay’s permanent admin rule' : `Could not drop Relay’s admin rule: ${error}`);
    await capabilities.idle();
    session.send({ type: 'admin_dropped', requestId, ok: error === null, error, capabilities: await capabilities.refresh().catch(() => capabilities()) });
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
