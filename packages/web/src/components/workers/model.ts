import { compareSemver, parseSemver, WORKER_BASE_PROVISION_TOOLS, WORKER_RUNNABLE_AI_TOOLS, missingInstallableTools, type RpcInput, type RpcOutput, type WorkerProvisionableTool } from '@relay-v3/contract';
import type { StatusTone } from '../relay/Status';

export type State = RpcOutput<'global.workers'>;
export type Worker = State['workers'][number];
export type LocalHost = NonNullable<State['localHost']>;
export type Change = Extract<RpcInput<'global.workers'>, { op: 'approveJoin' | 'denyJoin' | 'revoke' | 'setPaused' | 'setLabels' | 'setIgnoredTools' }>;
type Capabilities = NonNullable<Worker['capabilities']>;
export type LiveJob = NonNullable<Worker['liveJobs']>[number];
export type CachedEnv = NonNullable<Worker['cachedEnvs']>[number];
export type IgnoredTools = NonNullable<Worker['ignoredTools']>;

/** The worker and the main computer, as one thing the fleet screen lists; `workerId` is null for the main computer. */
export interface Machine {
  readonly key: string;
  readonly workerId: Worker['id'] | null;
  readonly name: string;
  readonly main: boolean;
  readonly status: { readonly tone: StatusTone; readonly label: string };
  readonly online: boolean;
  readonly revoked: boolean;
  readonly paused: boolean;
  readonly provisioning: boolean;
  readonly running: number;
  readonly slots: number;
  /** Jobs it runs at once before any throttling. */
  readonly baseSlots: number;
  readonly throttleReason: Worker['throttleReason'];
  readonly telemetry: Worker['telemetry'];
  readonly capabilities: Worker['capabilities'];
  readonly labels: readonly string[];
  readonly liveJobs: readonly LiveJob[];
  readonly address: string | null;
  readonly cachedEnvs: readonly CachedEnv[];
  readonly ignoredTools: IgnoredTools;
  readonly lastSeenAt: number | null;
  readonly overruledSlices: number;
  readonly worker: Worker | null;
  readonly host: LocalHost | null;
}

const STATUS: Readonly<Record<Worker['status'], { readonly tone: StatusTone; readonly label: string }>> = {
  online: { tone: 'completed', label: 'Online' },
  offline: { tone: 'planned', label: 'Offline' },
  revoked: { tone: 'archived', label: 'Revoked' },
};

export const jobsOf = (slots: number): string => (slots === 1 ? 'job' : 'jobs');

/**
 * Online is only useful for agent work once at least one tool Relay can run there is signed in. With none signed in,
 * the machine still reads as settled when every runnable tool it reports is one the owner chose to leave signed out
 * (a machine reporting none still needs one).
 */
const signedInToRunnableTool = ({ tools }: Capabilities, ignoredTools: readonly string[]): boolean => {
  const runnable = tools.filter((tool) => (WORKER_RUNNABLE_AI_TOOLS as readonly string[]).includes(tool.name));
  return runnable.some((tool) => tool.signedIn === true) || (runnable.length > 0 && runnable.every((tool) => ignoredTools.includes(tool.name)));
};

/** A paused machine reads as parked whatever its connection; one still draining also says how much is left. */
function statusOf({ state, paused, provisioning, capabilities, ignoredTools, running }: Pick<Machine, 'paused' | 'provisioning' | 'running' | 'capabilities' | 'ignoredTools'> & { readonly state: Worker['status'] }): Machine['status'] {
  if (!paused && state === 'online' && provisioning) return { tone: 'building', label: 'Setting up' };
  if (!paused && state === 'online' && capabilities !== null && !signedInToRunnableTool(capabilities, ignoredTools)) return { tone: 'needs_user', label: 'Needs sign-in' };
  if (!paused || state === 'revoked') return STATUS[state];
  const draining = state === 'online' && running > 0;
  return { tone: 'held', label: draining ? `Paused · finishing ${running} ${jobsOf(running)}` : 'Paused' };
}

function workerMachine(worker: Worker): Machine {
  const { capabilities } = worker;
  const base = {
    online: worker.status === 'online', revoked: worker.status === 'revoked', paused: worker.paused, provisioning: worker.provisioning === true,
    running: worker.running, slots: worker.slots, capabilities, ignoredTools: worker.ignoredTools ?? [],
  };
  return {
    ...base, key: worker.id, workerId: worker.id, name: worker.name, main: false, status: statusOf({ ...base, state: worker.status }),
    baseSlots: Math.max(worker.baseSlots ?? worker.slots, worker.slots), throttleReason: worker.throttleReason, telemetry: worker.telemetry, labels: worker.labels,
    liveJobs: worker.liveJobs ?? [], address: worker.address ?? capabilities?.address ?? null, cachedEnvs: worker.cachedEnvs ?? capabilities?.cachedEnvs ?? [],
    lastSeenAt: worker.lastSeenAt, overruledSlices: worker.reliability?.overruledSlices ?? 0, worker, host: null,
  };
}

function mainMachine(host: LocalHost): Machine {
  const { capabilities } = host;
  const base = { online: true, revoked: false, paused: false, provisioning: host.provisioning, running: host.running, slots: host.slots, capabilities, ignoredTools: host.ignoredTools ?? [] };
  return {
    ...base, key: 'main', workerId: null, name: host.name, main: true, status: statusOf({ ...base, state: 'online' }),
    baseSlots: Math.max(host.baseSlots ?? host.slots, host.slots), throttleReason: host.throttleReason, telemetry: host.telemetry, labels: host.labels,
    liveJobs: host.liveJobs ?? [], address: host.address ?? capabilities?.address ?? null, cachedEnvs: host.cachedEnvs ?? capabilities?.cachedEnvs ?? [],
    lastSeenAt: null, overruledSlices: host.reliability?.overruledSlices ?? 0, worker: null, host,
  };
}

/** The main computer first, then the workers as the server lists them. */
export const machinesOf = (state: State): Machine[] => [...(state.localHost ? [mainMachine(state.localHost)] : []), ...state.workers.map(workerMachine)];

/** An online worker behind the server can be updated by hand; one reporting no version runs a build the server refuses to update. */
export function canUpdate(machine: Machine, serverVersion: string): boolean {
  const version = machine.worker !== null && machine.online ? machine.capabilities?.version : undefined;
  if (!version) return false;
  const running = parseSemver(version);
  const latest = parseSemver(serverVersion);
  return running !== null && latest !== null && compareSemver(running, latest) < 0;
}

/** The base tools a machine lacks: what "Install all missing" asks for, by name, so nothing ready is upgraded. */
export const missingBaseTools = (found: Worker['capabilities']): readonly WorkerProvisionableTool[] => (found ? missingInstallableTools(found, WORKER_BASE_PROVISION_TOOLS) : []);

export interface Attention { readonly key: string; readonly name: string; readonly reason: string }

/** Why a machine needs the owner, most urgent first: behind the server, nothing signed in, or checks the owner had to overrule. */
function attentionOf(machine: Machine, serverVersion: string): Attention | null {
  const reason = canUpdate(machine, serverVersion) ? 'Update available'
    : machine.status.label === 'Needs sign-in' ? 'Needs sign-in'
      : machine.overruledSlices > 0 && !machine.revoked ? 'Unreliable checks' : null;
  return reason === null ? null : { key: machine.key, name: machine.name, reason };
}

export interface Fleet { readonly online: number; readonly total: number; readonly running: number; readonly projects: number; readonly attention: readonly Attention[] }

export function fleetOf(machines: readonly Machine[], serverVersion: string): Fleet {
  const live = machines.filter((machine) => !machine.revoked);
  const names = new Set(machines.flatMap((machine) => machine.liveJobs.map((job) => job.projectId)));
  return {
    online: live.filter((machine) => machine.online).length,
    total: live.length,
    running: machines.reduce((sum, machine) => sum + machine.running, 0),
    projects: names.size,
    attention: machines.flatMap((machine) => attentionOf(machine, serverVersion) ?? []),
  };
}

/** Why a machine runs fewer jobs at once than its hardware allows, in everyday words. */
export const THROTTLE_WORDS: Readonly<Record<NonNullable<Worker['throttleReason']>, string>> = { cpu: 'CPU busy', memory: 'memory low', pressure: 'computer busy' };

/** The distinct project names a machine is working on now, in the order they started. */
export const projectNamesOf = (machine: Machine): string[] => [...new Set(machine.liveJobs.map((job) => job.projectName))];
