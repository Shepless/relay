// What machine a job needs (the tools file committed at its commit), and what the owner is told when none fits.
import { ENVIRONMENT_FILE, matchMachine, parseEnvironment, type MachineNeed, type RpcOutput, type ServerToEngine } from '@relay-v3/contract';
import { runGit } from '../git/git';
import { declaresEnvironment } from '../git/worktree-setup';
import type { HostBridge } from '../tools/preview';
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
  unsupported_os: 'None of your computers runs a system or chip it supports.',
};

const describeNeed = (need: MachineNeed): string => {
  const systems = need.os.map((os) => OS_NAMES[os] ?? os).join(' or ');
  const arch = need.arch?.length ? ` (${need.arch.join(' or ')})` : '';
  const labels = need.labels?.length ? ` labelled ${need.labels.join(', ')}` : '';
  return `${systems}${arch}${labels}`;
};

const causeText = (detail?: NoMatchDetail): string => {
  const missing = detail?.missing?.length ? ` Missing: ${detail.missing.join(', ')}.` : '';
  return detail ? ` ${NO_MATCH_CAUSES[detail.cause]}${missing}` : '';
};

/** The refusal of a job with `need`, in the owner's words. */
export function noMachine(need: MachineNeed, detail?: NoMatchDetail): NoMachineError {
  return new NoMachineError(`No computer that can run this project is available. It needs ${describeNeed(need)}.${causeText(detail)} Connect a matching computer in Workers, then press Resume.`);
}

/** A computer that could take project work: `ready` when it is online, not paused and not being set up. */
export interface Machine {
  readonly name: string;
  readonly where: 'this' | 'worker';
  readonly os: string;
  readonly arch: string;
  readonly labels: readonly string[];
  readonly ready: boolean;
}

/** The computers `global.workers` lists, as `Machine`s: this one (when it reports its capabilities) first. */
function machinesOf(listed: RpcOutput<'global.workers'>): Machine[] {
  const here = listed.localHost?.capabilities;
  return [
    ...(here ? [{ name: 'This computer', where: 'this' as const, os: here.os, arch: here.arch, labels: listed.localHost?.labels ?? [], ready: !listed.localHost?.provisioning }] : []),
    ...listed.workers.flatMap((worker) => (worker.capabilities
      ? [{ name: worker.name, where: 'worker' as const, os: worker.capabilities.os, arch: worker.capabilities.arch, labels: worker.labels, ready: worker.status === 'online' && !worker.paused && worker.provisioning !== true }]
      : [])),
  ];
}

/** The machines the host lists now, read through `bridge` each time it is called: the one reader Project Settings and Lead share. */
export const connectedMachines = (bridge: Pick<HostBridge, 'host'>) => async (): Promise<Machine[]> => machinesOf(await bridge.host('global.workers', { op: 'list' }));

/** The closest cause first, as the host reports it: a machine that fits but is offline, then one only missing a label. */
const CAUSE_ORDER: readonly NonNullable<NoMatchDetail>['cause'][] = ['offline', 'missing_label', 'none_connected', 'unsupported_os'];

export function whyNoneFits(need: MachineNeed, machines: readonly Machine[]): string {
  const details = machines.map((machine): NonNullable<NoMatchDetail> => {
    const match = matchMachine(need, machine);
    if (match.ok) return { cause: 'offline' }; // it fits but is not serving
    return match.reason === 'missing_label' ? { cause: 'missing_label', missing: match.missing } : { cause: 'unsupported_os' };
  });
  const detail = CAUSE_ORDER.flatMap((cause) => details.filter((each) => each.cause === cause).slice(0, 1))[0] ?? { cause: 'none_connected' as const };
  return `No computer that can run this project is available. It needs ${describeNeed(need)}.${causeText(detail)}`;
}

/** The committed tools file's text, or undefined when there is none (or no commit yet to hold one). */
async function committedFile(dir: string): Promise<string | undefined> {
  try {
    return (await declaresEnvironment(dir, 'HEAD')) ? await runGit(dir, ['show', `HEAD:${ENVIRONMENT_FILE}`]) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The project's committed tools file read against the connected `machines`: what it asks for and which machines fit now, or
 * why none does or why the file cannot be used. Undefined when the repository has no such file (or no commit to read).
 */
export async function environmentStatus(dir: string, machines: () => Promise<readonly Machine[]>): Promise<RpcOutput<'pipeline.tests'>['environment']> {
  const text = await committedFile(dir);
  if (text === undefined) return undefined;
  const parsed = parseEnvironment(text);
  if (!parsed.ok) return { status: 'invalid', reason: parsed.reason };
  const { os, arch, requires, setup } = parsed.value;
  const asks = { os, ...(arch ? { arch } : {}), ...(requires?.length ? { requires } : {}), ...(setup === undefined ? {} : { setup }) };
  const need: MachineNeed = { os, ...(arch ? { arch } : {}), ...(requires?.length ? { labels: requires } : {}) };
  let known: readonly Machine[];
  try {
    known = await machines();
  } catch {
    return { status: 'valid', ...asks, machines: [], problem: 'Relay could not read which computers are connected just now.' };
  }
  const fitting = known.filter((machine) => machine.ready && matchMachine(need, machine).ok);
  return {
    status: 'valid', ...asks, machines: fitting.map(({ name, where }) => ({ name, where })),
    ...(fitting.length > 0 ? {} : { problem: whyNoneFits(need, known) }),
  };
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
