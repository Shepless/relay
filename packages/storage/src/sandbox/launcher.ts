import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import type { SandboxPolicy } from '@relay-v3/contract';

export interface SandboxHost {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  realpath(path: string): string | null;
  readdir(path: string): readonly string[];
  tmpdir(): string;
  systemBinary(name: 'perl' | 'sandbox-exec'): string | null;
  /** Linux only: the kernel's Landlock ABI version, 0 when unsupported. */
  landlockAbi(perl: string): number;
}

/** Spawn `file args` with exactly `env`: the launcher's own startup environment is part of the contract. */
interface SandboxCommand { readonly file: string; readonly args: readonly string[]; readonly env: Readonly<Record<string, string>> }

const SYSTEM_BINARIES = { perl: ['/usr/bin/perl', '/bin/perl'], 'sandbox-exec': ['/usr/bin/sandbox-exec'] } as const;
// prctl(2) is syscall 157 on x86-64 and 167 on arm64; the Landlock calls (444-446) are the same on both.
const PRCTL_NUMBER: Readonly<Record<string, string>> = { x64: '157', arm64: '167' };
const MIN_ABI = 2;
const ALWAYS_WRITABLE: Readonly<Record<string, readonly string[]>> = {
  // /dev/stdout, /dev/stderr and /dev/fd/* are links into /proc/self/fd.
  linux: ['/tmp', '/var/tmp', '/dev', '/proc'],
  // Only the job account's own temp folder under /private/var/folders, added from host.tmpdir().
  darwin: ['/tmp', '/private/tmp', '/private/var/tmp', '/dev'],
};

/** Embedded Landlock launcher. Only filesystem rights the kernel reports are handled; network and UNIX-socket rights never are. */
export const LANDLOCK_PL = String.raw`
use Fcntl; my $fail = sub { print STDERR "relay-sandbox: @_\n"; exit 126 };
my $abi = syscall(444, 0, 0, 1); if ($ARGV[0] eq '--abi') { print $abi > 0 ? $abi : 0; exit 0 }
$abi > 0 or $fail->("Landlock is not available");
my $prctl = shift @ARGV;
my $all = $abi >= 5 ? 0xffff : $abi >= 3 ? 0x7fff : $abi >= 2 ? 0x3fff : 0x1fff;
my $read = 0xd & $all; my $fileonly = 0xc007 & $all;
my $attr = pack('Q', $all); my $rs = syscall(444, $attr, 8, 0);
$rs >= 0 or $fail->("cannot create ruleset: $!");
while (@ARGV && $ARGV[0] ne '--') {
  my ($mode, $path) = (shift @ARGV, shift @ARGV);
  sysopen(my $fh, $path, 010000000) or next;
  my $rights = $mode eq 'w' ? $all : $read; $rights &= $fileonly unless -d $path;
  syscall(445, $rs, 1, pack('Qi', $rights, fileno($fh)), 0) == 0 or $fail->("cannot allow $path: $!");
  close $fh;
}
shift @ARGV;
syscall($prctl, 38, 1, 0, 0, 0) == 0 or $fail->("cannot set no-new-privileges: $!");
syscall(446, $rs, 0) == 0 or $fail->("cannot restrict: $!");
my @job = @ENV{grep /^RELAY_SANDBOX_ENV_\d+$/, keys %ENV}; %ENV = ();
for (@job) { my ($k, $v) = split /=/, $_, 2; $ENV{$k} = $v }
exec { $ARGV[0] } @ARGV or $fail->("cannot run $ARGV[0]: $!");
`;

// Seatbelt applies the last matching rule, so metadata is allowed after the protect denial: stat of a
// protected parent (realpath, getcwd, module lookup) keeps working while its contents stay hidden.
const PROFILE_HEAD = '(version 1)(allow default)(deny file-write*)';
function seatbeltProfile(counts: { protect: number; read: number; write: number }): string {
  const rules = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `(subpath (param "${prefix}${i}"))`).join('');
  const parts = [PROFILE_HEAD];
  if (counts.protect > 0) parts.push(`(deny file-read* ${rules('P', counts.protect)})`);
  parts.push('(allow file-read-metadata)');
  if (counts.read > 0) parts.push(`(allow file-read* ${rules('R', counts.read)})`);
  if (counts.write > 0) parts.push(`(allow file-read* file-write* ${rules('W', counts.write)})`);
  return parts.join('');
}

export const realSandboxHost: SandboxHost = {
  platform: process.platform,
  arch: process.arch,
  realpath: (path) => { try { return realpathSync(path); } catch { return null; } },
  readdir: (path) => { try { return readdirSync(path); } catch { return []; } },
  tmpdir: () => tmpdir(),
  systemBinary: (name) => SYSTEM_BINARIES[name].find((path) => existsSync(path)) ?? null,
  landlockAbi: (perl) => {
    try { return Number(execFileSync(perl, ['-e', LANDLOCK_PL, '--', '--abi'], { encoding: 'utf8', timeout: 5000, env: {} })) || 0; } catch { return 0; }
  },
};

const unique = (paths: readonly string[]): string[] => [...new Set(paths)];

/** The policy with the OS's own always-writable folders added and every root resolved; missing roots dropped. */
export function effectivePolicy(policy: SandboxPolicy, host: SandboxHost = realSandboxHost): SandboxPolicy {
  const resolve = (paths: readonly string[]) => unique(paths.flatMap((path) => host.realpath(path) ?? []));
  return {
    protect: resolve(policy.protect),
    read: resolve(policy.read),
    write: resolve([...policy.write, host.tmpdir(), ...(ALWAYS_WRITABLE[host.platform] ?? [])]),
  };
}

const trimSlash = (path: string): string => (path.length > 1 ? path.replace(/\/+$/, '') || '/' : path);
const inside = (root: string, path: string): boolean => root === '/' || path === root || path.startsWith(`${root}/`);

/**
 * Linux only: every folder to grant read on, the complement of `protect`, found by walking only the protected paths' ancestors.
 * A grant follows symlinks, so each child is judged by its canonical target too: neither may lie in, or contain, a protected root.
 */
export function readableRoots(protect: readonly string[], host: SandboxHost = realSandboxHost): string[] {
  if (protect.length === 0) return ['/'];
  const all = unique(protect.map(trimSlash));
  if (all.includes('/')) return [];
  const outer = all.filter((path) => !all.some((other) => other !== path && inside(other, path)));
  const overlaps = (path: string) => outer.some((root) => inside(root, path) || inside(path, root));
  const ancestors = new Set<string>(['/']);
  for (const path of outer) for (let dir = dirname(path); !ancestors.has(dir); dir = dirname(dir)) ancestors.add(dir);
  const roots: string[] = [];
  for (const dir of ancestors) {
    for (const name of host.readdir(dir)) {
      const child = dir === '/' ? `/${name}` : `${dir}/${name}`;
      if (overlaps(child)) continue;
      const real = host.realpath(child);
      if (real !== null && !overlaps(real)) roots.push(child);
    }
  }
  return roots.sort();
}

const definedEnv = (env: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));

/**
 * The dynamic loader (LD_AUDIT, LD_PRELOAD, GLIBC_TUNABLES, ...), libc (GCONV_PATH, LOCPATH) and Perl (PERL5OPT, PERL5LIB)
 * all act on the launcher's own environment before confinement. So the launcher starts with only inert numbered
 * variables, each carrying one job `KEY=VALUE`; the script restores them after restriction. They stay out of argv,
 * which other local accounts can read.
 */
function wrapJobEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(definedEnv(env)).map(([key, value], i) => [`RELAY_SANDBOX_ENV_${i}`, `${key}=${value}`]));
}

type Launcher = (policy: SandboxPolicy, file: string, args: readonly string[], env: NodeJS.ProcessEnv) => SandboxCommand;

function linuxLauncher(host: SandboxHost): Launcher | null {
  const prctl = PRCTL_NUMBER[host.arch];
  const perl = host.systemBinary('perl');
  if (!prctl || !perl || host.landlockAbi(perl) < MIN_ABI) return null;
  return (policy, file, args, env) => {
    const grants = [
      ...readableRoots(policy.protect, host).flatMap((path) => ['r', path]),
      ...policy.read.flatMap((path) => ['r', path]),
      ...policy.write.flatMap((path) => ['w', path]),
    ];
    return { file: perl, args: ['-e', LANDLOCK_PL, '--', prctl, ...grants, '--', file, ...args], env: wrapJobEnv(env) };
  };
}

function darwinLauncher(host: SandboxHost): Launcher | null {
  const exec = host.systemBinary('sandbox-exec');
  if (!exec) return null;
  return (policy, file, args, env) => {
    const params = (prefix: string, paths: readonly string[]) => paths.flatMap((path, i) => ['-D', `${prefix}${i}=${path}`]);
    const profile = seatbeltProfile({ protect: policy.protect.length, read: policy.read.length, write: policy.write.length });
    return { file: exec, args: [...params('P', policy.protect), ...params('R', policy.read), ...params('W', policy.write), '-p', profile, file, ...args], env: definedEnv(env) };
  };
}

/** Resolve once per launch, before callers prepare box-only arguments and environment. */
export function sandboxLauncher(host: SandboxHost): Launcher | null {
  if (host.platform === 'linux') return linuxLauncher(host);
  if (host.platform === 'darwin') return darwinLauncher(host);
  return null;
}

/** `file args` with `env` as it must be spawned to run inside `policy`; null when this host has no launcher. No shell is involved. */
export function sandboxCommand(policy: SandboxPolicy, file: string, args: readonly string[], env: NodeJS.ProcessEnv, host: SandboxHost = realSandboxHost): SandboxCommand | null {
  return sandboxLauncher(host)?.(policy, file, args, env) ?? null;
}
