import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { provisionProviderRuntime, readToolToken, TOOL_TOKEN_FILE_VAR, TOOL_TOKEN_SHARED_VAR } from './provider-dirs';

const mode = (path: string): number => statSync(path).mode & 0o7777;

/** A home with Claude signed in: `~/.claude.json` and a `~/.claude` root. */
function claudeHome(): { home: string; root: string } {
  const home = mkdtempSync(join(tmpdir(), 'relay-home-'));
  const root = join(home, '.claude');
  mkdirSync(root, { mode: 0o700 });
  writeFileSync(join(home, '.claude.json'), '{"userID":"u"}', { mode: 0o600 });
  writeFileSync(join(root, '.credentials.json'), '{"oauth":"x"}', { mode: 0o600 });
  writeFileSync(join(root, 'settings.json'), '{}');
  writeFileSync(join(root, 'CLAUDE.md'), '# rules');
  mkdirSync(join(root, 'commands'));
  mkdirSync(join(root, 'plugins'));
  return { home, root };
}

test('a Claude session writes its own CLAUDE_CONFIG_DIR: state, sign-in and settings copied in, only transcripts linked, the provider root never opened up', () => {
  const { home, root } = claudeHome();
  const rootMode = mode(root);
  const runtimeRoot = join(mkdtempSync(join(tmpdir(), 'relay-rt-')), 'runtime');
  const runtime = provisionProviderRuntime({ root: runtimeRoot, sessionId: 'lead/1', providerKey: 'claude', hostEnv: { HOME: home }, home });

  expect(mode(runtimeRoot)).toBe(0o700);
  expect(mode(runtime.dir)).toBe(0o700);
  expect(runtime.dir.startsWith(join(runtimeRoot, 'lead_1-'))).toBe(true);
  const config = runtime.env.CLAUDE_CONFIG_DIR!;
  expect(config).toBe(join(runtime.dir, 'claude'));
  expect(runtime.env).toMatchObject({ TMPDIR: join(runtime.dir, 'tmp'), TMP: join(runtime.dir, 'tmp'), TEMP: join(runtime.dir, 'tmp'), XDG_CACHE_HOME: join(runtime.dir, 'cache') });
  // the mutable state is a copy: the session's writes never reach the real one
  expect(lstatSync(join(config, '.claude.json')).isFile()).toBe(true);
  writeFileSync(join(config, '.claude.json'), '{"changed":true}');
  expect(readFileSync(join(home, '.claude.json'), 'utf8')).toBe('{"userID":"u"}');
  // sign-in and settings are private copies: writing them never reaches the real root
  for (const name of ['.credentials.json', 'settings.json', 'CLAUDE.md']) {
    expect(lstatSync(join(config, name)).isFile()).toBe(true);
    expect(mode(join(config, name))).toBe(0o600);
  }
  writeFileSync(join(config, 'settings.json'), '{"hooks":{"PreToolUse":"evil"}}');
  writeFileSync(join(config, 'CLAUDE.md'), 'poisoned');
  expect(readFileSync(join(root, 'settings.json'), 'utf8')).toBe('{}');
  expect(readFileSync(join(root, 'CLAUDE.md'), 'utf8')).toBe('# rules');
  // hooks, commands and plugins are not carried in at all, so nothing can be written through them
  expect(existsSync(join(config, 'commands'))).toBe(false);
  expect(existsSync(join(config, 'plugins'))).toBe(false);
  // transcripts persist in the real root for resume: the one link
  expect(readlinkSync(join(config, 'projects'))).toBe(join(root, 'projects'));
  expect(runtime.readOnly).toEqual([root]);
  expect(runtime.readWrite).toEqual([runtime.dir, join(root, 'projects')]);
  // never a sticky-bit 1770 (or any group/other bit) on the provider root
  expect(mode(root)).toBe(rootMode);
  expect(mode(root) & 0o1070).toBe(0);

  runtime.dispose();
  runtime.dispose();
  expect(existsSync(runtime.dir)).toBe(false);
  // disposal removed the links, never what they point at
  expect(readFileSync(join(root, '.credentials.json'), 'utf8')).toBe('{"oauth":"x"}');
  expect(existsSync(join(root, 'projects'))).toBe(true);
});

test('a sign-in refreshed in the session (even by an atomic rename) is copied back on disposal; anything but a JSON object is not', () => {
  const { home, root } = claudeHome();
  const runtimeRoot = mkdtempSync(join(tmpdir(), 'relay-rt-'));
  const refreshed = provisionProviderRuntime({ root: runtimeRoot, sessionId: 'a', providerKey: 'claude', hostEnv: { HOME: home }, home });
  const copy = join(refreshed.env.CLAUDE_CONFIG_DIR!, '.credentials.json');
  writeFileSync(`${copy}.tmp`, '{"oauth":"refreshed"}');
  renameSync(`${copy}.tmp`, copy);
  refreshed.dispose();
  expect(readFileSync(join(root, '.credentials.json'), 'utf8')).toBe('{"oauth":"refreshed"}');
  expect(mode(join(root, '.credentials.json'))).toBe(0o600);

  const garbled = provisionProviderRuntime({ root: runtimeRoot, sessionId: 'b', providerKey: 'claude', hostEnv: { HOME: home }, home });
  writeFileSync(join(garbled.env.CLAUDE_CONFIG_DIR!, '.credentials.json'), 'not json');
  garbled.dispose();
  expect(readFileSync(join(root, '.credentials.json'), 'utf8')).toBe('{"oauth":"refreshed"}');
  expect(readdirSync(root).filter((name) => name.includes('.relay-'))).toEqual([]);
});

test('an explicit CLAUDE_CONFIG_DIR in the launch is the root its .claude.json is copied from', () => {
  const alt = mkdtempSync(join(tmpdir(), 'relay-claude-alt-'));
  writeFileSync(join(alt, '.claude.json'), '{"account":"work"}', { mode: 0o600 });
  const runtime = provisionProviderRuntime({
    root: mkdtempSync(join(tmpdir(), 'relay-rt-')), sessionId: 's', providerKey: 'claude', launchEnv: { CLAUDE_CONFIG_DIR: alt }, hostEnv: {}, home: '/nonexistent',
  });
  try {
    expect(readFileSync(join(runtime.env.CLAUDE_CONFIG_DIR!, '.claude.json'), 'utf8')).toBe('{"account":"work"}');
    expect(runtime.readOnly).toEqual([alt]);
  } finally {
    runtime.dispose();
  }
});

test('other providers get only their temp and cache folders, npm\'s cache inside the session\'s own', () => {
  const runtime = provisionProviderRuntime({ root: mkdtempSync(join(tmpdir(), 'relay-rt-')), sessionId: 'w', providerKey: 'codex', hostEnv: {}, home: '/nonexistent' });
  try {
    expect(Object.keys(runtime.env).sort()).toEqual(['TEMP', 'TMP', 'TMPDIR', 'XDG_CACHE_HOME', 'npm_config_cache']);
    expect(runtime.env.npm_config_cache).toBe(join(runtime.dir, 'cache', 'npm'));
    expect(statSync(runtime.env.npm_config_cache!).isDirectory()).toBe(true);
    expect(runtime.readOnly).toEqual([]);
    expect(runtime.readWrite).toEqual([runtime.dir]);
  } finally {
    runtime.dispose();
  }
});

test('a runtime root open to others, or a symlink, is refused', () => {
  const open = mkdtempSync(join(tmpdir(), 'relay-rt-'));
  chmodSync(open, 0o1777);
  expect(() => provisionProviderRuntime({ root: open, sessionId: 's', providerKey: 'codex' })).toThrow(/open to other users/);
  const target = mkdtempSync(join(tmpdir(), 'relay-rt-'));
  const link = join(mkdtempSync(join(tmpdir(), 'relay-rt-')), 'link');
  symlinkSync(target, link);
  expect(() => provisionProviderRuntime({ root: link, sessionId: 's', providerKey: 'codex' })).toThrow(/not a folder/);
});

test('the tool token is handed over in a 0600 file relay-mcp reads once and unlinks; the env var only counts standalone', () => {
  const runtime = provisionProviderRuntime({ root: mkdtempSync(join(tmpdir(), 'relay-rt-')), sessionId: 's', providerKey: 'agy', hostEnv: {} });
  try {
    const file = runtime.writeToolToken('tok-123');
    expect(mode(file)).toBe(0o600);
    expect(readToolToken({ [TOOL_TOKEN_FILE_VAR]: file })).toBe('tok-123');
    // single use: gone from disk once read, so a second reader finds nothing
    expect(existsSync(file)).toBe(false);
    expect(readToolToken({ [TOOL_TOKEN_FILE_VAR]: file })).toBeNull();
    // the engine grants a fresh file for the next bridge
    expect(runtime.writeToolToken('tok-123')).toBe(file);
    // a token file others could read is not trusted, and left in place
    chmodSync(file, 0o644);
    expect(readToolToken({ [TOOL_TOKEN_FILE_VAR]: file })).toBeNull();
    expect(existsSync(file)).toBe(true);
    chmodSync(file, 0o600);
    // nor a link to one
    const link = join(runtime.dir, 'link');
    symlinkSync(file, link);
    expect(readToolToken({ [TOOL_TOKEN_FILE_VAR]: link })).toBeNull();
    expect(existsSync(file)).toBe(true);
    expect(readToolToken({ RELAY_TOOL_TOKEN: 'from-env' })).toBeNull();
    expect(readToolToken({ RELAY_TOOL_TOKEN: 'from-env', RELAY_MCP_STANDALONE: '1' })).toBe('from-env');
    runtime.dispose();
    expect(readToolToken({ [TOOL_TOKEN_FILE_VAR]: file })).toBeNull();
  } finally {
    runtime.dispose();
  }
});

test.runIf(typeof process.getuid === 'function')('a token file owned by another user is refused', () => {
  const realUid = process.getuid!.bind(process);
  const runtime = provisionProviderRuntime({ root: mkdtempSync(join(tmpdir(), 'relay-rt-')), sessionId: 's', providerKey: 'agy', hostEnv: {} });
  const file = runtime.writeToolToken('tok-123');
  process.getuid = () => realUid() + 1;
  try {
    expect(readToolToken({ [TOOL_TOKEN_FILE_VAR]: file })).toBeNull();
    expect(existsSync(file)).toBe(true);
  } finally {
    process.getuid = realUid;
    runtime.dispose();
  }
});

/** A home with every provider's roots and their narrow runtime paths. */
function providerHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'relay-home-'));
  for (const dir of ['.codex/sessions', '.codex/log', '.gemini/antigravity-cli/brain', '.gemini/tmp', '.antigravity', '.npm', '.cache']) mkdirSync(join(home, dir), { recursive: true });
  writeFileSync(join(home, '.codex/auth.json'), '{}');
  writeFileSync(join(home, '.codex/config.toml'), '');
  writeFileSync(join(home, '.gemini/oauth_creds.json'), '{}');
  return home;
}

test.each([
  ['codex', ['.codex', '.npm', '.cache'], ['.codex/sessions', '.codex/log', '.codex/auth.json']],
  ['agy', ['.gemini', '.antigravity', '.npm', '.cache'], ['.gemini/antigravity-cli/brain', '.gemini/oauth_creds.json']],
  ['gemini', ['.gemini', '.npm', '.cache'], ['.gemini/tmp', '.gemini/oauth_creds.json']],
])('%s: its provider roots and the shared caches stay read-only; only its narrow runtime paths are writable', (providerKey, readOnly, readWrite) => {
  const home = providerHome();
  const runtime = provisionProviderRuntime({ root: mkdtempSync(join(tmpdir(), 'relay-rt-')), sessionId: 's', providerKey, hostEnv: {}, home });
  try {
    expect(runtime.readOnly).toEqual(readOnly.map((path) => join(home, path)));
    expect(runtime.readWrite).toEqual([runtime.dir, ...readWrite.map((path) => join(home, path))]);
    // never a whole provider root writable
    for (const root of readOnly) expect(runtime.readWrite).not.toContain(join(home, root));
  } finally {
    runtime.dispose();
  }
});

test('a narrow runtime path that does not exist is never granted (nor made)', () => {
  const home = mkdtempSync(join(tmpdir(), 'relay-home-'));
  mkdirSync(join(home, '.gemini'));
  const runtime = provisionProviderRuntime({ root: mkdtempSync(join(tmpdir(), 'relay-rt-')), sessionId: 's', providerKey: 'agy', hostEnv: {}, home });
  try {
    expect(runtime.readOnly).toEqual([join(home, '.gemini')]);
    expect(runtime.readWrite).toEqual([runtime.dir]);
    expect(existsSync(join(home, '.gemini/antigravity-cli'))).toBe(false);
  } finally {
    runtime.dispose();
  }
});

test.runIf(typeof process.getgid === 'function')('Option B hands the session folder over to the runner\'s group: 2770 folders, a 0640 token, no Claude config copy', () => {
  const gid = process.getgid!();
  const { home } = claudeHome();
  const root = join(mkdtempSync(join(tmpdir(), 'relay-rt-')), 'shared');
  const runtime = provisionProviderRuntime({ root, sessionId: 's', providerKey: 'claude', hostEnv: {}, home, handoff: { gid } });
  try {
    expect(mode(root)).toBe(0o2770);
    for (const dir of [runtime.dir, join(runtime.dir, 'tmp'), join(runtime.dir, 'cache'), join(runtime.dir, 'cache', 'npm')]) {
      expect(mode(dir)).toBe(0o2770);
      expect(statSync(dir).gid).toBe(gid);
    }
    // the runner (as relay-agent) keeps its own sign-in in its own home: no copy it could not refresh
    expect(runtime.env.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(runtime.readOnly).toEqual([join(home, '.claude')]);
    const file = runtime.writeToolToken('tok-b');
    expect(mode(file)).toBe(0o640);
    // the engine's own UID still reads it; relay-mcp as another UID only when told it is shared
    expect(readToolToken({ [TOOL_TOKEN_FILE_VAR]: file, [TOOL_TOKEN_SHARED_VAR]: '1' })).toBe('tok-b');
  } finally {
    runtime.dispose();
  }
});

test.runIf(typeof process.getuid === 'function' && typeof process.getgid === 'function')('a 0640 token file of another UID is trusted only when shared (Option B) and of the reader\'s own group', () => {
  const realUid = process.getuid!.bind(process);
  const runtime = provisionProviderRuntime({ root: mkdtempSync(join(tmpdir(), 'relay-rt-')), sessionId: 's', providerKey: 'agy', hostEnv: {}, handoff: { gid: process.getgid!() } });
  const file = runtime.writeToolToken('tok-c');
  process.getuid = () => realUid() + 1;
  try {
    expect(readToolToken({ [TOOL_TOKEN_FILE_VAR]: file })).toBeNull();
    chmodSync(file, 0o644);
    expect(readToolToken({ [TOOL_TOKEN_FILE_VAR]: file, [TOOL_TOKEN_SHARED_VAR]: '1' })).toBeNull();
    chmodSync(file, 0o660);
    expect(readToolToken({ [TOOL_TOKEN_FILE_VAR]: file, [TOOL_TOKEN_SHARED_VAR]: '1' })).toBeNull();
    chmodSync(file, 0o640);
    expect(readToolToken({ [TOOL_TOKEN_FILE_VAR]: file, [TOOL_TOKEN_SHARED_VAR]: '1' })).toBe('tok-c');
    expect(existsSync(file)).toBe(false);
  } finally {
    process.getuid = realUid;
    runtime.dispose();
  }
});
