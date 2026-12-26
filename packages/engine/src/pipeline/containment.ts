// Unprivileged OS containment for the commands and builders the engine starts under a server-granted lease: a program
// and its arguments (never a shell line) wrapped in `taskset -c <cpuSet>`, `nice -n <n>` and `ionice -c <class> -t`, each
// looked up only in fixed system folders (never PATH) and left out when absent, plus the concurrency hints common test
// runners, compilers and math libraries read, and an optional delegated cgroup v2 (`RELAY_CGROUP_ROOT`). Every budget
// field is checked here, whatever the IPC check let through: a field that does not validate is dropped, so nothing in
// a budget can reach an argument other than as a checked number or CPU list. `RELAY_CONTAINMENT=off` turns it all off.
import type { ServerToEngine } from '@relay-v3/contract';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';

/** What a granted lease may use, as the server's governor sized it. */
export type ResourceBudget = NonNullable<Extract<ServerToEngine, { type: 'lease.grant' }>['resourceBudget']>;

/**
 * What `withLease` hands its work: the lease (null when no lease client is wired), its budget, and how long it waited.
 * A strict lease also has `lost`, which aborts once the slot is no longer certainly held: the work must stop then.
 */
export interface LeaseGrant {
  readonly leaseId: string | null;
  readonly budget: ResourceBudget | undefined;
  readonly waitMs: number;
  readonly lost?: AbortSignal;
}

/** A slot that was refused, or held and then lost. */
export class LeaseError extends Error {}

/** Runs `work` under a lease of a kind fixed by whoever made it. */
export type Leased = <T>(work: (grant: LeaseGrant) => Promise<T>, signal?: AbortSignal) => Promise<T>;

/** `taskset`'s CPU list: numbers and ranges, comma-separated, nothing else. */
const CPU_SET = /^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/;
/** The folders wrapper programs are looked up in; PATH is never read. */
const SYSTEM_DIRS = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'] as const;
const MAX_CPU = 4095;
const MAX_CORES = 4096;
const IONICE_CLASS = { 'best-effort': '2', idle: '3' } as const;
/** The smallest heap cap ever set through `NODE_OPTIONS`: a cap below it breaks ordinary builds. */
const MIN_HEAP_MB = 512;
type Wrapper = 'taskset' | 'nice' | 'ionice';
const CGROUP_PERIOD_US = 100_000;
/** Where the cgroup v2 filesystem is mounted: a delegated root must sit under it. */
const CGROUP_FS = '/sys/fs/cgroup';
const MB = 1024 * 1024;

/** The budget fields that validated; any field that did not is absent. */
export interface CheckedBudget {
  readonly cpuCores?: number;
  readonly cpuSet?: string;
  readonly memoryMb?: number;
  readonly nice?: number;
  readonly ioniceClass?: keyof typeof IONICE_CLASS;
}

const intIn = (value: unknown, min: number, max: number): number | undefined =>
  (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : undefined);

/** Each CPU a `taskset` list names, or null when it is not one (malformed, reversed, or absurdly large). */
export function parseCpuSet(list: string): number[] | null {
  if (list.length > 1024 || !CPU_SET.test(list)) return null;
  const cpus = new Set<number>();
  for (const part of list.split(',')) {
    const [from = NaN, to = from] = part.split('-').map(Number);
    if (from > to || to > MAX_CPU) return null;
    for (let cpu = from; cpu <= to; cpu += 1) cpus.add(cpu);
  }
  return [...cpus].sort((a, b) => a - b);
}

/** `cpus` as a compact `taskset` list (`0-3,6`). */
export function cpuListOf(cpus: readonly number[]): string {
  const parts: string[] = [];
  for (let i = 0; i < cpus.length; i += 1) {
    const start = cpus[i]!;
    while (i + 1 < cpus.length && cpus[i + 1] === cpus[i]! + 1) i += 1;
    parts.push(start === cpus[i] ? `${start}` : `${start}-${cpus[i]}`);
  }
  return parts.join(',');
}

/**
 * `cpuSet` split into at most `lanes` disjoint, near-equal `taskset` lists, for work run side by side under one lease.
 * A set with fewer CPUs than `lanes` gives one list per CPU, so no CPU is ever shared; a bad set or lane count gives none.
 */
export function partitionCpuSet(cpuSet: string, lanes: number): string[] {
  const cpus = parseCpuSet(cpuSet);
  if (cpus === null || !Number.isInteger(lanes) || lanes < 1) return [];
  const count = Math.min(lanes, cpus.length);
  return Array.from({ length: count }, (_, lane) =>
    cpuListOf(cpus.slice(Math.floor((lane * cpus.length) / count), Math.floor(((lane + 1) * cpus.length) / count))));
}

/** Only the fields of `budget` that are what they claim to be; an absent or non-object budget has none. */
export function checkBudget(budget: unknown): CheckedBudget {
  if (budget === null || typeof budget !== 'object') return {};
  const raw = budget as Record<string, unknown>;
  const cpuSet = typeof raw.cpuSet === 'string' && parseCpuSet(raw.cpuSet) !== null ? raw.cpuSet : undefined;
  const ionice = typeof raw.ioniceClass === 'string' && Object.hasOwn(IONICE_CLASS, raw.ioniceClass) ? raw.ioniceClass as CheckedBudget['ioniceClass'] : undefined;
  const fields: Record<string, unknown> = {
    cpuCores: intIn(raw.cpuCores, 1, MAX_CORES), cpuSet, memoryMb: intIn(raw.memoryMb, 1, 1 << 24), nice: intIn(raw.nice, 0, 19), ioniceClass: ionice,
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as CheckedBudget;
}

/** Where containment looks: replaceable in tests. */
export interface ContainmentEnvironment {
  /** The engine's own environment: `RELAY_CONTAINMENT`, `RELAY_CGROUP_ROOT` and an inherited `RELAY_CPU_BUDGET` are read from it. */
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  /** The absolute path of wrapper `name` in a system folder, or null. */
  readonly resolve?: (name: Wrapper) => string | null;
  /** The CPUs this process may run on, or null when unknown. */
  readonly allowedCpus?: () => readonly number[] | null;
  /** Where the cgroup v2 filesystem is mounted (`/sys/fs/cgroup`): `RELAY_CGROUP_ROOT` must resolve under it. */
  readonly cgroupFs?: string;
}

/** A program as it will be spawned (always with `shell: false`), and the cgroup it joins once started, if any. */
export interface Contained {
  readonly file: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  /** The wrappers applied, outermost first. */
  readonly layers: readonly string[];
  readonly cgroup: Cgroup | null;
}

/**
 * `file` with `args`, contained by `budget`: wrapped in whichever of `taskset`, `nice` and `ionice` exist and the budget
 * asks for, with concurrency hints merged over `env`. With no budget, only an inherited `RELAY_CPU_BUDGET` gives hints.
 */
export function contain(file: string, args: readonly string[], env: NodeJS.ProcessEnv, budget: unknown, where: ContainmentEnvironment = {}): Contained {
  const own = where.env ?? process.env;
  if (own.RELAY_CONTAINMENT === 'off') return { file, args, env, layers: [], cgroup: null };
  const checked = checkBudget(budget);
  const cores = checked.cpuCores ?? intIn(Number(own.RELAY_CPU_BUDGET), 1, MAX_CORES);
  const hinted = cores === undefined ? env : { ...env, ...concurrencyHints(cores, checked.memoryMb, env) };
  if ((where.platform ?? process.platform) !== 'linux') return { file, args, env: hinted, layers: [], cgroup: null };
  const { prefix, layers } = wrappers(checked, where);
  const cgroup = Cgroup.open(own.RELAY_CGROUP_ROOT, checked, where.cgroupFs);
  const [wrapper, ...flags] = prefix;
  if (wrapper === undefined) return { file, args, env: hinted, layers, cgroup };
  return { file: wrapper, args: [...flags, ...endOfOptions(layers), file, ...args], env: hinted, layers, cgroup };
}

/**
 * What ends the innermost wrapper's options, so a `file` starting with `-` is never read as a wrapper flag: `--` right
 * before `file` for `nice` and `ionice`. `taskset` stops at its CPU list and would run a `--` after it as the program,
 * so when it is innermost its own `--` sits before the list (see `wrappers`) and nothing more is needed.
 */
const endOfOptions = (layers: readonly string[]): string[] => (layers.at(-1) === 'taskset' ? [] : ['--']);

/** The wrapper programs (absolute paths) and their flags, outermost first, for the checked budget; each absent one left out. */
function wrappers(checked: CheckedBudget, where: ContainmentEnvironment): { prefix: string[]; layers: string[] } {
  const resolve = where.resolve ?? systemBinary;
  const cpuSet = usableCpuSet(checked.cpuSet, where.allowedCpus ?? allowedCpus);
  const wanted: [Wrapper, string[] | null][] = [
    // `--` before the list: taskset reads no option past it, and runs the next argument after the list as the program
    ['taskset', cpuSet === null ? null : ['-c', '--', cpuSet]],
    ['nice', checked.nice === undefined || checked.nice === 0 ? null : ['-n', String(checked.nice)]],
    ['ionice', checked.ioniceClass === undefined ? null : ['-c', IONICE_CLASS[checked.ioniceClass], '-t']],
  ];
  const prefix: string[] = [];
  const layers: string[] = [];
  for (const [name, flags] of wanted) {
    const path = flags === null ? null : resolve(name);
    if (path === null || flags === null) continue;
    prefix.push(path, ...flags);
    layers.push(name);
  }
  return { prefix, layers };
}

/** `cpuSet` narrowed to the CPUs this process may use; null when nothing usable is left (taskset would refuse to run). */
function usableCpuSet(cpuSet: string | undefined, allowed: () => readonly number[] | null): string | null {
  if (cpuSet === undefined) return null;
  const wanted = parseCpuSet(cpuSet) ?? [];
  const may = allowed();
  const usable = may === null ? wanted : wanted.filter((cpu) => may.includes(cpu));
  return usable.length === 0 ? null : cpuListOf(usable);
}

/**
 * The concurrency hints for `cores`: the server's budget wins over what the engine inherited, `MAKEFLAGS` keeps its
 * other flags, and `NODE_OPTIONS` gains a heap cap only when it has none.
 */
export function concurrencyHints(cores: number, memoryMb: number | undefined, env: NodeJS.ProcessEnv): Record<string, string> {
  const n = String(cores);
  const hints: Record<string, string> = {
    // Vitest 4+ reads MAX_WORKERS; 2 and 3 read the per-pool THREADS and FORKS pairs. Their minimums are pinned to 1
    // because a project's own `minWorkers` above the cap makes the pool refuse to start.
    RELAY_CPU_BUDGET: n, VITEST_MAX_WORKERS: n, VITEST_MAX_THREADS: n, VITEST_MAX_FORKS: n, VITEST_MIN_THREADS: '1', VITEST_MIN_FORKS: '1',
    JEST_WORKERS: n, PYTEST_XDIST_AUTO_NUM_WORKERS: n, RUST_TEST_THREADS: n, CARGO_BUILD_JOBS: n,
    RAYON_NUM_THREADS: n, GOMAXPROCS: n, UV_THREADPOOL_SIZE: String(Math.max(4, cores)), OMP_NUM_THREADS: n, OPENBLAS_NUM_THREADS: n,
    MAKEFLAGS: [...(env.MAKEFLAGS ?? '').split(/\s+/).filter((flag) => flag !== '' && !/^-j\d*$|^--jobs(?:=\d+)?$/.test(flag)), `-j${n}`].join(' '),
  };
  const nodeOptions = env.NODE_OPTIONS ?? '';
  if (memoryMb !== undefined && !nodeOptions.includes('--max-old-space-size')) {
    hints.NODE_OPTIONS = `${nodeOptions} --max-old-space-size=${Math.max(MIN_HEAP_MB, memoryMb)}`.trim();
  }
  return hints;
}

/** `name` as an executable file in a fixed system folder, or null. */
export function systemBinary(name: Wrapper): string | null {
  for (const dir of SYSTEM_DIRS) {
    const path = join(dir, name);
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch {
      // not here: try the next folder
    }
  }
  return null;
}

/** The CPUs this process may run on (`Cpus_allowed_list` in `/proc/self/status`), or null when it cannot be read. */
export function allowedCpus(): readonly number[] | null {
  try {
    const line = /^Cpus_allowed_list:\s*(\S+)/m.exec(readFileSync('/proc/self/status', 'utf8'))?.[1];
    return line === undefined ? null : parseCpuSet(line);
  } catch {
    return null;
  }
}

/**
 * `root` resolved, when it is a delegated cgroup v2 folder: absolute, with no `..` segment, not itself a symlink,
 * holding `cgroup.procs` and `cgroup.controllers`, and really (every link resolved) under the cgroup filesystem
 * `cgroupFs`. Null otherwise, so a crafted `RELAY_CGROUP_ROOT` can make no folder anywhere else.
 */
function cgroupRoot(root: string | undefined, cgroupFs: string): string | null {
  if (root === undefined || root === '' || !isAbsolute(root) || root.split(/[\\/]/).includes('..')) return null;
  try {
    if (!lstatSync(root).isDirectory()) return null; // a symlink (or a file) is never a root
    if (!existsSync(join(root, 'cgroup.procs')) || !existsSync(join(root, 'cgroup.controllers'))) return null;
    const real = realpathSync(root);
    const fs = realpathSync(cgroupFs);
    return real === fs || real.startsWith(fs.endsWith(sep) ? fs : `${fs}${sep}`) ? real : null;
  } catch {
    return null;
  }
}

/**
 * A child cgroup of a delegated, writable cgroup v2 root (`RELAY_CGROUP_ROOT`), capped at the budget's cores and memory.
 * Every step is best-effort: a root that is missing, unwritable or not a cgroup leaves the run uncontained by it.
 */
export class Cgroup {
  private constructor(readonly path: string) {}

  static open(root: string | undefined, budget: CheckedBudget, cgroupFs: string = CGROUP_FS): Cgroup | null {
    if (budget.cpuCores === undefined && budget.memoryMb === undefined) return null;
    const real = cgroupRoot(root, cgroupFs);
    if (real === null) return null;
    const path = join(real, `relay-${randomUUID()}`);
    try {
      mkdirSync(path);
      if (budget.cpuCores !== undefined) writeFileSync(join(path, 'cpu.max'), `${budget.cpuCores * CGROUP_PERIOD_US} ${CGROUP_PERIOD_US}`);
      if (budget.memoryMb !== undefined) writeFileSync(join(path, 'memory.max'), String(budget.memoryMb * MB));
      return new Cgroup(path);
    } catch {
      try { rmdirSync(path); } catch { /* never made */ }
      return null;
    }
  }

  /** Moves `pid` (the spawned process) into the cgroup; false when it could not. */
  attach(pid: number | undefined): boolean {
    if (pid === undefined) return false;
    try {
      writeFileSync(join(this.path, 'cgroup.procs'), String(pid));
      return true;
    } catch {
      return false;
    }
  }

  /** Removes the cgroup once its processes are gone; a cgroup still busy is left for the kernel to empty. */
  release(): void {
    try { rmdirSync(this.path); } catch { /* still populated, or already gone */ }
  }
}
