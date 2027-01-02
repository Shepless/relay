import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { authorizationUrl, codeChallenge, discover, exchange, OAuthError, refresh, type OAuthEndpoints } from '../../src/mcp/oauth-client.js';
import { controlStore } from '../control/fixture';
import { SecretBox } from '../../src/control/secret-box';
import { McpOAuth } from '../../src/mcp/oauth-flows';

describe('oauth-client', () => {
  const MCP = 'https://mcp.example.com/mcp';
  const PRM = { resource: MCP, authorization_servers: ['https://auth.example.com'], bearer_methods_supported: ['header'] };
  const AS = {
    issuer: 'https://auth.example.com',
    authorization_endpoint: 'https://auth.example.com/authorize',
    token_endpoint: 'https://auth.example.com/token',
    registration_endpoint: 'https://auth.example.com/register',
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
  };
  const PRM_URL = 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp';
  const AS_URL = 'https://auth.example.com/.well-known/oauth-authorization-server';

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  interface Call { url: string; init: RequestInit }
  function script(routes: Record<string, Response | (() => Response)>) {
    const calls: Call[] = [];
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      calls.push({ url, init });
      const route = routes[`${init.method ?? 'GET'} ${url}`];
      if (route === undefined) return new Response('nope', { status: 404 });
      return typeof route === 'function' ? route() : route.clone();
    }) as typeof fetch;
    return { calls, deps: { fetch: fetchImpl } };
  }
  const unauthorized = (header?: string) => new Response('', { status: 401, headers: header ? { 'www-authenticate': header } : {} });

  const endpoints: OAuthEndpoints = {
    resource: MCP,
    authorizationEndpoint: AS.authorization_endpoint,
    tokenEndpoint: AS.token_endpoint,
    registrationEndpoint: AS.registration_endpoint,
    tokenAuthMethods: [],
    scope: 'mcp:tools',
  };
  const client = { clientId: 'client-1' };
  const bodyOf = (call: Call) => new URLSearchParams(call.init.body as string);

  describe('discover', () => {
    it('discovers endpoints from the challenge hint, or the well-known and openid documents', async () => {
      const hint = 'https://mcp.example.com/meta/prm.json';
      const { deps } = script({
        [`POST ${MCP}`]: unauthorized(`Bearer Resource_Metadata="${hint}", SCOPE="mcp:tools"`),
        [`GET ${hint}`]: json(PRM),
        [`GET ${AS_URL}`]: json(AS),
      });
      expect(await discover(deps, MCP)).toEqual({
        resource: MCP,
        authorizationEndpoint: AS.authorization_endpoint,
        tokenEndpoint: AS.token_endpoint,
        registrationEndpoint: AS.registration_endpoint,
        tokenAuthMethods: ['none', 'client_secret_post'],
        scope: 'mcp:tools',
      });

      {
        const { deps } = script({
          [`POST ${MCP}`]: unauthorized('Bearer scope=""'),
          [`GET ${PRM_URL}`]: json(PRM),
          'GET https://auth.example.com/.well-known/openid-configuration': json(AS),
        });
        const found = await discover(deps, MCP);
        expect(found.tokenEndpoint).toBe(AS.token_endpoint);
        expect(found.scope).toBeNull();
      }
    });

    it.each([
      ['another server\'s resource', { ...PRM, resource: 'https://other.example.com/mcp' }, AS, 'does not belong'],
      ['another issuer', PRM, { ...AS, issuer: 'https://evil.example.com' }, 'advertised issuer'],
      ['no PKCE S256', PRM, { ...AS, code_challenge_methods_supported: ['plain'] }, 'does not support PKCE S256'],
      ['a public http token endpoint', PRM, { ...AS, token_endpoint: 'http://auth.example.com/token' }, 'insecure OAuth endpoint'],
      ['a loopback token endpoint', PRM, { ...AS, token_endpoint: 'http://127.0.0.1:9/token' }, 'insecure OAuth endpoint'],
      ['an IMDS registration endpoint', PRM, { ...AS, registration_endpoint: 'https://169.254.169.254/register' }, 'insecure OAuth endpoint'],
    ])('refuses %s', async (_label, prm, meta, message) => {
      const { deps } = script({ [`POST ${MCP}`]: unauthorized(), [`GET ${PRM_URL}`]: json(prm), [`GET ${AS_URL}`]: json(meta) });
      await expect(discover(deps, MCP)).rejects.toThrow(message);
    });

    it('loopback and link-local addresses are fetched or accepted only for a loopback MCP server', async () => {
      const imds = 'http://169.254.169.254/meta';
      const hinted = script({ [`POST ${MCP}`]: unauthorized(`Bearer resource_metadata="${imds}"`), [`GET ${PRM_URL}`]: json({ ...PRM, authorization_servers: ['http://127.0.0.1:9'] }) });
      await expect(discover(hinted.deps, MCP)).rejects.toThrow('does not advertise OAuth sign-in');
      expect(hinted.calls.map((c) => c.url)).not.toContain(imds);
      expect(hinted.calls.some((c) => c.url.includes('127.0.0.1'))).toBe(false);

      {
        const local = 'http://127.0.0.1:8123/mcp';
        const meta = { ...AS, issuer: 'http://127.0.0.1:8123', authorization_endpoint: 'http://127.0.0.1:8123/authorize', token_endpoint: 'http://127.0.0.1:8123/token', registration_endpoint: undefined };
        const { deps } = script({ [`POST ${local}`]: unauthorized(), 'GET http://127.0.0.1:8123/.well-known/oauth-authorization-server': json(meta) });
        expect((await discover(deps, local)).tokenEndpoint).toBe('http://127.0.0.1:8123/token');
      }
    });

  });

  describe('PKCE and authorization URL', () => {
    it('matches the RFC 7636 Appendix B vector', () => {
      const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
      expect(codeChallenge(verifier)).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
      const url = new URL(authorizationUrl(endpoints, { clientId: 'client-1', redirectUri: 'https://relay.example.com/api/mcp/oauth/callback', state: 'st', verifier }));
      expect(Object.fromEntries(url.searchParams)).toEqual({
        response_type: 'code',
        client_id: 'client-1',
        redirect_uri: 'https://relay.example.com/api/mcp/oauth/callback',
        state: 'st',
        code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
        code_challenge_method: 'S256',
        resource: MCP,
        scope: 'mcp:tools',
      });
    });

  });

  describe('exchange', () => {
    const grant = { code: 'the-code', redirectUri: 'https://relay.example.com/cb', verifier: 'the-verifier' };

    it('exchanges the code with PKCE and resource, and reports a refusal by error code only, never the body', async () => {
      const { calls, deps } = script({ [`POST ${AS.token_endpoint}`]: json({ access_token: 'at', token_type: 'Bearer', refresh_token: 'rt', expires_in: 3600 }) });
      expect(await exchange(deps, endpoints, client, grant)).toEqual({ accessToken: 'at', refreshToken: 'rt', expiresInSeconds: 3600 });
      expect(Object.fromEntries(bodyOf(calls[0] as Call))).toEqual({
        grant_type: 'authorization_code', code: 'the-code', redirect_uri: grant.redirectUri, code_verifier: 'the-verifier', client_id: 'client-1', resource: MCP,
      });

      {
        const ok = json({ access_token: 'at', token_type: 'bearer' });
        const basic = script({ [`POST ${AS.token_endpoint}`]: ok });
        await exchange(basic.deps, endpoints, { clientId: 'c', clientSecret: 's' }, grant);
        expect((basic.calls[0]?.init.headers as Record<string, string>).authorization).toBe(`Basic ${Buffer.from('c:s').toString('base64')}`);
        expect(bodyOf(basic.calls[0] as Call).has('client_id')).toBe(false);
        const post = script({ [`POST ${AS.token_endpoint}`]: ok });
        await exchange(post.deps, { ...endpoints, tokenAuthMethods: ['client_secret_post'] }, { clientId: 'c', clientSecret: 's' }, grant);
        expect(Object.fromEntries(bodyOf(post.calls[0] as Call))).toMatchObject({ client_id: 'c', client_secret: 's' });
      }

      {
        const wrongType = script({ [`POST ${AS.token_endpoint}`]: json({ access_token: 'at', token_type: 'mac' }) });
        await expect(exchange(wrongType.deps, endpoints, client, grant)).rejects.toThrow('usable access token');
        const refused = script({ [`POST ${AS.token_endpoint}`]: json({ error: 'invalid_grant', error_description: 'the-code the-verifier sekret-value' }, 400) });
        const error = await exchange(refused.deps, endpoints, { clientId: 'c', clientSecret: 'sekret-value' }, grant).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(OAuthError);
        expect((error as Error).message).toBe('Sign-in was refused (invalid_grant)');
      }
    });

  });

  describe('refresh', () => {
    const run = (response: Response | (() => Response)) => {
      const { calls, deps } = script({ [`POST ${AS.token_endpoint}`]: response });
      return refresh(deps, endpoints, client, 'old-rt').then((outcome) => ({ outcome, calls }));
    };

    it('tells a dead grant from a passing failure', async () => {
      expect((await run(json({ error: 'invalid_grant' }, 400))).outcome).toEqual({ kind: 'reauthorise' });
      expect((await run(json({}, 503))).outcome).toEqual({ kind: 'transient' });
      expect((await run(() => { throw new TypeError('fetch failed old-rt'); })).outcome).toEqual({ kind: 'transient' });
    });
  });
});

describe('oauth-flows', () => {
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
    const state = {
      token: (): Response | Promise<Response> => json({ access_token: 'at-new', refresh_token: 'rt-new', token_type: 'Bearer', expires_in: 3600 }),
      registrations: 0,
      fetches: 0,
    };
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      state.fetches += 1;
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
        return await state.token();
      }
      return new Response('nope', { status: 404 });
    }) as typeof fetch;
    let n = 0;
    const random = (bytes: number) => new Uint8Array(bytes).fill(++n);
    const oauth = new McpOAuth(store, box, { fetch: fetchImpl, now: () => clock.now, random });
    const addServer = (id: string, overrides: Partial<Parameters<typeof store.mcpServers.save>[0]> = {}) => {
      store.mcpServers.save({ id, name: id, slug: id, transport: 'http', url: MCP, authMode: 'oauth', command: null, args: [], defaultScope: 'all_agents', entries: [], ...overrides });
    };
    const stateOf = async (id: string, origin = ORIGIN) => new URL((await oauth.start(id, origin)).authorizationUrl).searchParams.get('state')!;
    const signIn = async (id: string) => {
      await oauth.finish({ state: await stateOf(id), code: 'c1' });
      calls.length = 0;
    };
    const code = async (work: () => Promise<unknown>) => work().then(() => 'none', (error: { code: string }) => error.code);
    return { store, box, oauth, clock, calls, state, addServer, stateOf, signIn, code };
  }

  describe('start and finish', () => {
    it('signs in once with sealed tokens; unknown, used, expired or refused state never exchanges', async () => {
      const { store, oauth, addServer, stateOf, code, calls } = setup();
      addServer('s1');
      const state = await stateOf('s1');
      expect(await code(() => oauth.finish({ state, code: 'abc', expectedServerId: 's2' }))).toBe('invalid');
      expect(calls).toEqual([]);
      expect(await oauth.finish({ state, code: 'abc', expectedServerId: 's1' })).toEqual({ serverId: 's1' });
      expect(calls[0]!.body.get('code_verifier')).toBeTruthy();
      expect(calls[0]!.body.get('redirect_uri')).toBe(CALLBACK);
      expect(store.mcpServers.get('s1')!.oauth).toMatchObject({ status: 'connected', clientRegistration: 'dynamic', expiresAt: 1_000_000 + 3_600_000 });
      expect(store.mcpServers.oauthMeta('s1')).toMatchObject({ grantedAt: 1_000_000, obtainedAt: 1_000_000, expiresAt: 1_000_000 + 3_600_000 });
      expect(JSON.stringify(store.mcpServers.secretRows('s1'))).not.toContain('at-new');
      expect(await code(() => oauth.finish({ state, code: 'abc' }))).toBe('notFound');

      {
        const { oauth, clock, addServer, stateOf, code, calls } = setup();
        addServer('s1');
        expect(await code(() => oauth.finish({ state: 'nope', code: 'x' }))).toBe('notFound');
        const expired = await stateOf('s1');
        clock.now += 10 * 60_000;
        expect(await code(() => oauth.finish({ state: expired, code: 'x' }))).toBe('notFound');
        expect(await code(async () => oauth.finish({ state: await stateOf('s1'), error: 'access_denied' }))).toBe('failed');
        expect(calls).toHaveLength(0);
      }
    });

    it('bounds pending sign-ins at 8 without network calls on overflow and lets a second start replace the first', async () => {
      const { oauth, state, addServer, stateOf, code } = setup();
      for (let i = 1; i <= 9; i += 1) addServer(`s${i}`);
      const first = await stateOf('s1');
      const replaced = await stateOf('s1');
      expect(await code(() => oauth.finish({ state: first, code: 'x' }))).toBe('notFound');
      for (let i = 2; i <= 8; i += 1) await stateOf(`s${i}`);
      const fetchesBefore = state.fetches;
      const regsBefore = state.registrations;
      expect(await code(() => oauth.start('s9', ORIGIN))).toBe('conflict');
      expect(state.fetches).toBe(fetchesBefore);
      expect(state.registrations).toBe(regsBefore);
      // Re-starting an already-pending server at capacity still replaces its own entry.
      const replacedAgain = await stateOf('s1');
      expect(await code(() => oauth.finish({ state: replaced, code: 'x' }))).toBe('notFound');
      expect(await code(() => oauth.finish({ state: replacedAgain, code: 'x' }))).toBe('none');
    });

    it('rejects finish when server url or authMode changes before or during token exchange', async () => {
      const { oauth, store, state, calls, addServer, stateOf, code } = setup();
      addServer('s1');
      const beforeChange = await stateOf('s1');
      addServer('s1', { url: 'https://other.example.com/mcp' });
      expect(await code(() => oauth.finish({ state: beforeChange, code: 'c1' }))).toBe('notFound');
      expect(calls).toHaveLength(0);
      expect(store.mcpServers.get('s1')!.oauth).toBeNull();

      // Mutate url while exchange is in flight.
      addServer('s1', { url: MCP });
      const duringUrlEdit = await stateOf('s1');
      let release!: (res: Response) => void;
      state.token = () => new Promise<Response>((resolve) => {
        release = resolve;
      });
      const pendingEdit = code(() => oauth.finish({ state: duringUrlEdit, code: 'c2' }));
      await Promise.resolve();
      addServer('s1', { url: 'https://moved.example.com/mcp' });
      release(json({ access_token: 'at-stale', refresh_token: 'rt-stale', token_type: 'Bearer', expires_in: 3600 }));
      expect(await pendingEdit).toBe('notFound');
      expect(store.mcpServers.get('s1')!.oauth).toBeNull();
      expect(store.mcpServers.secretRows('s1')).toEqual([]);

      // Remove server while exchange is in flight.
      addServer('s2');
      const duringDelete = await stateOf('s2');
      const pendingDelete = code(() => oauth.finish({ state: duringDelete, code: 'c3' }));
      await Promise.resolve();
      store.mcpServers.remove('s2');
      release(json({ access_token: 'at-gone', refresh_token: 'rt-gone', token_type: 'Bearer', expires_in: 3600 }));
      expect(await pendingDelete).toBe('notFound');
    });

    it('drops a stale refresh_token on a fresh finish that returns only an access_token while preserving client_secret', async () => {
      const { oauth, store, box, state, addServer, stateOf } = setup();
      addServer('s1');
      store.mcpServers.saveOauth(
        's1',
        { status: 'connected', issuer: null, authorizationEndpoint: AS.authorization_endpoint, tokenEndpoint: AS.token_endpoint, registrationEndpoint: null, resource: MCP, clientId: 'mine', clientRegistration: 'manual', redirectUri: CALLBACK, scope: null, grantedAt: 1, obtainedAt: 1, expiresAt: 2, lastError: null },
        [
          { key: 'client_secret', secret: box.seal('s1:oauth:client_secret', 'cs-1') },
          { key: 'refresh_token', secret: box.seal('s1:oauth:refresh_token', 'rt-old') },
        ],
      );
      state.token = () => json({ access_token: 'at-fresh', token_type: 'Bearer', expires_in: 3600 });
      await oauth.finish({ state: await stateOf('s1'), code: 'c1' });
      const keys = store.mcpServers.secretRows('s1').map((row) => row.key);
      expect(keys).toEqual(['access_token', 'client_secret']);
    });

    it('only https or loopback redirect origins are allowed, and registration repeats only when the origin changes', async () => {
      const { oauth, addServer, code } = setup();
      addServer('s1');
      for (const origin of ['http://relay.example.com', `${ORIGIN}/app`, `${ORIGIN}/`, 'https://u:p@relay.example.com', 'nonsense']) {
        expect(await code(() => oauth.start('s1', origin))).toBe('invalid');
      }
      expect(await code(() => oauth.start('s1', 'http://localhost:5173'))).toBe('none');

      {
        const { store, oauth, state, addServer, signIn, stateOf } = setup();
        addServer('s1');
        await signIn('s1');
        await stateOf('s1');
        expect(state.registrations).toBe(1);
        await stateOf('s1', 'https://other.example.com');
        expect(state.registrations).toBe(2);

        addServer('s2');
        store.mcpServers.saveOauth('s2', { status: 'auth_required', issuer: null, authorizationEndpoint: null, tokenEndpoint: null, registrationEndpoint: null, resource: null, clientId: 'mine', clientRegistration: 'manual', redirectUri: null, scope: null, grantedAt: null, obtainedAt: null, expiresAt: null, lastError: null }, []);
        const url = new URL((await oauth.start('s2', ORIGIN)).authorizationUrl);
        expect(url.searchParams.get('client_id')).toBe('mine');
        expect(state.registrations).toBe(2);
      }
    });

    it('disconnecting, during a token exchange or after, forgets the sign-in and any pending one', async () => {
      const { oauth, store, state, addServer, stateOf, code } = setup();
      addServer('s1');
      const pending = await stateOf('s1');
      let release!: (res: Response) => void;
      state.token = () => new Promise<Response>((resolve) => {
        release = resolve;
      });
      const finishing = code(() => oauth.finish({ state: pending, code: 'c1' }));
      await Promise.resolve();
      oauth.disconnect('s1');
      release(json({ access_token: 'at-revoked', refresh_token: 'rt-revoked', token_type: 'Bearer', expires_in: 3600 }));
      expect(await finishing).toBe('notFound');
      expect(store.mcpServers.get('s1')!.oauth).toBeNull();
      expect(store.mcpServers.secretRows('s1')).toEqual([]);

      {
        const { oauth, store, addServer, signIn, stateOf, code } = setup();
        addServer('s1');
        await signIn('s1');
        const pending = await stateOf('s1');
        expect(oauth.disconnect('s1')).toBe(true);
        expect(store.mcpServers.secretRows('s1')).toEqual([]);
        expect(await code(() => oauth.finish({ state: pending, code: 'x' }))).toBe('notFound');
      }
    });

  });

  describe('ensureFresh', () => {
    const MIN = 5 * 60_000;

    it('six concurrent callers share one refresh, and the rotated token is stored with the new one', async () => {
      const { oauth, addServer, signIn, clock, calls, state, store } = setup();
      addServer('s1');
      await signIn('s1');
      const initialGrantedAt = store.mcpServers.oauthMeta('s1')!.grantedAt;
      clock.now += 3_500_000;
      state.token = () => json({ access_token: 'at-2', refresh_token: 'rt-2', token_type: 'bearer', expires_in: 3600 });
      const tokens = await Promise.all(Array.from({ length: 6 }, () => oauth.ensureFresh('s1', MIN)));
      expect(tokens).toEqual(Array(6).fill('at-2'));
      expect(calls).toHaveLength(1);
      expect(calls[0]!.body.get('refresh_token')).toBe('rt-new');
      expect(store.mcpServers.oauthMeta('s1')).toMatchObject({
        grantedAt: initialGrantedAt,
        obtainedAt: 1_000_000 + 3_500_000,
        expiresAt: 1_000_000 + 3_500_000 + 3_600_000,
      });
      state.token = () => json({ access_token: 'at-3', token_type: 'bearer' });
      clock.now += 3_500_000;
      await oauth.ensureFresh('s1', MIN);
      expect(calls[1]!.body.get('refresh_token')).toBe('rt-2');
      expect(store.mcpServers.get('s1')!.oauth).toMatchObject({ status: 'connected', expiresAt: null });
      await oauth.ensureFresh('s1', MIN);
      expect(calls).toHaveLength(2);
    });

    it('a token is served while it is usable: a refused, missing or failing refresh never hands out an expired one', async () => {
      const { oauth, addServer, signIn, clock, calls, state, store } = setup();
      addServer('s1');
      await signIn('s1');
      clock.now += 3_500_000;
      state.token = () => json({ error: 'invalid_grant' }, 400);
      expect(await oauth.ensureFresh('s1', MIN)).toBeNull();
      expect(store.mcpServers.get('s1')!.oauth!.status).toBe('auth_required');
      expect(await oauth.ensureFresh('s1', MIN)).toBeNull();
      expect(calls).toHaveLength(1);

      {
        const { oauth, addServer, signIn, clock, calls, state, store } = setup();
        state.token = () => json({ access_token: 'at-solo', token_type: 'Bearer', expires_in: 3600 });
        addServer('s1');
        await signIn('s1');
        clock.now += 3_500_000;
        expect(await oauth.ensureFresh('s1', MIN)).toBe('at-solo');
        expect(store.mcpServers.get('s1')!.oauth!.status).toBe('connected');
        clock.now += 200_000;
        expect(await oauth.ensureFresh('s1', MIN)).toBeNull();
        expect(store.mcpServers.get('s1')!.oauth!.status).toBe('auth_required');
        expect(calls).toHaveLength(0);
      }

      {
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
      }
    });

    it('disconnect during an in-flight refresh drops the flight and never resurrects tokens or returns the old one', async () => {
      const { oauth, addServer, signIn, clock, state, store } = setup();
      addServer('s1');
      await signIn('s1');
      clock.now += 3_500_000;
      let release!: (res: Response) => void;
      state.token = () => new Promise<Response>((resolve) => {
        release = resolve;
      });
      const inFlight = oauth.ensureFresh('s1', MIN);
      await Promise.resolve();
      expect(oauth.disconnect('s1')).toBe(true);
      // Subsequent ensureFresh does not await the stale flight.
      expect(await oauth.ensureFresh('s1', MIN)).toBeNull();
      release(json({ access_token: 'at-resurrect', refresh_token: 'rt-resurrect', token_type: 'Bearer', expires_in: 3600 }));
      expect(await inFlight).toBeNull();
      expect(store.mcpServers.get('s1')!.oauth).toBeNull();
      expect(store.mcpServers.secretRows('s1')).toEqual([]);

      // Same when the in-flight refresh hits a transient 503 while the old token was not yet expired.
      state.token = () => json({ access_token: 'at-new', refresh_token: 'rt-new', token_type: 'Bearer', expires_in: 3600 });
      await signIn('s1');
      clock.now += 3_500_000;
      state.token = () => new Promise<Response>((resolve) => {
        release = resolve;
      });
      const inFlightTransient = oauth.ensureFresh('s1', MIN);
      await Promise.resolve();
      oauth.disconnect('s1');
      release(new Response('', { status: 503 }));
      expect(await inFlightTransient).toBeNull();
    });

    it('in-flight refresh skips writing when the server is deleted, its url changes, or a newer sign-in finishes', async () => {
      const { oauth, addServer, signIn, stateOf, clock, state, store } = setup();
      let release!: (res: Response) => void;
      const deferToken = () => new Promise<Response>((resolve) => {
        release = resolve;
      });

      // 1. Server deleted mid-refresh: no FK error, returns null.
      addServer('s1');
      await signIn('s1');
      clock.now += 3_500_000;
      state.token = deferToken;
      const delFlight = oauth.ensureFresh('s1', MIN);
      await Promise.resolve();
      store.mcpServers.remove('s1');
      release(json({ access_token: 'at-del', refresh_token: 'rt-del', token_type: 'Bearer', expires_in: 3600 }));
      expect(await delFlight).toBeNull();
      expect(store.mcpServers.get('s1')).toBeUndefined();

      // 2. Server URL edited mid-refresh: skips saveOauth, returns null.
      state.token = () => json({ access_token: 'at-1', refresh_token: 'rt-1', token_type: 'Bearer', expires_in: 3600 });
      addServer('s2');
      await signIn('s2');
      const beforeEdit = store.mcpServers.oauthMeta('s2')!.obtainedAt;
      clock.now += 3_500_000;
      state.token = deferToken;
      const editFlight = oauth.ensureFresh('s2', MIN);
      await Promise.resolve();
      addServer('s2', { url: 'https://other.example.com/mcp' });
      release(json({ access_token: 'at-2', refresh_token: 'rt-2', token_type: 'Bearer', expires_in: 3600 }));
      expect(await editFlight).toBeNull();
      expect(store.mcpServers.oauthMeta('s2')!.obtainedAt).toBe(beforeEdit);

      // 3. Newer finish() completes mid-refresh: old refresh does not overwrite new sign-in or clear a newer refresh flight.
      state.token = () => json({ access_token: 'at-old', refresh_token: 'rt-old', token_type: 'Bearer', expires_in: 3600 });
      addServer('s3');
      await signIn('s3');
      clock.now += 3_500_000;
      const pendingNew = await stateOf('s3');
      state.token = deferToken;
      const oldFlight = oauth.ensureFresh('s3', MIN);
      await Promise.resolve();
      const releaseOld = release;
      state.token = () => json({ access_token: 'at-newer', refresh_token: 'rt-newer', token_type: 'Bearer', expires_in: 3600 });
      await oauth.finish({ state: pendingNew, code: 'c-new' });
      expect(await oauth.ensureFresh('s3', MIN)).toBe('at-newer');
      // Start a second refresh flight before oldFlight finishes; oldFlight.finally must not clear the new flight.
      clock.now += 3_500_000;
      state.token = deferToken;
      const newFlight = oauth.ensureFresh('s3', MIN);
      await Promise.resolve();
      const releaseNew = release;
      releaseOld(json({ access_token: 'at-stale', refresh_token: 'rt-stale', token_type: 'Bearer', expires_in: 3600 }));
      expect(await oldFlight).toBeNull();
      // Concurrent caller still shares newFlight (proving oldFlight did not delete refreshing entry).
      const sharedNew = oauth.ensureFresh('s3', MIN);
      releaseNew(json({ access_token: 'at-final', refresh_token: 'rt-final', token_type: 'Bearer', expires_in: 3600 }));
      expect(await Promise.all([newFlight, sharedNew])).toEqual(['at-final', 'at-final']);
    });
  });
});
