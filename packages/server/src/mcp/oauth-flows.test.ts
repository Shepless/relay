import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { controlStore } from '../control/fixture';
import { SecretBox } from '../control/secret-box';
import { McpOAuth } from './oauth-flows';

const MCP = 'https://mcp.example.com/mcp';
const ORIGIN = 'https://relay.example.com';
const CALLBACK = `${ORIGIN}/api/mcp/oauth/callback`;
const AS = {
  issuer: 'https://auth.example.com',
  authorization_endpoint: 'https://auth.example.com/authorize',
  token_endpoint: 'https://auth.example.com/token',
  registration_endpoint: 'https://auth.example.com/register',
  code_challenge_methods_supported: ['S256'],
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function setup() {
  const clock = { now: 1_000_000 };
  const store = controlStore(clock);
  const box = new SecretBox(randomBytes(32), 1, 'mcp_secret');
  const calls: { url: string; body: URLSearchParams }[] = [];
  const state = { token: (): Response => json({ access_token: 'at-new', refresh_token: 'rt-new', token_type: 'Bearer', expires_in: 3600 }), registrations: 0 };
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    if (url === MCP) return new Response('', { status: 401 });
    if (url === 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp') return json({ resource: MCP, authorization_servers: [AS.issuer] });
    if (url === 'https://auth.example.com/.well-known/oauth-authorization-server') return json(AS);
    if (url === AS.registration_endpoint) {
      state.registrations += 1;
      return json({ client_id: `dyn-${state.registrations}` }, 201);
    }
    if (url === AS.token_endpoint) {
      calls.push({ url, body: new URLSearchParams(init.body as string) });
      await Promise.resolve();
      return state.token();
    }
    return new Response('nope', { status: 404 });
  }) as typeof fetch;
  let n = 0;
  const random = (bytes: number) => new Uint8Array(bytes).fill(++n);
  const oauth = new McpOAuth(store, box, { fetch: fetchImpl, now: () => clock.now, random });
  const addServer = (id: string) => {
    store.mcpServers.save({ id, name: id, slug: id, transport: 'http', url: MCP, authMode: 'oauth', command: null, args: [], defaultScope: 'all_agents', entries: [] });
  };
  const stateOf = async (id: string, origin = ORIGIN) => new URL((await oauth.start(id, origin)).authorizationUrl).searchParams.get('state')!;
  const signIn = async (id: string) => {
    await oauth.finish({ state: await stateOf(id), code: 'c1' });
    calls.length = 0;
  };
  const code = async (work: () => Promise<unknown>) => work().then(() => 'none', (error: { code: string }) => error.code);
  return { store, oauth, clock, calls, state, addServer, stateOf, signIn, code };
}

describe('start and finish', () => {
  it('signs in once: the state is single use, tokens are sealed and the status connected', async () => {
    const { store, oauth, addServer, stateOf, code, calls } = setup();
    addServer('s1');
    const state = await stateOf('s1');
    expect(await oauth.finish({ state, code: 'abc' })).toEqual({ serverId: 's1' });
    expect(calls[0]!.body.get('code_verifier')).toBeTruthy();
    expect(calls[0]!.body.get('redirect_uri')).toBe(CALLBACK);
    expect(store.mcpServers.get('s1')!.oauth).toMatchObject({ status: 'connected', clientRegistration: 'dynamic', expiresAt: 1_000_000 + 3_600_000 });
    expect(JSON.stringify(store.mcpServers.secretRows('s1'))).not.toContain('at-new');
    expect(await code(() => oauth.finish({ state, code: 'abc' }))).toBe('notFound');
  });

  it('refuses unknown and expired state, and an authorization error without exchanging', async () => {
    const { oauth, clock, addServer, stateOf, code, calls } = setup();
    addServer('s1');
    expect(await code(() => oauth.finish({ state: 'nope', code: 'x' }))).toBe('notFound');
    const expired = await stateOf('s1');
    clock.now += 10 * 60_000;
    expect(await code(() => oauth.finish({ state: expired, code: 'x' }))).toBe('notFound');
    expect(await code(async () => oauth.finish({ state: await stateOf('s1'), error: 'access_denied' }))).toBe('failed');
    expect(calls).toHaveLength(0);
  });

  it('bounds pending sign-ins at 8 and lets a second start replace the first', async () => {
    const { oauth, addServer, stateOf, code } = setup();
    for (let i = 1; i <= 9; i += 1) addServer(`s${i}`);
    const first = await stateOf('s1');
    const replaced = await stateOf('s1');
    expect(await code(() => oauth.finish({ state: first, code: 'x' }))).toBe('notFound');
    for (let i = 2; i <= 8; i += 1) await stateOf(`s${i}`);
    expect(await code(() => oauth.start('s9', ORIGIN))).toBe('conflict');
    expect(await code(() => oauth.finish({ state: replaced, code: 'x' }))).toBe('none');
  });

  it('rejects a redirectOrigin that is not an https or loopback origin', async () => {
    const { oauth, addServer, code } = setup();
    addServer('s1');
    for (const origin of ['http://relay.example.com', `${ORIGIN}/app`, `${ORIGIN}/`, 'https://u:p@relay.example.com', 'nonsense']) {
      expect(await code(() => oauth.start('s1', origin))).toBe('invalid');
    }
    expect(await code(() => oauth.start('s1', 'http://localhost:5173'))).toBe('none');
  });

  it('registers again only when the redirect origin changes; a manual client is never registered', async () => {
    const { store, oauth, state, addServer, signIn, stateOf } = setup();
    addServer('s1');
    await signIn('s1');
    await stateOf('s1');
    expect(state.registrations).toBe(1);
    await stateOf('s1', 'https://other.example.com');
    expect(state.registrations).toBe(2);

    addServer('s2');
    store.mcpServers.saveOauth('s2', { status: 'auth_required', issuer: null, authorizationEndpoint: null, tokenEndpoint: null, registrationEndpoint: null, resource: null, clientId: 'mine', clientRegistration: 'manual', redirectUri: null, scope: null, obtainedAt: null, expiresAt: null, lastError: null }, []);
    const url = new URL((await oauth.start('s2', ORIGIN)).authorizationUrl);
    expect(url.searchParams.get('client_id')).toBe('mine');
    expect(state.registrations).toBe(2);
  });

  it('disconnect forgets the sign-in and any pending one', async () => {
    const { oauth, store, addServer, signIn, stateOf, code } = setup();
    addServer('s1');
    await signIn('s1');
    const pending = await stateOf('s1');
    expect(oauth.disconnect('s1')).toBe(true);
    expect(store.mcpServers.secretRows('s1')).toEqual([]);
    expect(await code(() => oauth.finish({ state: pending, code: 'x' }))).toBe('notFound');
  });
});

describe('ensureFresh', () => {
  const MIN = 5 * 60_000;

  it('returns a token with enough life without any request', async () => {
    const { oauth, addServer, signIn, calls } = setup();
    addServer('s1');
    await signIn('s1');
    expect(await oauth.ensureFresh('s1', MIN)).toBe('at-new');
    expect(calls).toHaveLength(0);
  });

  it('six concurrent callers share one refresh, and the rotated token is stored with the new one', async () => {
    const { oauth, addServer, signIn, clock, calls, state, store } = setup();
    addServer('s1');
    await signIn('s1');
    clock.now += 3_500_000;
    state.token = () => json({ access_token: 'at-2', refresh_token: 'rt-2', token_type: 'bearer', expires_in: 3600 });
    const tokens = await Promise.all(Array.from({ length: 6 }, () => oauth.ensureFresh('s1', MIN)));
    expect(tokens).toEqual(Array(6).fill('at-2'));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.get('refresh_token')).toBe('rt-new');
    state.token = () => json({ access_token: 'at-3', token_type: 'bearer' });
    clock.now += 3_500_000;
    await oauth.ensureFresh('s1', MIN);
    expect(calls[1]!.body.get('refresh_token')).toBe('rt-2');
    expect(store.mcpServers.get('s1')!.oauth).toMatchObject({ status: 'connected', expiresAt: null });
    await oauth.ensureFresh('s1', MIN);
    expect(calls).toHaveLength(2);
  });

  it('invalid_grant needs a new sign-in: null and auth_required, and stays so without more requests', async () => {
    const { oauth, addServer, signIn, clock, calls, state, store } = setup();
    addServer('s1');
    await signIn('s1');
    clock.now += 3_500_000;
    state.token = () => json({ error: 'invalid_grant' }, 400);
    expect(await oauth.ensureFresh('s1', MIN)).toBeNull();
    expect(store.mcpServers.get('s1')!.oauth!.status).toBe('auth_required');
    expect(await oauth.ensureFresh('s1', MIN)).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('a 503 keeps a still-valid token untouched, but marks an expired one as error and recovers on success', async () => {
    const { oauth, addServer, signIn, clock, state, store } = setup();
    addServer('s1');
    await signIn('s1');
    state.token = () => new Response('', { status: 503 });
    clock.now += 3_500_000;
    expect(await oauth.ensureFresh('s1', MIN)).toBe('at-new');
    expect(store.mcpServers.get('s1')!.oauth!.status).toBe('connected');
    clock.now += 200_000;
    expect(await oauth.ensureFresh('s1', MIN)).toBeNull();
    expect(store.mcpServers.get('s1')!.oauth!.status).toBe('error');
    state.token = () => json({ access_token: 'at-4', token_type: 'bearer', expires_in: 3600 });
    expect(await oauth.ensureFresh('s1', MIN)).toBe('at-4');
    expect(store.mcpServers.get('s1')!.oauth!.status).toBe('connected');
  });

  it('is null for a server that never signed in', async () => {
    const { oauth, addServer } = setup();
    addServer('s1');
    expect(await oauth.ensureFresh('s1', MIN)).toBeNull();
  });
});
