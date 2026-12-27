// What machine a job needs (the tools file committed at its commit), and what the owner is told when none fits.
import { ENVIRONMENT_FILE, matchMachine, parseEnvironment, type MachineNeed, type ServerToEngine } from '@relay-v3/contract';
import { runGit } from '../git/git';
import { declaresEnvironment } from '../git/worktree-setup';
import { LeaseError } from './containment';
import type { UnifiedHold } from './fsm';

/** No machine can take the job as things stand: the slice waits on the owner, spending nothing. */
export class NoMachineError extends LeaseError {
  get hold(): UnifiedHold {
    return { code: 'owner_requested', reason: this.message };
  }

  /** The same refusal, also saying why the job could not go elsewhere. */
  because(note: string): NoMachineError {
    return new NoMachineError(`${this.message} ${note}`);
  }
}

type NoMatchDetail = Extract<ServerToEngine, { type: 'lease.deny' }>['detail'];

const OS_NAMES: Readonly<Record<string, string>> = { linux: 'Linux', darwin: 'macOS', win32: 'Windows' };

const NO_MATCH_CAUSES: Readonly<Record<NonNullable<NoMatchDetail>['cause'], string>> = {
  none_connected: 'No other computer is connected to Relay.',
  offline: 'A computer that fits is paired but offline.',
  missing_label: 'No suitable computer has every label it asks for.',
  worker_outdated: 'A paired computer has to be updated before it can take this work.',
  unsupported_os: 'None of your computers runs a system it supports.',
};

/** The refusal of a job with `need`, in the owner's words. */
export function noMachine(need: MachineNeed, detail?: NoMatchDetail): NoMachineError {
  const systems = need.os.map((os) => OS_NAMES[os] ?? os).join(' or ');
  const arch = need.arch?.length ? ` (${need.arch.join(' or ')})` : '';
  const labels = need.labels?.length ? ` labelled ${need.labels.join(', ')}` : '';
  const missing = detail?.missing?.length ? ` Missing: ${detail.missing.join(', ')}.` : '';
  const cause = detail ? ` ${NO_MATCH_CAUSES[detail.cause]}${missing}` : '';
  return new NoMachineError(`No computer that can run this project is available. It needs ${systems}${arch}${labels}.${cause} Connect a matching computer in Workers, then press Resume.`);
}

/** Whether this computer is certainly able to run a job with `need`; it does not know its own labels, so a job asking for any is not. */
export const runsHere = (need: MachineNeed): boolean => matchMachine(need, { os: process.platform, arch: process.arch }).ok;

/**
 * What the tools file committed at `rev` of the repository at `dir` asks of a machine; undefined when it has none (or `dir`
 * is no repository). A file that cannot be used throws: it never reads as "runs anywhere".
 */
export async function needAt(dir: string, rev = 'HEAD'): Promise<MachineNeed | undefined> {
  if (!(await declaresEnvironment(dir, rev))) return undefined;
  const parsed = parseEnvironment(await runGit(dir, ['show', `${rev}:${ENVIRONMENT_FILE}`]));
  if (!parsed.ok) throw new NoMachineError(`This project's ${ENVIRONMENT_FILE} cannot be used: ${parsed.reason}. Fix the file, then press Resume.`);
  const { os, arch, requires } = parsed.value;
  return { os, ...(arch ? { arch } : {}), ...(requires?.length ? { labels: requires } : {}) };
}
