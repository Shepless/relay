import { describe, expect, it } from 'vitest';
import { authorizationUrl, codeChallenge, discover, exchange, OAuthError, randomToken, refresh, register, type OAuthEndpoints } from './oauth-client.js';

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
