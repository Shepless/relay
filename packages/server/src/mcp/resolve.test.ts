import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { controlStore } from '../control/fixture';
import { SecretBox } from '../control/secret-box';
import { resolveForProject, sessionMinTtlMs } from './resolve';

const MIN = 60_000;

function setup() {
  const store = controlStore({ now: 1_000_000 });
  const box = new SecretBox(randomBytes(32), 1, 'mcp_secret');
  const asked: [string, number][] = [];
  let token: string | null = 'tok';
  const ensureFresh = async (id: string, ttl: number) => {
    asked.push([id, ttl]);
    return token;
  };
  const add = (id: string, input: Record<string, unknown>, entries: { kind: 'header' | 'env'; key: string; value: string }[] = []) => {
    store.mcpServers.save({
      id, name: id, slug: id, transport: 'http', url: 'https://m.example.com/mcp', authMode: 'headers', command: null, args: [], defaultScope: 'all_agents',
      entries: entries.map((e) => ({ kind: e.kind, key: e.key, sealed: true, secret: box.seal(`${id}:${e.kind}:${e.key}`, e.value) })),
      ...input,
    } as Parameters<typeof store.mcpServers.save>[0]);
    store.mcpServers.setBinding('p-a', id, 'all_agents');
  };
  const resolve = (ids: string[], project = 'p-a') => resolveForProject({ store, box, ensureFresh }, project, ids);
  return { store, add, resolve, asked, setToken: (value: string | null) => (token = value) };
}

describe('resolveForProject', () => {
  it('answers each transport with its unsealed values and the stored http kind', async () => {
    const { add, resolve, store } = setup();
    add('h', {}, [{ kind: 'header', key: 'X-Key', value: 'k1' }]);
    add('sse', {});
    store.mcpServers.recordTest('sse', { status: 'connected', toolCount: 1, toolNames: ['t'], httpKind: 'sse', error: null });
    add('s', { transport: 'stdio', authMode: 'none', url: null, command: 'npx', args: ['-y', 'x'] }, [{ kind: 'env', key: 'API', value: 'e1' }]);
    expect(await resolve(['h', 'sse', 's'])).toEqual([
      { transport: 'http', id: 'h', slug: 'h', url: 'https://m.example.com/mcp', headers: [{ name: 'X-Key', value: 'k1' }] },
      { transport: 'stdio', id: 's', slug: 's', command: 'npx', args: ['-y', 'x'], env: [{ name: 'API', value: 'e1' }] },
      { transport: 'sse', id: 'sse', slug: 'sse', url: 'https://m.example.com/mcp', headers: [] },
    ]);
  });

  it('omits servers not enabled for the project or no longer attachable', async () => {
    const { add, resolve, store } = setup();
    add('ok', {});
    add('bad', {});
    store.mcpServers.recordTest('bad', { status: 'error', toolCount: null, toolNames: [], httpKind: null, error: 'down' });
    expect((await resolve(['ok', 'bad'])).map((s) => s.id)).toEqual(['ok']);
    expect(await resolve(['ok'], 'p-b')).toEqual([]);
  });

  it('drops a server whose value cannot be opened and marks it error', async () => {
    const { add, resolve, store } = setup();
    add('x', {}, []);
    store.mcpServers.save({
      id: 'x', name: 'x', slug: 'x', transport: 'http', url: 'https://m.example.com/mcp', authMode: 'headers', command: null, args: [], defaultScope: 'all_agents',
      entries: [{ kind: 'header', key: 'K', sealed: true, secret: new SecretBox(randomBytes(32), 1, 'mcp_secret').seal('x:header:K', 'v') }],
    });
    expect(await resolve(['x'])).toEqual([]);
    expect(store.mcpServers.get('x')!.status).toBe('error');
  });

  it('adds the bearer token for OAuth and drops only a server whose token is null', async () => {
    const { add, resolve, asked, setToken, store } = setup();
    add('o', { authMode: 'oauth' });
    add('p', {}, [{ kind: 'header', key: 'X-Key', value: 'k' }]);
    store.mcpServers.saveOauth('o', { status: 'connected', issuer: null, authorizationEndpoint: null, tokenEndpoint: null, registrationEndpoint: null, resource: null, clientId: null, clientRegistration: 'dynamic', redirectUri: null, scope: null, grantedAt: 0, obtainedAt: 0, expiresAt: 60 * MIN, lastError: null }, []);
    const [o, p] = await resolve(['o', 'p']);
    expect(o).toMatchObject({ id: 'o', headers: [{ name: 'Authorization', value: 'Bearer tok' }] });
    expect(p!.id).toBe('p');
    expect(asked).toEqual([['o', 30 * MIN]]);
    setToken(null);
    expect((await resolve(['o', 'p'])).map((s) => s.id)).toEqual(['p']);
  });
});

describe('sessionMinTtlMs', () => {
  it.each([
    [{ obtainedAt: 0, expiresAt: 60 * MIN }, 30 * MIN],
    [{ obtainedAt: 0, expiresAt: 8 * MIN }, 4 * MIN],
    [{ obtainedAt: 0, expiresAt: 2 * MIN }, 1 * MIN],
    [{ obtainedAt: 0, expiresAt: 20 * MIN }, 10 * MIN],
    [{ obtainedAt: 0, expiresAt: null }, 5 * MIN],
  ])('%j → %d', (meta, expected) => {
    expect(sessionMinTtlMs(meta)).toBe(expected);
  });
});
