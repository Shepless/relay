import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { provisionProviderRuntime, readToolToken, TOOL_TOKEN_FILE_VAR } from './provider-dirs';

const mode = (path: string): number => statSync(path).mode & 0o7777;

/** A home with Claude signed in: `~/.claude.json` and a `~/.claude` root. */
function claudeHome(): { home: string; root: string } {
  const home = mkdtempSync(join(tmpdir(), 'relay-home-'));
  const root = join(home, '.claude');
  mkdirSync(root, { mode: 0o700 });
  writeFileSync(join(home, '.claude.json'), '{"userID":"u"}', { mode: 0o600 });
  writeFileSync(join(root, '.credentials.json'), '{"oauth":"x"}', { mode: 0o600 });
  writeFileSync(join(root, 'settings.json'), '{}');
  return { home, root };
}

test('a Claude session writes its own CLAUDE_CONFIG_DIR: .claude.json copied in, sign-in linked, the provider root never opened up', () => {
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
  // sign-in and settings are read through links; transcripts persist in the real root for resume
  expect(readlinkSync(join(config, '.credentials.json'))).toBe(join(root, '.credentials.json'));
  expect(readlinkSync(join(config, 'settings.json'))).toBe(join(root, 'settings.json'));
  expect(readlinkSync(join(config, 'projects'))).toBe(join(root, 'projects'));
  expect(runtime.readOnly).toEqual([root]);
  expect(runtime.readWrite).toEqual([runtime.dir, join(root, '.credentials.json'), join(root, 'projects')]);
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

test('other providers get only their temp and cache folders', () => {
  const runtime = provisionProviderRuntime({ root: mkdtempSync(join(tmpdir(), 'relay-rt-')), sessionId: 'w', providerKey: 'codex', hostEnv: {} });
  try {
    expect(Object.keys(runtime.env).sort()).toEqual(['TEMP', 'TMP', 'TMPDIR', 'XDG_CACHE_HOME']);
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

test('the tool token is handed over in a 0600 file relay-mcp reads; the env var only counts standalone', () => {
  const runtime = provisionProviderRuntime({ root: mkdtempSync(join(tmpdir(), 'relay-rt-')), sessionId: 's', providerKey: 'agy', hostEnv: {} });
  try {
    const file = runtime.writeToolToken('tok-123');
    expect(mode(file)).toBe(0o600);
    expect(readToolToken({ [TOOL_TOKEN_FILE_VAR]: file })).toBe('tok-123');
    // a token file others could read is not trusted
    chmodSync(file, 0o644);
    expect(readToolToken({ [TOOL_TOKEN_FILE_VAR]: file })).toBeNull();
    chmodSync(file, 0o600);
    // nor a link to one
    const link = join(runtime.dir, 'link');
    symlinkSync(file, link);
    expect(readToolToken({ [TOOL_TOKEN_FILE_VAR]: link })).toBeNull();
    expect(readToolToken({ RELAY_TOOL_TOKEN: 'from-env' })).toBeNull();
    expect(readToolToken({ RELAY_TOOL_TOKEN: 'from-env', RELAY_MCP_STANDALONE: '1' })).toBe('from-env');
    runtime.dispose();
    expect(readToolToken({ [TOOL_TOKEN_FILE_VAR]: file })).toBeNull();
  } finally {
    runtime.dispose();
  }
});
