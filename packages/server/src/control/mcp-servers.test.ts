import { randomBytes } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { controlStore } from './fixture';
import { McpServersService, type McpConfig } from './mcp-servers';
import { SecretBox } from './secret-box';

const TOKEN = 'sk_live_SENTINEL_9f8e';
const HTTP: Extract<McpConfig, { transport: 'http' }> = { transport: 'http', url: 'https://mcp.example.com/mcp', authMode: 'headers', headers: [{ key: 'X-Api-Key', value: TOKEN }] };
interface Probed { ok: boolean; message: string; toolCount: number | null; toolNames: string[]; httpKind: 'http' | 'sse'; authRequired: boolean; wwwAuthenticate: string | null }
const OK_PROBE: Probed = { ok: true, message: 'Connected, 3 tools', toolCount: 3, toolNames: ['a', 'b', 'c'], httpKind: 'sse', authRequired: false, wwwAuthenticate: null };

function setup(deps: ConstructorParameters<typeof McpServersService>[2] = {}) {
  const clock = { now: 1_000 };
  const store = controlStore(clock);
  const box = new SecretBox(randomBytes(32), 1, 'mcp_secret');
  let n = 0;
  const probeHttp = vi.fn(async (): Promise<Probed> => OK_PROBE);
  const probeStdio = vi.fn(async (): Promise<{ ok: boolean; message: string; toolCount: number | null; toolNames: string[] }> => ({ ok: true, message: 'Connected, 1 tools', toolCount: 1, toolNames: ['t'] }));
  const mcp = new McpServersService(store, box, { newId: () => `s${++n}`, now: () => 2_000, probeHttp, probeStdio, ...deps });
  return { store, box, mcp, probeHttp, probeStdio, clock };
}

const refusal = (work: () => unknown): string => {
  try {
    work();
  } catch (error) {
    return (error as { code: string }).code;
  }
  return 'none';
};

test('sealed values never leave; an unlocked row answers its value; the stored blob is ciphertext', () => {
  const { store, mcp } = setup();
  const added = mcp.add({ name: 'Docs', config: { ...HTTP, headers: [{ key: 'X-Api-Key', value: TOKEN }, { key: 'X-Team', value: 'blue-team', sealed: false }] } });
  expect(JSON.stringify([added, mcp.list()])).not.toContain('SENTINEL');
  const entries = [
    { kind: 'header', key: 'X-Api-Key', hint: '••••9f8e', sealed: true, value: null },
    { kind: 'header', key: 'X-Team', hint: '••••team', sealed: false, value: 'blue-team' },
  ];
  expect(added.entries).toEqual(entries);
  expect(mcp.list()[0]!.entries).toEqual(entries);
  expect(mcp.edit({ id: 's1', name: 'Docs 2' }).entries).toEqual(entries);
  expect(Buffer.from(store.mcpServers.secretRows('s1')[0]!.blob).toString('latin1')).not.toContain('SENTINEL');
});

test('a list reads every unlocked value in one query, not one per server', () => {
  const { store, mcp } = setup();
  for (const name of ['One', 'Two']) mcp.add({ name, config: { ...HTTP, headers: [{ key: 'X-Team', value: name, sealed: false }] } });
  const perServer = vi.spyOn(store.mcpServers, 'secretRows');
  const bulk = vi.spyOn(store.mcpServers, 'unlockedRows');
  expect(mcp.list().map((server) => server.entries[0]!.value)).toEqual(['One', 'Two']);
  expect(bulk).toHaveBeenCalledTimes(1);
  expect(perServer).not.toHaveBeenCalled();
});

test('an edit to another origin must enter header values again; the same origin keeps them', () => {
  const { mcp } = setup();
  mcp.add({ name: 'Docs', config: HTTP });
  const moved = (headers: { key: string; value?: string }[]): typeof HTTP => ({ ...HTTP, url: 'https://other.example.com/mcp', headers });
  expect(refusal(() => mcp.edit({ id: 's1', config: moved([{ key: 'X-Api-Key' }]) }))).toBe('invalid');
  expect(mcp.edit({ id: 's1', config: moved([{ key: 'X-Api-Key', value: 'fresh-value' }]) }).url).toBe('https://other.example.com/mcp');
  expect(mcp.edit({ id: 's1', config: { ...moved([{ key: 'X-Api-Key' }]), url: 'https://other.example.com/v2' } }).entries).toHaveLength(1);
  expect(refusal(() => mcp.edit({ id: 's1', config: { ...HTTP, headers: [{ key: 'X-New' }] } }))).toBe('invalid');
});

test('invalid configs, the 51st server and a duplicate slug are refused with their codes', () => {
  const { mcp } = setup();
  const invalidConfigs: McpConfig[] = [
    { ...HTTP, authMode: 'oauth', headers: [{ key: 'Authorization', value: 'x' }] },
    { ...HTTP, authMode: 'none' },
    { ...HTTP, url: 'http://public.example.com/mcp' },
    { ...HTTP, headers: [{ key: 'Host', value: 'x' }] },
    { ...HTTP, headers: [{ key: 'X-A', value: 'x' }, { key: 'x-a', value: 'y' }] },
    { ...HTTP, headers: [{ key: 'X-A', value: 'a\nb' }] },
    { transport: 'stdio', command: 'npx && rm', args: [] },
    { transport: 'stdio', command: 'npx', args: [], env: [{ key: 'LD_PRELOAD', value: 'x' }] },
    { transport: 'stdio', command: 'npx', args: Array.from({ length: 33 }, () => 'a') },
  ];
  for (const config of invalidConfigs) expect(refusal(() => mcp.add({ name: 'X', config }))).toBe('invalid');
  expect(refusal(() => mcp.add({ name: 'relay-extra', config: HTTP }))).toBe('invalid');
  mcp.add({ name: 'Docs', config: HTTP });
  expect(refusal(() => mcp.add({ name: 'docs!', config: HTTP }))).toBe('conflict');
  for (let i = 2; i <= 50; i++) mcp.add({ name: `Server ${i}`, config: HTTP });
  expect(refusal(() => mcp.add({ name: 'One more', config: HTTP }))).toBe('conflict');
});

test('a draft test leaves the stored state alone; a saved test stores the count and bounded names', async () => {
  const { mcp, probeHttp } = setup();
  mcp.add({ name: 'Docs', config: HTTP });
  await mcp.test({ id: 's1', config: HTTP });
  expect(mcp.list()[0]).toMatchObject({ status: 'untested', toolCount: null, lastTestedAt: null });

  const names = Array.from({ length: 150 }, (_, i) => `tool-${i}-${'x'.repeat(80)}`);
  probeHttp.mockResolvedValueOnce({ ...OK_PROBE, toolCount: 150, toolNames: names });
  expect(await mcp.test({ id: 's1' })).toMatchObject({ ok: true, toolCount: 150, httpKind: 'sse' });
  const saved = mcp.list()[0]!;
  expect(saved).toMatchObject({ status: 'connected', toolCount: 150, httpKind: 'sse', lastTestedAt: 1_000 });
  expect(saved.toolNames.length).toBeLessThanOrEqual(100);
  expect(saved.toolNames.every((name) => name.length <= 64)).toBe(true);
  expect(JSON.stringify(saved.toolNames).length).toBeLessThan(4_000);
  expect(probeHttp).toHaveBeenLastCalledWith({ url: HTTP.url, headers: { 'X-Api-Key': TOKEN } }, expect.anything());

  probeHttp.mockResolvedValueOnce({ ...OK_PROBE, ok: false, message: 'Connection failed', toolCount: null, toolNames: [], httpKind: 'http' });
  await mcp.test({ id: 's1' });
  expect(mcp.list()[0]).toMatchObject({ status: 'error', lastError: 'Connection failed', httpKind: 'sse' });
});

test('at most four probes run at once; a fifth is told to retry', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { mcp, probeHttp } = setup();
  probeHttp.mockImplementation(async () => (await gate, OK_PROBE));
  const running = Array.from({ length: 4 }, () => mcp.test({ config: HTTP }));
  expect(await mcp.test({ config: HTTP })).toMatchObject({ ok: false, message: expect.stringContaining('Too many tests') });
  release();
  expect((await Promise.all(running)).every((result) => result.ok)).toBe(true);
  expect(await mcp.test({ config: HTTP })).toMatchObject({ ok: true });
});

test('an OAuth server is probed with the injected bearer; without one it says sign-in is needed and records nothing', async () => {
  const bearerFor = vi.fn<(id: string) => Promise<string | null>>(async () => 'tok-1');
  const { mcp, probeHttp } = setup({ bearerFor });
  mcp.add({ name: 'Cloud', config: { transport: 'http', url: 'https://mcp.example.com/mcp', authMode: 'oauth' } });
  await mcp.test({ id: 's1' });
  expect(probeHttp).toHaveBeenLastCalledWith({ url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer tok-1' } }, expect.anything());
  bearerFor.mockResolvedValue(null);
  expect(await mcp.test({ id: 's1' })).toMatchObject({ ok: false, authRequired: true });
  expect(mcp.list()[0]).toMatchObject({ status: 'connected', lastError: null });
});

test('a value sealed for another server or key marks the server error once and is never probed', async () => {
  const { store, box, mcp, probeHttp, clock } = setup();
  mcp.add({ name: 'Docs', config: HTTP });
  store.mcpServers.save({
    id: 's1', name: 'Docs', slug: 'docs', transport: 'http', url: HTTP.url as string, authMode: 'headers', command: null, args: [], defaultScope: 'lead_and_playbooks',
    entries: [{ kind: 'header', key: 'X-Api-Key', sealed: false, secret: box.seal('other:header:X-Api-Key', TOKEN) }],
  });
  expect(mcp.list()[0]!.entries[0]!.value).toBeNull();
  const marked = store.mcpServers.get('s1')!;
  expect(marked).toMatchObject({ status: 'error' });
  clock.now = 5_000;
  mcp.list();
  expect(await mcp.test({ id: 's1' })).toMatchObject({ ok: false, message: expect.stringContaining('Re-enter') });
  expect(probeHttp).not.toHaveBeenCalled();
  expect(store.mcpServers.get('s1')!.updatedAt).toBe(marked.updatedAt);
});

test('a local command is probed with its env values; its secrets stay sealed', async () => {
  const { mcp, probeStdio } = setup();
  const added = mcp.add({ name: 'Local', config: { transport: 'stdio', command: 'npx', args: ['-y', 'pkg'], env: [{ key: 'API_KEY', value: TOKEN }] } });
  expect(JSON.stringify(added)).not.toContain('SENTINEL');
  await mcp.test({ id: 's1' });
  expect(probeStdio).toHaveBeenCalledWith({ command: 'npx', args: ['-y', 'pkg'], env: { API_KEY: TOKEN } }, expect.anything());
  expect(refusal(() => mcp.edit({ id: 's1', config: { transport: 'stdio', command: 'other', args: [], env: [{ key: 'API_KEY' }] } }))).toBe('invalid');
});

test('enabling needs an attachable server, disabling is always allowed, and the scope follows the server default', async () => {
  const { mcp, probeHttp } = setup();
  mcp.add({ name: 'Docs', defaultScope: 'all_agents', config: HTTP });
  expect(mcp.setBinding('p-a', 's1', true)).toEqual([{ serverId: 's1', scope: 'all_agents' }]);
  expect(mcp.setBinding('p-a', 's1', true, 'lead_and_playbooks')).toEqual([{ serverId: 's1', scope: 'lead_and_playbooks' }]);
  expect(mcp.setBinding('p-a', 's1', true)).toEqual([{ serverId: 's1', scope: 'lead_and_playbooks' }]);
  probeHttp.mockResolvedValueOnce({ ...OK_PROBE, ok: false, message: 'down', toolCount: null, toolNames: [] });
  await mcp.test({ id: 's1' });
  expect(refusal(() => mcp.setBinding('p-b', 's1', true))).toBe('conflict');
  expect(mcp.setBinding('p-a', 's1', false)).toEqual([]);
  expect(refusal(() => mcp.setBinding('nope', 's1', false))).toBe('notFound');
  expect(refusal(() => mcp.remove('missing'))).toBe('notFound');
});

test('an edit that fails part-way keeps the server, its values and its sign-in as they were', () => {
  const { store, mcp } = setup();
  mcp.add({ name: 'Docs', config: { ...HTTP, authMode: 'oauth', headers: [] } });
  store.mcpServers.saveOauth(
    's1',
    { status: 'connected', issuer: null, authorizationEndpoint: null, tokenEndpoint: null, registrationEndpoint: null, resource: null, clientId: 'c', clientRegistration: 'manual', redirectUri: null, scope: null, grantedAt: 1, obtainedAt: 1, expiresAt: null, lastError: null },
    [{ key: 'access_token', secret: { blob: new Uint8Array([1]), keyVersion: 1, hint: '••••' } }],
  );
  const before = mcp.list();
  // the move forgets the sign-in first; the value without a stored or new secret then fails the write
  const input = { id: 's1', name: 'Docs', slug: 'docs', transport: 'http' as const, url: 'https://other.example.com/mcp', authMode: 'oauth' as const, command: null, args: [], defaultScope: 'lead_and_playbooks' as const };
  expect(() => store.mcpServers.save({ ...input, clearOauth: true, entries: [{ kind: 'header', key: 'X-Missing', sealed: true }] })).toThrow('no stored value');
  expect(mcp.list()).toEqual(before);
  expect(store.mcpServers.secretRows('s1')).toHaveLength(1);

  const cleared = vi.spyOn(store.mcpServers, 'clearOauth');
  expect(mcp.edit({ id: 's1', config: { ...HTTP, url: input.url, authMode: 'oauth', headers: [] } }).oauth).toBeNull();
  // forgotten inside the save's transaction, never in one of its own ahead of it
  expect(cleared).not.toHaveBeenCalled();
});
