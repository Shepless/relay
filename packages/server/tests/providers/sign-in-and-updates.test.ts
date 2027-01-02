import { PassThrough } from 'node:stream';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { type Subscription, BUILT_IN_ADAPTER_PACKAGES, COPILOT_PACKAGE } from '@relay-v3/contract';
import { expect, test, vi, onTestFinished, describe } from 'vitest';
import { npmToolInstallArgs } from '@relay-v3/storage/tool-installer';
import { AuthFlowManager } from '../../src/control/auth-flows';
import { probeAnswer, controlStore, fakeEngines, fakeTools } from '../control/fixture';
import { AgyAuthDriver, ClaudeAuthDriver, CodexAuthDriver, CopilotAuthDriver, type AuthDriver, type AuthProcess, type AuthProcessSpawner } from '../../src/providers/auth-drivers';
import { SecretBox } from '../../src/control/secret-box';
import { SubscriptionService } from '../../src/index';

describe('auth-drivers', () => {
  interface FakeSpawn {
    readonly command: string;
    readonly args: readonly string[];
    readonly env: Readonly<Record<string, string>>;
    readonly stdinText: () => string;
    readonly stdout: PassThrough;
    readonly stderr: PassThrough;
    readonly signals: NodeJS.Signals[];
    readonly finish: (code: number | null, signal?: NodeJS.Signals | null) => void;
    readonly proc: AuthProcess;
  }

  function createFakeSpawner(options: { readonly ignoreTerm?: boolean } = {}) {
    const spawned: FakeSpawn[] = [];
    const spawnAuth: AuthProcessSpawner = (command, args, env) => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let written = '';
      stdin.on('data', (chunk: Buffer | string) => {
        written += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      });
      const signals: NodeJS.Signals[] = [];
      let resolveExit!: (exit: { readonly code: number | null; readonly signal: NodeJS.Signals | null }) => void;
      const exited = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>((resolve) => {
        resolveExit = resolve;
      });
      let settled = false;
      const finish = (code: number | null, signal: NodeJS.Signals | null = null): void => {
        if (settled) return;
        settled = true;
        stdout.end();
        stderr.end();
        resolveExit({ code, signal });
      };
      const proc: AuthProcess = {
        pid: 51_000 + spawned.length,
        stdin,
        stdout,
        stderr,
        exited,
        kill: (signal = 'SIGTERM') => {
          signals.push(signal);
          if (signal === 'SIGKILL' || !options.ignoreTerm) finish(null, signal);
        },
      };
      spawned.push({ command, args, env, stdinText: () => written, stdout, stderr, signals, finish, proc });
      return proc;
    };
    return { spawnAuth, spawned };
  }

  function makeSubscription(providerKey: 'claude' | 'agy' | 'codex' | 'copilot', command: string = providerKey): Subscription {
    return {
      id: providerKey,
      label: providerKey === 'claude' ? 'Claude Code' : providerKey === 'agy' ? 'Antigravity' : providerKey === 'copilot' ? 'Copilot' : 'Codex',
      providerKey,
      launch: { command, args: [], env: {} },
      status: 'auth_required',
      lastError: null,
      lastProbedAt: null,
      auth: { signedIn: false, account: null, signInCommand: null, authMethods: [] },
      capabilities: { loadSession: false, resumeSession: false, closeSession: false, images: false, steer: false, additionalDirectories: false },
      options: [],
      models: [],
      version: { current: null, available: null, packageName: null, updateKind: 'own', trying: null, note: null },
      quotaWindows: [],
    };
  }

  // Verbatim captured outputs from live container CLIs (claude 2.1.337, agy 1.5.30, codex-cli 0.175.0).
  const CLAUDE_LOGIN_OUTPUT = [
    '\x1b[1mBrowser didn\'t open? Use the url below to sign in (c to copy)\x1b[0m',
    '',
    '\x1b[36mhttps://claude.ai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code&redirect_uri=https%3A%2F%2Fconsole.anthropic.com%2Foauth%2Fcode%2Fcallback&scope=org%3Acreate_api_key+user%3Aprofile+user%3Ainference\x1b[0m',
    '',
    'Paste code here if prompted > ',
  ].join('\n');

  const AGY_LOGIN_OUTPUT = [
    'Please open the following URL in your browser:',
    '',
    'https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com&prompt=consent&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcloud-platform+openid&state=abc123',
    '',
    'Then paste the authorization code, or the full URL of the page you land on, and press Enter: ',
  ].join('\n');

  const CODEX_DEVICE_OUTPUT = [
    '\x1b[1mWelcome to Codex\x1b[0m [v0.175.0]',
    "OpenAI's command-line coding agent",
    '',
    'Follow these steps to sign in with ChatGPT using device code authorization:',
    '',
    '1. Open this link in your browser and sign in to your account',
    '   \x1b[4mhttps://auth.openai.com/codex/device\x1b[0m',
    '',
    '2. Enter this one-time code (expires in 15 minutes)',
    '   \x1b[33mZDT6-0MOOX\x1b[0m',
    '',
    'Device codes are a common phishing target. Never share this code.',
  ].join('\n');

  test('ClaudeAuthDriver supports --claudeai, --console, --sso over piped stdio, enriches status, and logs out', async () => {
    const { spawnAuth, spawned } = createFakeSpawner();
    const manager = new AuthFlowManager({ spawnAuth, now: () => 1_000 });
    const runProgram = vi.fn(async () => ({
      code: 0,
      stdout: JSON.stringify({ loggedIn: true, email: 'owner@example.com', subscriptionType: 'max' }),
      stderr: '',
    }));
    const probeAcp = vi.fn(async () => probeAnswer(['claude-opus']));
    const sub = makeSubscription('claude', 'claude-agent-acp');

    // Verify default (--claudeai), --console, and --sso flag mapping + BROWSER=true / NO_COLOR=1 + chunked URL parsing.
    for (const [methodId, expectedFlag] of [
      [undefined, '--claudeai'],
      ['console', '--console'],
      ['sso', '--sso'],
    ] as const) {
      const before = spawned.length;
      const startPromise = manager.start({
        subscription: sub,
        ...(methodId === undefined ? {} : { methodId }),
        env: { CLAUDE_CONFIG_DIR: '/tmp/claude-custom' },
        runProgram,
        probeAcp,
        signInCommand: 'claude auth login',
      });
      await vi.waitFor(() => expect(spawned.length).toBe(before + 1));
      const proc = spawned.at(-1)!;
      expect(proc.command).toBe('claude');
      expect(proc.args).toEqual(['auth', 'login', expectedFlag]);
      expect(proc.env).toEqual({ CLAUDE_CONFIG_DIR: '/tmp/claude-custom', BROWSER: 'true', NO_COLOR: '1' });

      // Split URL across two chunks to verify line buffering never truncates URLs.
      const splitAt = CLAUDE_LOGIN_OUTPUT.indexOf('&response_type=');
      proc.stdout.write(CLAUDE_LOGIN_OUTPUT.slice(0, splitAt));
      proc.stdout.write(CLAUDE_LOGIN_OUTPUT.slice(splitAt));

      const started = await startPromise;
      expect(started).toMatchObject({
        status: 'waiting',
        flow: {
          phase: 'waiting',
          interaction: {
            kind: 'browser_code',
            url: expect.stringMatching(/^https:\/\/claude\.ai\/oauth\/authorize\?code=true/),
            secretInput: true,
          },
        },
      });
      expect(started.flow?.interaction?.kind === 'browser_code' && started.flow.interaction.url).not.toContain('\x1b');

      const submitPromise = manager.submit('claude', 'one-time-code-xyz');
      await vi.waitFor(() => expect(proc.stdinText()).toBe('one-time-code-xyz\n'));
      proc.finish(0);

      const verified = await submitPromise;
      expect(verified).toMatchObject({
        status: 'signed_in',
        flow: { phase: 'succeeded' },
        message: 'Signed in to Claude Code (owner@example.com (max)).',
      });
    }

    expect(runProgram).toHaveBeenCalledWith('claude', ['auth', 'status'], 10_000, { CLAUDE_CONFIG_DIR: '/tmp/claude-custom' });
    expect(probeAcp).toHaveBeenCalledTimes(3);

    // Logout honors ctx.env and ignores "not logged in".
    runProgram.mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'Not logged in' });
    await manager.logout({ subscription: sub, env: { CLAUDE_CONFIG_DIR: '/tmp/claude-custom' }, runProgram, probeAcp, signInCommand: null });
    expect(runProgram).toHaveBeenLastCalledWith('claude', ['auth', 'logout'], 15_000, { CLAUDE_CONFIG_DIR: '/tmp/claude-custom' });

    await manager.close();
  });

  test('AgyAuthDriver drives agy acp --login, maps SUBSCRIPTION_REQUIRED, and logs out via configured command', async () => {
    const { spawnAuth, spawned } = createFakeSpawner();
    const manager = new AuthFlowManager({ spawnAuth, now: () => 2_000 });
    const runProgram = vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }));
    const probeAcp = vi.fn(async () => probeAnswer(['gemini-2.5-pro']));
    const sub = makeSubscription('agy', '/opt/bin/agy');

    // Happy path with pasted full callback URL.
    const startPromise = manager.start({ subscription: sub, env: { HOME: '/tmp/agy-home' }, runProgram, probeAcp, signInCommand: 'agy acp --login' });
    await vi.waitFor(() => expect(spawned).toHaveLength(1));
    expect(spawned[0]!.command).toBe('/opt/bin/agy');
    expect(spawned[0]!.args).toEqual(['acp', '--login']);
    expect(spawned[0]!.env).toEqual({ HOME: '/tmp/agy-home', BROWSER: 'true', NO_COLOR: '1' });
    spawned[0]!.stdout.write(AGY_LOGIN_OUTPUT);

    const started = await startPromise;
    expect(started).toMatchObject({
      status: 'waiting',
      flow: {
        phase: 'waiting',
        interaction: {
          kind: 'browser_code',
          url: expect.stringMatching(/^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?/),
          secretInput: true,
        },
      },
    });

    const submitPromise = manager.submit('agy', 'https://antigravity.google/oauth-callback?code=4/0Asecret');
    await vi.waitFor(() => expect(spawned[0]!.stdinText()).toBe('https://antigravity.google/oauth-callback?code=4/0Asecret\n'));
    spawned[0]!.finish(0);
    expect(await submitPromise).toMatchObject({ status: 'signed_in', flow: { phase: 'succeeded' } });

    // SUBSCRIPTION_REQUIRED from ACP probe maps to actionable message.
    probeAcp.mockRejectedValueOnce(new Error('RPC error: SUBSCRIPTION_REQUIRED (no active plan)'));
    const start2 = manager.start({ subscription: sub, env: {}, runProgram, probeAcp, signInCommand: null });
    await vi.waitFor(() => expect(spawned).toHaveLength(2));
    spawned[1]!.stdout.write(AGY_LOGIN_OUTPUT);
    await start2;
    const submit2 = manager.submit('agy', '4/0Avalidcode');
    await vi.waitFor(() => expect(spawned[1]!.stdinText()).toBe('4/0Avalidcode\n'));
    spawned[1]!.finish(0);
    expect(await submit2).toMatchObject({
      status: 'failed',
      message: 'Google account signed in, but no active Antigravity subscription was found.',
    });

    // Logout runs `<command> logout`.
    await manager.logout({ subscription: sub, env: { HOME: '/tmp/agy-home' }, runProgram, probeAcp, signInCommand: null });
    expect(runProgram).toHaveBeenLastCalledWith('/opt/bin/agy', ['logout'], 15_000, { HOME: '/tmp/agy-home' });

    // A non-zero `agy logout` (headless keyring error) still counts when the tool probes as signed out.
    const keyringFail = vi.fn(async () => ({ code: 1, stdout: '', stderr: 'org.freedesktop.secrets was not provided' }));
    const signedOut = { ...probeAnswer([]), signedIn: false };
    await manager.logout({ subscription: sub, env: {}, runProgram: keyringFail, probeAcp: vi.fn(async () => signedOut), signInCommand: null });
    await expect(manager.logout({ subscription: sub, env: {}, runProgram: keyringFail, probeAcp: vi.fn(async () => ({ ...signedOut, signedIn: true })), signInCommand: null })).rejects.toThrow(/logout failed/);

    await manager.close();
  });

  test('CodexAuthDriver parses device-auth verbatim output, maps 403/404 hint, and syncs OPENAI_API_KEY via stdin', async () => {
    const { spawnAuth, spawned } = createFakeSpawner();
    const manager = new AuthFlowManager({ spawnAuth, now: () => 10_000 });
    const runProgram = vi.fn(async () => ({ code: 0, stdout: 'Logged in using API key\n', stderr: '' }));
    const probeAcp = vi.fn(async () => probeAnswer(['gpt-5']));
    const sub = makeSubscription('codex', 'codex-acp');

    // 1. Verbatim device-auth happy path.
    const startPromise = manager.start({ subscription: sub, env: { CODEX_HOME: '/tmp/codex' }, runProgram, probeAcp, signInCommand: 'codex login --device-auth' });
    await vi.waitFor(() => expect(spawned).toHaveLength(1));
    expect(spawned[0]!.command).toBe('codex');
    expect(spawned[0]!.args).toEqual(['login', '--device-auth']);
    expect(spawned[0]!.env).toEqual({ CODEX_HOME: '/tmp/codex', NO_COLOR: '1' });
    spawned[0]!.stdout.write(CODEX_DEVICE_OUTPUT);

    const started = await startPromise;
    expect(started).toMatchObject({
      status: 'waiting',
      flow: {
        phase: 'waiting',
        interaction: {
          kind: 'device_code',
          url: 'https://auth.openai.com/codex/device',
          code: 'ZDT6-0MOOX',
          prompt: expect.stringContaining('ChatGPT Settings → Security'),
          expiresAt: 10_000 + 900_000,
        },
      },
    });

    // Process polls until user approves and exits 0 -> verifying -> succeeded.
    spawned[0]!.finish(0);
    await vi.waitFor(() => expect(manager.get('codex')?.phase).toBe('succeeded'));
    expect(probeAcp).toHaveBeenCalledTimes(1);

    // 2. 403/404 device code disabled maps to actionable ChatGPT security settings hint.
    const start403 = manager.start({ subscription: sub, env: {}, runProgram, probeAcp, signInCommand: null });
    await vi.waitFor(() => expect(spawned).toHaveLength(2));
    spawned[1]!.stderr.write('Error: HTTP 403 Forbidden: device code login is not enabled for this workspace\n');
    spawned[1]!.finish(1);
    expect(await start403).toMatchObject({
      status: 'failed',
      message: expect.stringContaining('Enable "Device code login for Codex" in ChatGPT Security Settings'),
    });

    // 3. Secret sync: OPENAI_API_KEY pipes to `codex login --with-api-key`, never leaks key on failure, and clears via `codex logout`.
    await manager.onSecretSet({ subscription: sub, env: { CODEX_HOME: '/tmp/codex' }, runProgram, probeAcp, signInCommand: null }, 'OPENAI_API_KEY', 'sk-proj-supersecretkey12345');
    expect(runProgram).toHaveBeenLastCalledWith('codex', ['login', '--with-api-key'], 15_000, { CODEX_HOME: '/tmp/codex' }, 'sk-proj-supersecretkey12345\n');

    runProgram.mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'invalid key sk-proj-supersecretkey12345 rejected' });
    await expect(
      manager.onSecretSet({ subscription: sub, env: {}, runProgram, probeAcp, signInCommand: null }, 'OPENAI_API_KEY', 'sk-proj-supersecretkey12345'),
    ).rejects.toThrow(/\[REDACTED\]/);
    await expect(
      manager.onSecretSet({ subscription: sub, env: {}, runProgram, probeAcp, signInCommand: null }, 'OPENAI_API_KEY', 'custom-non-sk-secret-value'),
    ).resolves.toBeUndefined();

    await manager.onSecretCleared({ subscription: sub, env: { CODEX_HOME: '/tmp/codex' }, runProgram, probeAcp, signInCommand: null }, 'OPENAI_API_KEY');
    expect(runProgram).toHaveBeenLastCalledWith('codex', ['logout'], 15_000, { CODEX_HOME: '/tmp/codex' });

    // Unrelated env keys do not trigger codex CLI sync.
    runProgram.mockClear();
    await manager.onSecretSet({ subscription: sub, env: {}, runProgram, probeAcp, signInCommand: null }, 'OTHER_KEY', 'val');
    await manager.onSecretCleared({ subscription: sub, env: {}, runProgram, probeAcp, signInCommand: null }, 'OTHER_KEY');
    expect(runProgram).not.toHaveBeenCalled();

    await manager.close();
  });

  test('disallowed or non-HTTPS URLs immediately fail before waiting, secrets/codes are redacted, and cancel/timeout kills process groups', async () => {
    // 1. Disallowed HTTPS host and non-HTTPS http:// URL immediately fail before entering waiting and kill the process.
    const { spawnAuth, spawned } = createFakeSpawner();
    const manager = new AuthFlowManager({ spawnAuth, now: () => 1_000 });
    const runProgram = vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }));
    const probeAcp = vi.fn(async () => probeAnswer(['m']));

    for (const [providerKey, badUrl] of [
      ['claude', 'https://evil-claude.example/oauth/authorize?client_id=1'],
      ['claude', 'http://claude.ai/oauth/authorize?client_id=1'],
      ['agy', 'https://evil.example/o/oauth2/auth'],
      ['codex', 'http://auth.openai.com/codex/device'],
    ] as const) {
      const before = spawned.length;
      const startPromise = manager.start({ subscription: makeSubscription(providerKey), env: {}, runProgram, probeAcp, signInCommand: null });
      await vi.waitFor(() => expect(spawned.length).toBe(before + 1));
      const proc = spawned.at(-1)!;
      proc.stdout.write(`Open: ${badUrl}\n`);
      const result = await startPromise;
      expect(result.status).toBe('failed');
      expect(result.flow?.phase).toBe('failed');
      expect(result.flow?.interaction).toBeNull();
      await vi.waitFor(() => expect(proc.signals).toContain('SIGTERM'));
    }

    // 2. Pasted arbitrary code and API keys echoed in stderr with ANSI escapes never appear in AuthFlow messages.
    const beforeClaude = spawned.length;
    const startClaude = manager.start({ subscription: makeSubscription('claude'), env: {}, runProgram, probeAcp, signInCommand: null });
    await vi.waitFor(() => expect(spawned.length).toBe(beforeClaude + 1));
    const claudeProc = spawned.at(-1)!;
    claudeProc.stdout.write(CLAUDE_LOGIN_OUTPUT);
    await startClaude;

    const secretCode = 'pasted-opaque-code-987654';
    const submitFailed = manager.submit('claude', secretCode);
    await vi.waitFor(() => expect(claudeProc.stdinText()).toBe(`${secretCode}\n`));
    claudeProc.stderr.write(`\x1b[31mError: invalid code ${secretCode} with Bearer tok_live_abc and sk-ant-api03-1234567890\x1b[0m\n`);
    claudeProc.finish(1);

    const failed = await submitFailed;
    expect(failed.status).toBe('failed');
    expect(failed.message).not.toContain('\x1b');
    expect(failed.message).not.toContain(secretCode);
    expect(failed.message).not.toContain('tok_live_abc');
    expect(failed.message).not.toContain('sk-ant-api03-1234567890');
    expect(failed.message).toContain('[REDACTED]');

    // 3. Cancel tears down the running process group; timeout escalates SIGTERM -> SIGKILL when process ignores SIGTERM.
    const stubborn = createFakeSpawner({ ignoreTerm: true });
    const timeoutManager = new AuthFlowManager({
      drivers: new Map<string, AuthDriver>([
        ['claude', new ClaudeAuthDriver()],
        ['agy', new AgyAuthDriver()],
        ['codex', new CodexAuthDriver(() => 1_000)],
      ]),
      spawnAuth: stubborn.spawnAuth,
      now: () => 1_000,
      codeFlowTtlMs: 25,
      killGraceMs: 15,
    });
    const startTimeout = timeoutManager.start({ subscription: makeSubscription('agy'), env: {}, runProgram, probeAcp, signInCommand: null });
    await vi.waitFor(() => expect(stubborn.spawned).toHaveLength(1));
    stubborn.spawned[0]!.stdout.write(AGY_LOGIN_OUTPUT);
    await startTimeout;

    await vi.waitFor(() => expect(timeoutManager.get('agy')?.phase).toBe('failed'));
    await vi.waitFor(() => expect(stubborn.spawned[0]!.signals).toEqual(['SIGTERM', 'SIGKILL']));

    // Cancel on an active Codex device flow sends SIGTERM.
    const beforeCancel = spawned.length;
    const startCancel = manager.start({ subscription: makeSubscription('codex'), env: {}, runProgram, probeAcp, signInCommand: null });
    await vi.waitFor(() => expect(spawned.length).toBe(beforeCancel + 1));
    const codexProc = spawned.at(-1)!;
    codexProc.stdout.write(CODEX_DEVICE_OUTPUT);
    await startCancel;
    expect((await manager.cancel('codex')).status).toBe('cancelled');
    expect(codexProc.signals).toEqual(['SIGTERM']);

    await Promise.all([manager.close(), timeoutManager.close()]);
  });

  // Verbatim from GitHub Copilot CLI 1.0.129 (`NO_COLOR=1 copilot login --device-code`, stdout piped).
  const COPILOT_DEVICE_OUTPUT = 'To authenticate, visit https://github.com/login/device and enter code 366C-68C3\nWaiting for authorization...\n';

  test('CopilotAuthDriver runs copilot login --device-code, shows the GitHub code, refuses a foreign link, and defers to ACP sign-in without the binary', async () => {
    const { spawnAuth, spawned } = createFakeSpawner();
    const copilotOnPath = (installed: boolean) => new Map([['copilot', new CopilotAuthDriver(() => 10_000, () => (installed ? '/tools/bin/copilot' : null))]]);
    const manager = new AuthFlowManager({ spawnAuth, now: () => 10_000, drivers: copilotOnPath(true) });
    const runProgram = vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }));
    const probeAcp = vi.fn(async () => probeAnswer(['gpt-5']));
    const sub = makeSubscription('copilot');

    const started = manager.start({ subscription: sub, env: {}, runProgram, probeAcp, signInCommand: null });
    await vi.waitFor(() => expect(spawned).toHaveLength(1));
    expect(spawned[0]!.command).toBe('copilot');
    expect(spawned[0]!.args).toEqual(['login', '--device-code']);
    spawned[0]!.stdout.write(COPILOT_DEVICE_OUTPUT);
    expect(await started).toMatchObject({
      status: 'waiting',
      flow: { phase: 'waiting', interaction: { kind: 'device_code', url: 'https://github.com/login/device', code: '366C-68C3' } },
    });
    spawned[0]!.finish(0);
    await vi.waitFor(() => expect(manager.get('copilot')?.phase).toBe('succeeded'));

    const refused = manager.start({ subscription: sub, env: {}, runProgram, probeAcp, signInCommand: null });
    await vi.waitFor(() => expect(spawned).toHaveLength(2));
    spawned[1]!.stdout.write('Visit https://evil.example.com/device code ABCD-1234\n');
    expect(await refused).toMatchObject({ status: 'failed', message: expect.stringContaining('untrusted') });

    // a host that runs Copilot through npx has no `copilot` binary: the safe command is offered, nothing is spawned
    const npxHost = new AuthFlowManager({ spawnAuth, now: () => 10_000, drivers: copilotOnPath(false) });
    expect(await npxHost.start({ subscription: sub, env: {}, runProgram, probeAcp, signInCommand: 'gh auth login' })).toMatchObject({ status: 'command_required', command: 'gh auth login' });
    expect(spawned).toHaveLength(2);
    await Promise.all([manager.close(), npxHost.close()]);
  });
});

describe('updater', () => {
  function adapterHome() {
    const homeDir = mkdtempSync(join(tmpdir(), 'relay-adapter-'));
    onTestFinished(() => rmSync(homeDir, { recursive: true, force: true }));
    const toolsDir = join(homeDir, '.relay', 'tools');
    const bin = join(toolsDir, 'bin');
    const imageBin = join(homeDir, 'opt', 'relay-tools', 'node', 'bin');
    mkdirSync(imageBin, { recursive: true });
    writeFileSync(join(imageBin, 'claude-agent-acp'), '#!/bin/sh\n', { mode: 0o555 });
    const tools = fakeTools({ homeDir, toolsDir, pathEnv: [bin, imageBin].join(delimiter) });
    tools.run.mockImplementation(async () => {
      // Simulate npm creating bin, requiring the updater to create the prefix first.
      if (!existsSync(bin)) mkdirSync(bin);
      writeFileSync(join(bin, 'claude-agent-acp'), '#!/bin/sh\n', { mode: 0o755 });
      return { code: 0, stdout: '' };
    });
    return { tools, bin, imageBin };
  }

  /** A service over a fresh store with an npm connector `oc` (pinned to 1.0.0), a uvx one `py` and the built-in `agy`. */
  function updating(tools = fakeTools()) {
    const store = controlStore({ now: 1_000 });
    const service = new SubscriptionService(store, fakeEngines([]), tools);
    service.add({ op: 'add', id: 'oc', providerKey: 'acp', label: 'OpenCode', launch: { command: 'npx', args: ['-y', 'opencode-ai@1.0.0', 'acp'], env: {} } });
    service.add({ op: 'add', id: 'py', providerKey: 'acp', label: 'Fast Agent', launch: { command: 'uvx', args: ['fast-agent-acp'], env: {} } });
    service.add({ op: 'add', providerKey: 'agy', label: 'Antigravity' });
    service.add({ op: 'add', id: 'own', providerKey: 'acp', label: 'Own', launch: { command: '/opt/own/agent', args: [], env: {} } });
    return { store, service, tools };
  }

  test('updates check the ACP Registry first, then npm or PyPI, and a CLI its own --version', async () => {
    const fetched: string[] = [];
    const tools = fakeTools({
      fetchJson: async (url) => {
        fetched.push(url);
        if (url.includes('agentclientprotocol')) return { agents: [{ id: 'agy', version: '2.0.0' }, { id: 'oc', name: 'OpenCode', version: '1.4.0', distribution: { npx: { package: 'opencode-ai@1.4.0' } } }] };
        if (url.includes('pypi')) return { info: { version: '0.3.0' } };
        if (url.includes('npmjs')) return { version: '0.9.0' };
        throw new Error('offline');
      },
    });
    tools.run.mockResolvedValue({ code: 0, stdout: 'agy 1.9.0\n' });
    const { store, service } = updating(tools);
    service.add({ op: 'add', id: 'gem', providerKey: 'acp', label: 'Gemini', launch: { command: 'npx', args: ['-y', '@google/gemini-cli@0.8.0', '--experimental-acp'], env: {} } });

    const version = (id: string) => store.subscriptions.get(id)!.version;
    const failure = { bad: true, text: 'Update failed', undo: null };
    store.subscriptions.recordVersion('agy', { ...version('agy'), note: failure });
    await service.checkUpdates();

    expect(version('oc')).toMatchObject({ current: '1.0.0', available: '1.4.0', packageName: 'opencode-ai', updateKind: 'npm' });
    expect(version('py')).toMatchObject({ current: null, available: '0.3.0', packageName: 'fast-agent-acp', updateKind: 'uvx' });
    expect(version('agy')).toMatchObject({ current: '1.9.0', available: '2.0.0', updateKind: 'cli', note: failure });
    expect(version('own')).toMatchObject({ available: null, updateKind: 'own' });
    expect(version('gem')).toMatchObject({ current: '0.8.0', available: '0.9.0', packageName: '@google/gemini-cli', updateKind: 'npm' });
    expect(fetched.sort()).toEqual(['https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json', 'https://pypi.org/pypi/fast-agent-acp/json', 'https://registry.npmjs.org/@google%2Fgemini-cli/latest']);

    tools.run.mockResolvedValue({ code: 0, stdout: 'agy 2.0.0\n' });
    await service.checkUpdates('agy');
    expect(version('agy')).toMatchObject({ current: '2.0.0', available: null, note: null });
  });

  test('an offline check keeps the update failure for a pinned package', async () => {
    const { store, service } = updating();
    const failure = { bad: true, text: 'Update failed', undo: null };
    store.subscriptions.recordVersion('oc', { ...store.subscriptions.get('oc')!.version, note: failure });

    await service.checkUpdates('oc');

    expect(store.subscriptions.get('oc')!.version).toMatchObject({ current: '1.0.0', available: null, note: failure });
  });

  test('a probe checks for updates at once, an installed built-in adapter against its npm package', async () => {
    const fetched: string[] = [];
    const tools = fakeTools({
      fetchJson: async (url) => {
        fetched.push(url);
        if (url.includes('claude-agent-acp')) return { version: '0.115.1' };
        if (url.includes('codex-acp')) return { version: '0.9.0' };
        throw new Error('offline');
      },
    });
    tools.probe.mockResolvedValue(probeAnswer(['opus'], { agentVersion: '0.115.0' }));
    const { store, service } = updating(tools);
    service.add({ op: 'add', id: 'cl', providerKey: 'claude', label: 'Claude', launch: { command: 'claude-agent-acp', args: [], env: {} } });
    service.add({ op: 'add', id: 'cx', providerKey: 'codex', label: 'Codex', launch: { command: 'codex-acp', args: [], env: {} } });
    service.add({ op: 'add', id: 'pinned', providerKey: 'codex', label: 'Pinned', launch: { command: '/usr/local/bin/codex-acp', args: [], env: {} } });

    await service.probe('cl', true);
    expect(store.subscriptions.get('cl')!.version).toMatchObject({ current: '0.115.0', available: '0.115.1', packageName: '@agentclientprotocol/claude-agent-acp', updateKind: 'cli' });

    await service.probe('cx', true);
    expect(store.subscriptions.get('cx')!.version).toMatchObject({ current: '0.115.0', available: null, packageName: '@agentclientprotocol/codex-acp', updateKind: 'cli' });
    expect(fetched).toContain('https://registry.npmjs.org/@agentclientprotocol%2Fcodex-acp/latest');

    await service.probe('pinned', true);
    expect(store.subscriptions.get('pinned')!.version).toMatchObject({ available: null, packageName: null, updateKind: 'own' });
    const pinned = store.subscriptions.get('pinned');
    tools.run.mockClear();
    await expect(service.update('pinned', '0.9.0')).rejects.toThrow('update it yourself');
    expect(store.subscriptions.get('pinned')).toEqual(pinned);
    expect(tools.run).not.toHaveBeenCalled();
  });

  test('Copilot\'s CLI is updated in place only where Relay installed it (its tools prefix); any other copy is the owner\'s, so Update never hits an unsupported command', async () => {
    const root = mkdtempSync(join(tmpdir(), 'relay-copilot-'));
    try {
      const toolsDir = join(root, 'tools');
      const otherBin = join(root, 'homebrew-bin');
      for (const dir of [join(toolsDir, 'bin'), otherBin]) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'copilot'), '#!/bin/sh\n', { mode: 0o755 });
      }
      const setup = (pathEnv: string) => {
        const tools = fakeTools({ toolsDir, pathEnv, fetchJson: async () => ({ version: '1.0.5' }) });
        tools.run.mockResolvedValue({ code: 0, stdout: 'GitHub Copilot CLI 1.0.2\n', stderr: '' });
        tools.probe.mockResolvedValue(probeAnswer(['gpt'], { agentVersion: '1.0.2' }));
        const { store, service } = updating(tools);
        service.add({ op: 'add', id: 'cp', providerKey: 'copilot', label: 'Copilot', launch: { command: 'copilot', args: ['--acp'], env: {} } });
        return { tools, store, service };
      };

      // Relay's tools/bin leads PATH: the update lands in that prefix, where the probed program lives
      const managed = setup([join(toolsDir, 'bin'), otherBin].join(delimiter));
      await managed.service.checkUpdates('cp');
      expect(managed.store.subscriptions.get('cp')!.version).toMatchObject({ current: '1.0.2', available: '1.0.5', packageName: 'copilot', updateKind: 'cli' });
      managed.tools.run.mockClear();
      managed.tools.probe.mockResolvedValueOnce(probeAnswer(['gpt'], { agentVersion: '1.0.5' }));
      await managed.service.update('cp', '1.0.5');
      expect(managed.tools.run.mock.calls).toEqual([['npm', npmToolInstallArgs(toolsDir, [`${COPILOT_PACKAGE}@1.0.5`]), 120_000]]);
      expect(managed.store.subscriptions.get('cp')!.version).toMatchObject({ current: '1.0.5', note: { bad: false, undo: '1.0.2' } });

      // a copy ahead of Relay's on PATH (Homebrew), or none in it, would shadow an install into the prefix: the owner's
      for (const pathEnv of [otherBin, '']) {
        const unmanaged = setup(pathEnv);
        await unmanaged.service.checkUpdates('cp');
        expect(unmanaged.store.subscriptions.get('cp')!.version).toMatchObject({ available: null, packageName: null, updateKind: 'own' });
        await expect(unmanaged.service.update('cp', '1.0.5')).rejects.toThrow('update it yourself');
        expect(unmanaged.tools.run).not.toHaveBeenCalled();
      }

      // a path-pinned program bypasses PATH entirely
      const pinned = setup([join(toolsDir, 'bin')].join(delimiter));
      pinned.service.add({ op: 'add', id: 'cp-pinned', providerKey: 'copilot', label: 'Pinned Copilot', launch: { command: '/opt/bin/copilot', args: ['--acp'], env: {} } });
      await pinned.service.checkUpdates('cp-pinned');
      expect(pinned.store.subscriptions.get('cp-pinned')!.version).toMatchObject({ available: null, packageName: null, updateKind: 'own' });
      await expect(pinned.service.update('cp-pinned', '1.0.5')).rejects.toThrow('update it yourself');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a package update switches the launch only after the candidate version answered over ACP, and can be undone the same way', async () => {
    const { store, service, tools } = updating();
    const launchOf = () => store.subscriptions.get('oc')!.launch.args;

    tools.probe.mockRejectedValueOnce(new Error('npx: exited (1) before it answered over ACP'));
    await service.update('oc', '1.5.0');
    expect(launchOf()).toEqual(['-y', 'opencode-ai@1.0.0', 'acp']);
    expect(store.subscriptions.get('oc')).toMatchObject({ status: 'ready', version: { trying: null, note: { bad: true, undo: null, text: expect.stringContaining('Nothing was changed') } } });

    tools.probe.mockResolvedValueOnce(probeAnswer(['big-pickle'], { agentVersion: '1.5.0' }));
    await service.update('oc', '1.5.0');
    expect(tools.probe).toHaveBeenLastCalledWith({ command: 'npx', args: ['-y', 'opencode-ai@1.5.0', 'acp'], env: {} }, expect.anything());
    expect(store.subscriptions.get('oc')).toMatchObject({
      status: 'ready', launch: { args: ['-y', 'opencode-ai@1.5.0', 'acp'] }, models: [{ id: 'big-pickle' }],
      version: { current: '1.5.0', trying: null, note: { bad: false, undo: '1.0.0' } },
    });

    await service.update('oc', store.subscriptions.get('oc')!.version.note!.undo!);
    expect(launchOf()).toEqual(['-y', 'opencode-ai@1.0.0', 'acp']);

    await service.update('py', '0.3.0');
    expect(store.subscriptions.get('py')!.launch.args).toEqual(['fast-agent-acp==0.3.0']);
  });

  test('an invalid version and an own binary are refused with nothing changed; a CLI runs only its static self-update, then is probed', async () => {
    const { store, service, tools } = updating();
    const before = store.subscriptions.list();

    await expect(service.update('oc', '1.0.0; rm -rf /')).rejects.toThrow('is not a version');
    await expect(service.update('own')).rejects.toThrow('update it yourself');
    expect(store.subscriptions.list()).toEqual(before);
    expect(tools.probe).not.toHaveBeenCalled();

    tools.probe.mockResolvedValueOnce(probeAnswer(['gemini'], { agentVersion: '2.0.0' }));
    await service.update('agy', '2.0.0');
    expect(tools.run.mock.calls).toEqual([['agy', ['update'], 120_000]]);
    expect(tools.probe).toHaveBeenCalledWith({ command: 'agy', args: ['acp'], env: {} }, expect.anything());
    expect(store.subscriptions.get('agy')).toMatchObject({ launch: { command: 'agy', args: ['acp'] }, version: { current: '2.0.0', updateKind: 'cli', note: { bad: false, undo: null } } });

    tools.run.mockResolvedValueOnce({ code: 1, stdout: '' });
    await service.update('agy');
    expect(store.subscriptions.get('agy')!.version.note).toMatchObject({ bad: true, text: expect.stringContaining('exited 1') });
  });

  test('a fresh managed install takes precedence over the read-only adapter and can be undone', async () => {
    const { tools } = adapterHome();
    tools.probe.mockResolvedValue(probeAnswer(['opus'], { agentVersion: '0.115.0' }));
    const { store, service } = updating(tools);
    service.add({ op: 'add', id: 'cl', providerKey: 'claude', label: 'Claude', launch: { command: 'claude-agent-acp', args: [], env: {} } });

    await service.probe('cl', true);
    expect(existsSync(tools.toolsDir)).toBe(false);
    tools.probe.mockResolvedValueOnce(probeAnswer(['opus'], { agentVersion: '0.117.1' }));
    await service.update('cl', '0.117.1');

    expect(tools.run.mock.calls).toEqual([['npm', npmToolInstallArgs(tools.toolsDir, [`${BUILT_IN_ADAPTER_PACKAGES['claude-agent-acp']}@0.117.1`]), 120_000]]);
    expect(tools.probe).toHaveBeenLastCalledWith({ command: 'claude-agent-acp', args: [], env: {} }, expect.anything());
    expect(store.subscriptions.get('cl')).toMatchObject({ launch: { command: 'claude-agent-acp' }, version: { current: '0.117.1', updateKind: 'cli', note: { bad: false, undo: '0.115.0' } } });

    await service.update('cl', store.subscriptions.get('cl')!.version.note!.undo!);
    expect(store.subscriptions.get('cl')!.version.current).toBe('0.115.0');

    // an adapter that reports no version keeps its last one: `npm --version` is npm's, never asked
    tools.probe.mockResolvedValueOnce(probeAnswer(['opus'], { agentVersion: null }));
    await service.update('cl', '0.118.0');
    expect(tools.run.mock.calls.every(([command, args]) => command === 'npm' && args[0] === 'install')).toBe(true);
    expect(store.subscriptions.get('cl')!.version).toMatchObject({ current: '0.115.0', note: { bad: false, undo: null } });

    // A partial version could reinstall a different patch release.
    tools.probe.mockResolvedValueOnce(probeAnswer(['opus'], { agentVersion: '0.115' }));
    await service.update('cl', 'latest');
    tools.probe.mockResolvedValueOnce(probeAnswer(['opus'], { agentVersion: '0.117.1' }));
    await service.update('cl', '0.117.1');
    expect(store.subscriptions.get('cl')!.version.note).toMatchObject({ bad: false, undo: null });
  });

  test('an adapter update is not reported as done while an older copy is what runs', async () => {
    const { tools, bin, imageBin } = adapterHome();
    tools.probe.mockResolvedValue(probeAnswer(['opus'], { agentVersion: '0.115.0' }));
    const { store, service } = updating(tools);
    service.add({ op: 'add', id: 'cl', providerKey: 'claude', label: 'Claude', launch: { command: 'claude-agent-acp', args: [], env: {} } });
    const noteAfterUpdate = async (id: string) => {
      await service.update(id, '0.117.1');
      return store.subscriptions.get(id)!.version.note;
    };

    expect(await noteAfterUpdate('cl')).toMatchObject({ bad: true, text: expect.stringContaining('answered as version 0.115.0, not 0.117.1') });
    // another copy first on PATH is refused even when the adapter reports no version
    const env = { PATH: [imageBin, bin].join(delimiter) };
    service.add({ op: 'add', id: 'shadowed', providerKey: 'claude', label: 'Shadowed', launch: { command: 'claude-agent-acp', args: [], env } });
    tools.probe.mockResolvedValue(probeAnswer(['opus'], { agentVersion: null }));
    expect(await noteAfterUpdate('shadowed')).toMatchObject({ bad: true, text: expect.stringContaining(`runs from ${join(imageBin, 'claude-agent-acp')}`) });
  });

  test('an update waits for a probe under way, a second update meanwhile is refused, and a check during it writes nothing over it', async () => {
    const release: (() => void)[] = [];
    const tools = fakeTools({ fetchJson: async () => ({ agents: [{ id: 'oc', version: '1.4.0', distribution: { npx: { package: 'opencode-ai@1.4.0' } } }] }) });
    const { store, service } = updating(tools);
    tools.probe.mockImplementationOnce(() => new Promise((resolve) => release.push(() => resolve(probeAnswer(['opus'])))));
    const probing = service.probe('oc', true);

    const first = service.update('oc', '1.5.0');
    await expect(service.update('oc', '1.6.0')).rejects.toThrow('already updating');
    const checking = service.checkUpdates('oc');
    await vi.waitFor(() => expect(release).toHaveLength(1));
    tools.probe.mockResolvedValueOnce(probeAnswer(['opus'], { agentVersion: '1.5.0' }));
    release[0]!();
    await Promise.all([probing, first, checking]);

    expect(tools.probe).toHaveBeenCalledTimes(2);
    expect(store.subscriptions.get('oc')).toMatchObject({
      status: 'ready', launch: { args: ['-y', 'opencode-ai@1.5.0', 'acp'] },
      version: { current: '1.5.0', trying: null, available: null, note: { bad: false, undo: '1.0.0' } },
    });
  });

  test('a self-update installs without the connector\'s decrypted secrets, which only the probe of the updated CLI receives', async () => {
    const { tools } = adapterHome();
    const store = controlStore({ now: 1_000 });
    const box = new SecretBox(Buffer.alloc(32, 7));
    const service = new SubscriptionService(store, fakeEngines([]), tools, () => 1_000, box);
    service.add({ op: 'add', id: 'cl', providerKey: 'claude', label: 'Claude', launch: { command: 'claude-agent-acp', args: [], env: { PLAIN: 'visible' } } });
    store.subscriptions.setSecret('cl', 'ANTHROPIC_API_KEY', box.seal('cl:ANTHROPIC_API_KEY', 'sk-ant-sentinel'));
    tools.probe.mockResolvedValue(probeAnswer(['opus'], { agentVersion: '0.117.1' }));

    await service.update('cl', '0.117.1');

    expect(JSON.stringify(tools.run.mock.calls)).not.toContain('sk-ant-sentinel');
    expect(tools.probe).toHaveBeenLastCalledWith({ command: 'claude-agent-acp', args: [], env: { PLAIN: 'visible', ANTHROPIC_API_KEY: 'sk-ant-sentinel' } }, expect.anything());
    expect(store.subscriptions.get('cl')!.version.note).toMatchObject({ bad: false });
  });

  test('a probe persists planTier onto auth.account while keeping existing email/label, and preserves account when planTier is absent', async () => {
    const { store, service, tools } = updating();
    store.subscriptions.setAccount('agy', { label: null, email: 'owner@example.test', plan: null });
    tools.probe.mockResolvedValueOnce(probeAnswer(['gemini'], { planTier: 'Ultra' }));
    await service.probe('agy', true);
    expect(store.subscriptions.get('agy')!.auth.account).toEqual({ label: null, email: 'owner@example.test', plan: 'Ultra' });

    tools.probe.mockResolvedValueOnce(probeAnswer(['gemini'], { planTier: null }));
    await service.probe('agy', true);
    expect(store.subscriptions.get('agy')!.auth.account).toEqual({ label: null, email: 'owner@example.test', plan: 'Ultra' });
  });
});
