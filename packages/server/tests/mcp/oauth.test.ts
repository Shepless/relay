import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { authorizationUrl, codeChallenge, discover, exchange, OAuthError, randomToken, refresh, register, type OAuthEndpoints } from '../../src/mcp/oauth-client.js';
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
    it('follows the resource_metadata hint and reads the challenge scope', async () => {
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
    });

    it('falls back to the well-known path, then the openid-configuration document', async () => {
      const { deps } = script({
        [`POST ${MCP}`]: unauthorized('Bearer scope=""'),
        [`GET ${PRM_URL}`]: json(PRM),
        'GET https://auth.example.com/.well-known/openid-configuration': json(AS),
      });
      const found = await discover(deps, MCP);
      expect(found.tokenEndpoint).toBe(AS.token_endpoint);
      expect(found.scope).toBeNull();
    });

    it('uses the MCP origin as issuer when no resource metadata exists', async () => {
      const issuer = { ...AS, issuer: 'https://mcp.example.com', authorization_endpoint: 'https://mcp.example.com/authorize', token_endpoint: 'https://mcp.example.com/token', registration_endpoint: undefined };
      const { deps } = script({
        [`POST ${MCP}`]: unauthorized(),
        'GET https://mcp.example.com/.well-known/oauth-authorization-server': json(issuer),
      });
      const found = await discover(deps, MCP);
      expect(found.authorizationEndpoint).toBe('https://mcp.example.com/authorize');
      expect(found.registrationEndpoint).toBeNull();
      expect(found.resource).toBe(MCP);
    });

    it.each(['https://other.example.com/mcp', 'https://', 'https:/', 'https://mcp.example.com/mc'])('refuses metadata for resource %s', async (resource) => {
      const { deps } = script({ [`POST ${MCP}`]: unauthorized(), [`GET ${PRM_URL}`]: json({ ...PRM, resource }) });
      await expect(discover(deps, MCP)).rejects.toThrow('does not belong');
    });

    it('accepts a path-prefix resource for an MCP URL with a query', async () => {
      const url = `${MCP}?tenant=a`;
      const { deps } = script({ [`POST ${url}`]: unauthorized(), [`GET ${PRM_URL}`]: json({ ...PRM, resource: 'https://mcp.example.com/' }), [`GET ${AS_URL}`]: json(AS) });
      expect((await discover(deps, url)).resource).toBe('https://mcp.example.com/');
    });

    it.each([
      ['no S256', { ...AS, code_challenge_methods_supported: ['plain'] }, 'does not support PKCE S256'],
      ['no methods listed', { ...AS, code_challenge_methods_supported: undefined }, 'does not support PKCE S256'],
      ['public http token endpoint', { ...AS, token_endpoint: 'http://auth.example.com/token' }, 'insecure OAuth endpoint'],
      ['no token endpoint', { ...AS, token_endpoint: undefined }, 'does not advertise OAuth sign-in'],
    ])('refuses %s', async (_label, meta, message) => {
      const { deps } = script({ [`POST ${MCP}`]: unauthorized(), [`GET ${PRM_URL}`]: json(PRM), [`GET ${AS_URL}`]: json(meta) });
      await expect(discover(deps, MCP)).rejects.toThrow(message);
    });

    it('refuses resource metadata that does not name its resource', async () => {
      const { deps } = script({ [`POST ${MCP}`]: unauthorized(), [`GET ${PRM_URL}`]: json({ ...PRM, resource: undefined }), [`GET ${AS_URL}`]: json(AS) });
      await expect(discover(deps, MCP)).rejects.toThrow('does not belong');
    });

    it.each(['https://auth.example.com/', 'https://evil.example.com', undefined])('refuses authorization metadata whose issuer is %s', async (issuer) => {
      const { deps } = script({ [`POST ${MCP}`]: unauthorized(), [`GET ${PRM_URL}`]: json(PRM), [`GET ${AS_URL}`]: json({ ...AS, issuer }) });
      await expect(discover(deps, MCP)).rejects.toThrow('advertised issuer');
    });

    it.each([
      ['loopback token endpoint', { ...AS, token_endpoint: 'http://127.0.0.1:9/token' }],
      ['IMDS registration endpoint', { ...AS, registration_endpoint: 'https://169.254.169.254/register' }],
      ['AWS IPv6 IMDS authorization endpoint', { ...AS, authorization_endpoint: 'https://[fd00:ec2::254]/authorize' }],
    ])('refuses a remote server advertising a %s', async (_label, meta) => {
      const { deps } = script({ [`POST ${MCP}`]: unauthorized(), [`GET ${PRM_URL}`]: json(PRM), [`GET ${AS_URL}`]: json(meta) });
      await expect(discover(deps, MCP)).rejects.toThrow('insecure OAuth endpoint');
    });

    it('never fetches a metadata hint or issuer on a link-local or loopback address for a remote server', async () => {
      const imds = 'http://169.254.169.254/meta';
      const hinted = script({ [`POST ${MCP}`]: unauthorized(`Bearer resource_metadata="${imds}"`), [`GET ${PRM_URL}`]: json({ ...PRM, authorization_servers: ['http://127.0.0.1:9'] }) });
      await expect(discover(hinted.deps, MCP)).rejects.toThrow('does not advertise OAuth sign-in');
      expect(hinted.calls.map((c) => c.url)).not.toContain(imds);
      expect(hinted.calls.some((c) => c.url.includes('127.0.0.1'))).toBe(false);
    });

    it('allows loopback OAuth endpoints only for a loopback MCP server', async () => {
      const local = 'http://127.0.0.1:8123/mcp';
      const meta = { ...AS, issuer: 'http://127.0.0.1:8123', authorization_endpoint: 'http://127.0.0.1:8123/authorize', token_endpoint: 'http://127.0.0.1:8123/token', registration_endpoint: undefined };
      const { deps } = script({ [`POST ${local}`]: unauthorized(), 'GET http://127.0.0.1:8123/.well-known/oauth-authorization-server': json(meta) });
      expect((await discover(deps, local)).tokenEndpoint).toBe('http://127.0.0.1:8123/token');
    });

    it('reports a server with no OAuth metadata at all', async () => {
      await expect(discover(script({ [`POST ${MCP}`]: unauthorized() }).deps, MCP)).rejects.toThrow('does not advertise OAuth sign-in');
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

    it('draws 32 random bytes as base64url', () => {
      expect(randomToken((n) => new Uint8Array(n).fill(251))).toBe(Buffer.alloc(32, 251).toString('base64url'));
    });
  });

  describe('register', () => {
    it('registers a public client with the redirect URI', async () => {
      const { calls, deps } = script({ [`POST ${AS.registration_endpoint}`]: json({ client_id: 'dyn-1' }, 201) });
      expect(await register(deps, endpoints, 'https://relay.example.com/cb')).toEqual({ clientId: 'dyn-1' });
      expect(JSON.parse(calls[0]?.init.body as string)).toEqual({
        client_name: 'Relay',
        redirect_uris: ['https://relay.example.com/cb'],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      });
    });

    it('asks for a manual client ID when registration is not offered', async () => {
      await expect(register(script({}).deps, { ...endpoints, registrationEndpoint: null }, 'https://x/cb')).rejects.toThrow('needs a client ID');
    });

    it('refuses an answer without a client_id', async () => {
      const { deps } = script({ [`POST ${AS.registration_endpoint}`]: json({ error: 'x' }, 400) });
      await expect(register(deps, endpoints, 'https://x/cb')).rejects.toThrow('refused to register');
    });
  });

  describe('exchange', () => {
    const grant = { code: 'the-code', redirectUri: 'https://relay.example.com/cb', verifier: 'the-verifier' };

    it('posts the code with PKCE verifier and resource, and reads the tokens', async () => {
      const { calls, deps } = script({ [`POST ${AS.token_endpoint}`]: json({ access_token: 'at', token_type: 'Bearer', refresh_token: 'rt', expires_in: 3600 }) });
      expect(await exchange(deps, endpoints, client, grant)).toEqual({ accessToken: 'at', refreshToken: 'rt', expiresInSeconds: 3600 });
      expect(Object.fromEntries(bodyOf(calls[0] as Call))).toEqual({
        grant_type: 'authorization_code', code: 'the-code', redirect_uri: grant.redirectUri, code_verifier: 'the-verifier', client_id: 'client-1', resource: MCP,
      });
    });

    it('authenticates a confidential client with Basic, or in the body when only client_secret_post is listed', async () => {
      const ok = json({ access_token: 'at', token_type: 'bearer' });
      const basic = script({ [`POST ${AS.token_endpoint}`]: ok });
      await exchange(basic.deps, endpoints, { clientId: 'c', clientSecret: 's' }, grant);
      expect((basic.calls[0]?.init.headers as Record<string, string>).authorization).toBe(`Basic ${Buffer.from('c:s').toString('base64')}`);
      expect(bodyOf(basic.calls[0] as Call).has('client_id')).toBe(false);
      const post = script({ [`POST ${AS.token_endpoint}`]: ok });
      await exchange(post.deps, { ...endpoints, tokenAuthMethods: ['client_secret_post'] }, { clientId: 'c', clientSecret: 's' }, grant);
      expect(Object.fromEntries(bodyOf(post.calls[0] as Call))).toMatchObject({ client_id: 'c', client_secret: 's' });
    });

    it('rejects a non-bearer token and reports only the error code, never the body', async () => {
      const wrongType = script({ [`POST ${AS.token_endpoint}`]: json({ access_token: 'at', token_type: 'mac' }) });
      await expect(exchange(wrongType.deps, endpoints, client, grant)).rejects.toThrow('usable access token');
      const refused = script({ [`POST ${AS.token_endpoint}`]: json({ error: 'invalid_grant', error_description: 'the-code the-verifier sekret-value' }, 400) });
      const error = await exchange(refused.deps, endpoints, { clientId: 'c', clientSecret: 'sekret-value' }, grant).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(OAuthError);
      expect((error as Error).message).toBe('Sign-in was refused (invalid_grant)');
    });
  });

  describe('refresh', () => {
    const run = (response: Response | (() => Response)) => {
      const { calls, deps } = script({ [`POST ${AS.token_endpoint}`]: response });
      return refresh(deps, endpoints, client, 'old-rt').then((outcome) => ({ outcome, calls }));
    };

    it('returns a rotated refresh token and sends the refresh grant', async () => {
      const { outcome, calls } = await run(json({ access_token: 'at2', token_type: 'Bearer', refresh_token: 'rt2', expires_in: 60 }));
      expect(outcome).toEqual({ kind: 'ok', tokens: { accessToken: 'at2', refreshToken: 'rt2', expiresInSeconds: 60 } });
      expect(Object.fromEntries(bodyOf(calls[0] as Call))).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'old-rt', resource: MCP });
    });

    it('reports no rotated token when the server issues none', async () => {
      const { outcome } = await run(json({ access_token: 'at2', token_type: 'bearer' }));
      expect(outcome).toEqual({ kind: 'ok', tokens: { accessToken: 'at2', refreshToken: null, expiresInSeconds: null } });
    });

    it.each([
      ['invalid_grant', () => json({ error: 'invalid_grant' }, 400), 'reauthorise'],
      ['401', () => json({}, 401), 'reauthorise'],
      ['503', () => json({}, 503), 'transient'],
      ['429', () => json({}, 429), 'transient'],
      ['malformed 200', () => json({ nothing: true }), 'transient'],
      ['network failure', () => { throw new TypeError('fetch failed old-rt'); }, 'transient'],
    ])('classifies %s as %s', async (_label, response, kind) => {
      expect((await run(response)).outcome).toEqual({ kind });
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
    it('signs in once: the state is single use, tokens are sealed and the status connected', async () => {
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
      store.mcpServers.saveOauth('s2', { status: 'auth_required', issuer: null, authorizationEndpoint: null, tokenEndpoint: null, registrationEndpoint: null, resource: null, clientId: 'mine', clientRegistration: 'manual', redirectUri: null, scope: null, grantedAt: null, obtainedAt: null, expiresAt: null, lastError: null }, []);
      const url = new URL((await oauth.start('s2', ORIGIN)).authorizationUrl);
      expect(url.searchParams.get('client_id')).toBe('mine');
      expect(state.registrations).toBe(2);
    });

    it('updates grantedAt on a second interactive sign-in', async () => {
      const { store, clock, addServer, signIn } = setup();
      addServer('s1');
      await signIn('s1');
      const first = store.mcpServers.oauthMeta('s1')!.grantedAt;
      clock.now += 60_000;
      await signIn('s1');
      expect(store.mcpServers.oauthMeta('s1')).toMatchObject({ grantedAt: first! + 60_000, obtainedAt: first! + 60_000 });
    });

    it('a disconnect during the token exchange aborts that sign-in without saving tokens', async () => {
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

    it('a sign-in with no refresh token keeps serving its unexpired token and only needs a new sign-in once it expires', async () => {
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
