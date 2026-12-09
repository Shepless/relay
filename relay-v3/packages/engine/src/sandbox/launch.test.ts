import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { AGENT_HOME, type SandboxStatus } from './detect';
import { AGENT_WORK_ROOT, agentFileOps, agentReadable, allowedPorts, builderConfig, commandSandbox, landlockPaths, launchGate, isUnder, optionBActive, optionBWorktrees, osReadOnlyFor, planLaunch, readOnlyConfig, sandboxHostState, wrapCommand, type LaunchRequest, type SandboxHostState } from './launch';
import { encodeSandboxConfig } from './relay-sandbox';

const FULL: SandboxStatus = { mode: 'os-full', landlockAbi: 4, unrestrictedExecute: true, reasons: [] };
const LANDLOCK: SandboxStatus = { mode: 'os-landlock', landlockAbi: 4, unrestrictedExecute: true, reasons: [`${AGENT_HOME} is missing`] };
const FALLBACK: SandboxStatus = { mode: 'fallback', landlockAbi: 4, unrestrictedExecute: false, reasons: ['Docker socket reachable at /var/run/docker.sock: bash stays on the allowlist'] };

const host = (status: SandboxStatus, over: Partial<SandboxHostState> = {}): SandboxHostState => ({
  status, helper: '/usr/local/bin/relay-sandbox', optionB: false, agentWorkRoot: AGENT_WORK_ROOT, agentGid: 1001, ...over,
});

const request = (over: Partial<LaunchRequest> = {}): LaunchRequest => ({
  looksOnly: true, cwd: '/home/relay/project',
  runtime: { readOnly: ['/home/relay/.claude', '/home/relay/.npm'], readWrite: ['/tmp/relay-runtime-1000/s-abc', '/home/relay/.claude/projects'] },
  env: { PATH: '/usr/bin' }, toolUrl: 'http://127.0.0.1:41234', ...over,
});

test('the host state reads the Option B opt-in only as RELAY_OPTION_B=1', () => {
  expect(sandboxHostState(FULL, { RELAY_OPTION_B: '1' }, '/h', 1001)).toEqual({ status: FULL, helper: '/h', optionB: true, agentWorkRoot: AGENT_WORK_ROOT, agentGid: 1001 });
  for (const value of [undefined, '', '0', 'true', 'yes']) expect(sandboxHostState(FULL, { RELAY_OPTION_B: value }, '/h').optionB).toBe(false);
});

test('a look-only session on a Landlock host is held read-only: / and the provider roots read-only, only its narrow folders writable, TCP to the ToolServer and the web', () => {
  const plan = planLaunch(host(LANDLOCK), request());
  expect(plan).toEqual({ helper: '/usr/local/bin/relay-sandbox', optionB: false, config: {
    readOnly: ['/', '/home/relay/.claude', '/home/relay/.npm'],
    readWrite: ['/tmp/relay-runtime-1000/s-abc', '/home/relay/.claude/projects', '/dev/null'],
    tcpConnect: [80, 443, 41234],
  } });
  // never a provider root writable
  expect(plan?.config?.readWrite).not.toContain('/home/relay/.claude');
  expect(plan?.config?.readWrite).not.toContain('/home/relay/.npm');
  // the helper accepts the config as planned
  expect(() => encodeSandboxConfig(plan!.config!)).not.toThrow();
});

test('fail-closed: no detection, a fallback host or no helper wraps nothing', () => {
  expect(planLaunch(null, request())).toBeNull();
  expect(planLaunch(undefined, request())).toBeNull();
  expect(planLaunch(host(FALLBACK), request())).toBeNull();
  expect(planLaunch(host(LANDLOCK, { helper: null }), request())).toBeNull();
  // an inconsistent status (bash lifted on a fallback host) is still refused
  expect(planLaunch(host({ ...FALLBACK, unrestrictedExecute: true }), request())).toBeNull();
});

const SHM = existsSync('/dev/shm') ? [realpathSync('/dev/shm')] : [];
const NEVER_BUILDER_RO = ['/', homedir(), join(homedir(), '.relay-v3'), '/tmp', '/run', '/var'];
const NEVER_BUILDER_RW = [
  '/', '/home/relay', '/home/relay/.relay-v3', '/home/relay/.claude', '/home/relay/.codex',
  '/home/relay/.gemini', '/home/relay/.antigravity', '/home/relay/.bashrc', `${AGENT_WORK_ROOT}/proj/build`,
];

function expectBuilderInvariants(config: NonNullable<ReturnType<typeof planLaunch>>['config']): void {
  expect(config).not.toBeNull();
  for (const neverRo of NEVER_BUILDER_RO) expect(config!.readOnly).not.toContain(neverRo);
  for (const neverRw of NEVER_BUILDER_RW) expect(config!.readWrite).not.toContain(neverRw);
  expect(config!.tcpConnect).toBeUndefined();
  expect(() => encodeSandboxConfig(config!)).not.toThrow();
}

test('a builder session is held by Landlock on os-landlock and os-full: explicit RO roots (never /, HOME or ~/.relay-v3), only its worktree and runtime writable, no TCP rule', () => {
  const expectedRw = ['/home/relay/project', '/tmp/relay-runtime-1000/s-abc', '/home/relay/.claude/projects', '/dev/null', ...SHM];
  const landlockPlan = planLaunch(host(LANDLOCK), request({ looksOnly: false }))!;
  const fullPlan = planLaunch(host(FULL), request({ looksOnly: false }))!;
  expect(landlockPlan).toEqual(fullPlan);
  expect(landlockPlan).toMatchObject({ helper: '/usr/local/bin/relay-sandbox', optionB: false });
  expect(landlockPlan.config?.readWrite).toEqual(expectedRw);
  expect(landlockPlan.config?.readOnly).toEqual(expect.arrayContaining(['/usr', '/home/relay/.claude', '/home/relay/.npm']));

  const cwd = `${AGENT_WORK_ROOT}/proj/build/1`;
  const optionB = planLaunch(host(FULL, { optionB: true }), request({ looksOnly: false, cwd, runtime: { readOnly: [`${AGENT_HOME}/.claude`], readWrite: ['/tmp/relay-rt/s'] } }))!;
  expect(optionB).toMatchObject({ helper: '/usr/local/bin/relay-sandbox', optionB: true, agentGid: 1001 });
  expect(optionB.config?.readWrite[0]).toBe(cwd);
  // Option B omits any read root under the engine's own HOME, so relay-sandbox as relay-agent never hits EACCES opening it
  if (homedir() !== AGENT_HOME) expect(optionB.config!.readOnly.some((p) => isUnder(p, homedir()))).toBe(false);
  expectBuilderInvariants(landlockPlan.config);
  expectBuilderInvariants(optionB.config);
  // fail-closed as a look-only session is
  expect(planLaunch(host(FALLBACK), request({ looksOnly: false }))).toBeNull();
  expect(planLaunch(host(LANDLOCK, { helper: null }), request({ looksOnly: false }))).toBeNull();
});

test('Landlock paths are resolved with realpathSync: a symlinked parent is granted by its real path, a symlink itself never', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-launch-'));
  try {
    const real = join(dir, 'real');
    mkdirSync(join(real, 'tmp'), { recursive: true });
    symlinkSync(real, join(dir, 'home'));
    symlinkSync('/etc', join(real, 'link'));
    const realDir = realpathSync(real);
    expect(landlockPaths([join(dir, 'home', 'tmp'), join(real, 'tmp'), join(real, 'link'), '/no/such/path'])).toEqual([join(realDir, 'tmp'), '/no/such/path']);
    const config = builderConfig({ cwd: join(dir, 'home'), runtime: { readOnly: [], readWrite: [join(dir, 'home', 'tmp')] } });
    expect(config.readWrite).toEqual([realDir, join(realDir, 'tmp'), '/dev/null', ...SHM]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an untrusted worktree command gets explicit system/git RO roots (no /, no HOME, no provider roots) and only its worktree and scratch writable', () => {
  const confined = commandSandbox(host(LANDLOCK), '/home/relay/wt', ['/tmp/relay-check-x'])!;
  expect(confined.helper).toBe('/usr/local/bin/relay-sandbox');
  expect(confined.config.readWrite).toEqual(['/home/relay/wt', '/tmp/relay-check-x', '/dev/null', ...SHM]);
  expect(confined.config.readOnly).toContain('/usr');
  expect(confined.config.readOnly).not.toContain('/');
  expect(confined.config.readOnly).not.toContain(homedir());
  const forbiddenTrees = [
    join(homedir(), '.relay-v3'), join(homedir(), '.claude'), join(homedir(), '.codex'),
    join(homedir(), '.gemini'), join(homedir(), '.antigravity'), '/tmp', '/run', '/var',
  ];
  for (const tree of forbiddenTrees) {
    expect(confined.config.readOnly.some((p) => isUnder(p, tree)), tree).toBe(false);
  }
  expect(commandSandbox(host(FULL), '/w', [])?.config.readWrite).toEqual(['/w', '/dev/null', ...SHM]);
  expect(commandSandbox(host(FALLBACK), '/w', [])).toBeNull();
  expect(commandSandbox(host(LANDLOCK, { helper: null }), '/w', [])).toBeNull();
  expect(commandSandbox(null, '/w', [])).toBeNull();
});

test('agentReadable rejects paths under a mode-0700 parent directory so Option B never passes unreadable host roots to relay-sandbox', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-agent-read-'));
  try {
    const sub = join(dir, 'bin');
    mkdirSync(sub, { mode: 0o755 });
    chmodSync(dir, 0o700);
    expect(agentReadable(sub)).toBe(false);
    expect(agentReadable('/usr')).toBe(true);
    expect(agentReadable(`${AGENT_HOME}/.claude`)).toBe(true);
  } finally {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('builderConfig and commandSandbox include the worktree\'s gitdir and commondir in readOnly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-git-ro-'));
  try {
    const commonGit = join(dir, 'repo', '.git');
    const wtGit = join(commonGit, 'worktrees', 'wt1');
    const wt = join(dir, 'wt1');
    mkdirSync(wtGit, { recursive: true });
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wtGit, 'commondir'), '../..\n');
    writeFileSync(join(wt, '.git'), `gitdir: ${wtGit}\n`);
    const ro = commandSandbox(host(LANDLOCK), wt, [])!.config.readOnly;
    expect(ro).toEqual(expect.arrayContaining([realpathSync(wtGit), realpathSync(commonGit)]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Option B is decided once: no helper or no known relay-agent group means no Option B anywhere, plan, folder or HOME', () => {
  const cwd = `${AGENT_WORK_ROOT}/proj/build/1`;
  for (const over of [{ agentGid: null }, { helper: null }] as const) {
    const h = host(FULL, { optionB: true, ...over });
    expect(optionBActive(h, cwd)).toBe(false);
    expect(launchGate(h, cwd)).toEqual({ optionB: null });
    expect(planLaunch(h, request({ looksOnly: false, cwd }))?.optionB ?? false).toBe(false);
    expect(optionBWorktrees(h)).toBe(false);
  }
  const h = host(FULL, { optionB: true });
  const gate = launchGate(h, cwd);
  expect(gate).toEqual({ optionB: { gid: 1001 } });
  // the plan follows the gate it is given, whatever it would decide itself
  expect(planLaunch(h, request({ looksOnly: true, cwd }), gate)).toMatchObject({ optionB: true, agentGid: 1001 });
  expect(planLaunch(h, request({ looksOnly: true, cwd }), { optionB: null })?.optionB).toBe(false);
});

test('agentFileOps moves files as relay-agent through sudo, argv only', () => {
  const calls: string[][] = [];
  const ops = agentFileOps(((file: string, args: string[]) => { calls.push([file, ...args]); return args.includes('/usr/bin/stat') ? 'regular file\n' : Buffer.alloc(0); }) as never);
  expect(ops.copyIn('/home/relay-agent/.claude.json', '/rt/s/claude/.claude.json')).toBe(true);
  expect(calls[0]).toEqual(['/usr/bin/sudo', '-n', '-u', 'relay-agent', '--', '/usr/bin/stat', '-c', '%F', '--', '/home/relay-agent/.claude.json']);
  expect(calls[1]).toEqual(['/usr/bin/sudo', '-n', '-u', 'relay-agent', '--', '/usr/bin/install', '-m', '0660', '-T', '--', '/home/relay-agent/.claude.json', '/rt/s/claude/.claude.json']);
  expect(ops.replace('/rt/.sync-1', '/home/relay-agent/.claude/.credentials.json')).toBe(true);
  expect(calls[2]?.slice(0, 9)).toEqual(['/usr/bin/sudo', '-n', '-u', 'relay-agent', '--', '/usr/bin/install', '-m', '0600', '-T']);
  expect(calls[3]?.slice(0, 8)).toEqual(['/usr/bin/sudo', '-n', '-u', 'relay-agent', '--', '/usr/bin/mv', '-f', '-T']);
  expect(calls[3]?.at(-1)).toBe('/home/relay-agent/.claude/.credentials.json');
  expect(calls).toHaveLength(4);
  const failing = agentFileOps((() => { throw new Error('no such file'); }) as never);
  expect(failing.copyIn('/missing', '/rt/x')).toBe(false);
  expect(failing.replace('/rt/.sync-1', '/x')).toBe(false);
});

test('agentFileOps.copyIn never copies a symlink (or anything but a regular file) in', () => {
  for (const kind of ['symbolic link', 'directory', 'fifo', '']) {
    const calls: string[][] = [];
    const ops = agentFileOps(((file: string, args: string[]) => { calls.push([file, ...args]); return args.includes('/usr/bin/stat') ? `${kind}\n` : Buffer.alloc(0); }) as never);
    expect(ops.copyIn('/home/relay-agent/.claude/.credentials.json', '/rt/s/claude/.credentials.json')).toBe(false);
    expect(calls.some((call) => call.includes('/usr/bin/install'))).toBe(false);
  }
});

test('agentFileOps.replace removes its staged temp file when mv fails', () => {
  const calls: string[][] = [];
  const ops = agentFileOps(((file: string, args: string[]) => {
    calls.push([file, ...args]);
    if (args.includes('/usr/bin/mv')) throw new Error('mv: cannot move');
    return Buffer.alloc(0);
  }) as never);
  expect(ops.replace('/rt/.sync-1', '/home/relay-agent/.claude/.credentials.json')).toBe(false);
  const temp = calls[0]?.at(-1);
  expect(temp).toMatch(/^\/home\/relay-agent\/\.claude\/\.credentials\.json\.relay-[0-9a-f]{12}$/);
  expect(calls[2]).toEqual(['/usr/bin/sudo', '-n', '-u', 'relay-agent', '--', '/usr/bin/rm', '-f', '--', temp]);
});

test('Option B is gated: os-full AND unrestrictedExecute AND RELAY_OPTION_B=1 AND a worktree under AGENT_WORK_ROOT', () => {
  const cwd = `${AGENT_WORK_ROOT}/proj/build/1`;
  expect(optionBActive(host(FULL, { optionB: true }), cwd)).toBe(true);
  expect(optionBActive(host(FULL, { optionB: false }), cwd)).toBe(false);
  expect(optionBActive(host(LANDLOCK, { optionB: true }), cwd)).toBe(false);
  expect(optionBActive(host({ ...FULL, unrestrictedExecute: false }, { optionB: true }), cwd)).toBe(false);
  expect(optionBActive(host(FALLBACK, { optionB: true }), cwd)).toBe(false);
  expect(optionBActive(host(FULL, { optionB: true }), '/home/relay/project')).toBe(false);
  // a sibling folder named like the root is not under it
  expect(optionBActive(host(FULL, { optionB: true }), `${AGENT_WORK_ROOT}-evil/x`)).toBe(false);
  expect(optionBActive(host(FULL, { optionB: true }), `${AGENT_WORK_ROOT}/../../relay/x`)).toBe(false);
  expect(optionBActive(null, cwd)).toBe(false);
  expect(optionBWorktrees(host(FULL, { optionB: true }))).toBe(true);
  expect(optionBWorktrees(host(LANDLOCK, { optionB: true }))).toBe(false);
  expect(optionBWorktrees(null)).toBe(false);
});

test('os-landlock on a single-mount host keeps every session on Relay\'s own UID, its sign-ins untouched', () => {
  const plan = planLaunch(host(LANDLOCK, { optionB: true }), request({ cwd: `${AGENT_WORK_ROOT}/proj/build/1` }));
  expect(plan?.optionB).toBe(false);
  expect(wrapCommand(plan, 'claude-agent-acp', [], {}).file).toBe('/usr/local/bin/relay-sandbox');
});

test('a Landlock wrap runs the runner through `relay-sandbox exec --config-fd 3 --`, its config down fd 3', () => {
  const plan = planLaunch(host(LANDLOCK), request());
  const wrapped = wrapCommand(plan, 'claude-agent-acp', ['--x'], { PATH: '/usr/bin' });
  expect(wrapped.file).toBe('/usr/local/bin/relay-sandbox');
  expect(wrapped.args).toEqual(['exec', '--config-fd', '3', '--', 'claude-agent-acp', '--x']);
  expect(wrapped.configPayload).toEqual(encodeSandboxConfig(plan!.config!));
  expect(wrapCommand(null, 'claude-agent-acp', ['--x'], {})).toEqual({ file: 'claude-agent-acp', args: ['--x'], configPayload: null });
});

test('Option B puts sudo outermost (Landlock\'s no_new_privs would stop it inside), keeps fd 3 and the env by name only', () => {
  const plan = { helper: '/usr/local/bin/relay-sandbox', config: readOnlyConfig(request()), optionB: true };
  const wrapped = wrapCommand(plan, 'codex-acp', [], { ANTHROPIC_API_KEY: 'sk-secret', HOME: AGENT_HOME, 'bad name': 'x' });
  expect(wrapped.file).toBe('/usr/bin/sudo');
  const [n, c, four, u, user, preserve, dashes, ...inner] = wrapped.args;
  expect([n, c, four, u, user, dashes]).toEqual(['-n', '-C', '4', '-u', 'relay-agent', '--']);
  expect(preserve).toMatch(/^--preserve-env=/);
  const names = preserve!.slice('--preserve-env='.length).split(',');
  expect(names).toEqual(expect.arrayContaining(['ANTHROPIC_API_KEY', 'HOME', 'RELAY_CPU_BUDGET', 'VITEST_MAX_WORKERS', 'MAKEFLAGS', 'NODE_OPTIONS']));
  expect(names).not.toContain('bad name');
  // values never on the command line, where any user could read them
  expect(wrapped.args.join(' ')).not.toContain('sk-secret');
  expect(inner).toEqual(['/usr/local/bin/relay-sandbox', 'exec', '--config-fd', '3', '--', 'codex-acp']);
  // a builder under Option B alone: no fd to keep, no helper
  const builder = wrapCommand({ ...plan, config: null }, 'codex-acp', [], {});
  expect(builder.args.slice(0, 3)).toEqual(['-n', '-u', 'relay-agent']);
  expect(builder.args.slice(-2)).toEqual(['--', 'codex-acp']);
  expect(builder.configPayload).toBeNull();
});

test('osReadOnly only for a look-only runner really launched under relay-sandbox on a host still unrestricted', () => {
  expect(osReadOnlyFor(true, true, host(LANDLOCK))).toBe(true);
  expect(osReadOnlyFor(true, true, host(FULL))).toBe(true);
  expect(osReadOnlyFor(false, true, host(LANDLOCK))).toBe(false);
  expect(osReadOnlyFor(true, false, host(LANDLOCK))).toBe(false);
  expect(osReadOnlyFor(true, undefined, host(LANDLOCK))).toBe(false);
  expect(osReadOnlyFor(true, true, host(FALLBACK))).toBe(false);
  expect(osReadOnlyFor(true, true, host(LANDLOCK, { helper: null }))).toBe(false);
  expect(osReadOnlyFor(true, true, null)).toBe(false);
  expect(osReadOnlyFor(true, true, undefined)).toBe(false);
});

test('the allowed ports are the ToolServer\'s, HTTPS/HTTP and any proxy\'s; nonsense is ignored', () => {
  expect(allowedPorts('http://127.0.0.1:5555', { HTTPS_PROXY: 'http://proxy:3128', http_proxy: 'not a url' })).toEqual([80, 443, 3128, 5555]);
  expect(allowedPorts('', {})).toEqual([80, 443]);
});

test('isUnder resolves paths, never matching by prefix alone', () => {
  expect(isUnder('/a/b', '/a')).toBe(true);
  expect(isUnder('/a', '/a')).toBe(true);
  expect(isUnder('/ab', '/a')).toBe(false);
  expect(isUnder('/a/../b', '/a')).toBe(false);
});
