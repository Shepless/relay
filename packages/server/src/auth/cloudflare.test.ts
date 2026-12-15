import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, test, vi } from 'vitest';
import { cloudflareAccessProvider, fetchCerts, testCloudflareCerts } from './cloudflare';

const TEAM = 'team.cloudflareaccess.com';
const NOW = 1_800_000_000_000;
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });

const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');

function jwt(claims: object): string {
  const unsigned = `${part({ alg: 'RS256', kid: 'k1' })}.${part(claims)}`;
  return `${unsigned}.${sign('sha256', Buffer.from(unsigned), keys.privateKey).toString('base64url')}`;
}

const claims = { iss: `https://${TEAM}`, aud: ['aud-main'], sub: 'owner-1', email: 'Owner@Example.com', exp: NOW / 1000 + 60 };

const providerWith = (extra: { audience: string | readonly string[]; allowedEmails?: readonly string[] }) =>
  cloudflareAccessProvider({
    teamDomain: TEAM,
    loadKeys: async () => [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'k1' }],
    now: () => NOW,
    ...extra,
  });

const admits = async (provider: ReturnType<typeof providerWith>, token: object): Promise<boolean> =>
  (await provider.authenticate({ headers: { 'cf-access-jwt-assertion': jwt(token) }, remoteAddress: '203.0.113.9' })) !== null;

test('any one of several audience tags admits a token, and a tag outside the set does not', async () => {
  const provider = providerWith({ audience: [' aud-main ', 'aud-preview', ''] });
  expect(await admits(provider, claims)).toBe(true);
  expect(await admits(provider, { ...claims, aud: ['other', 'aud-preview'] })).toBe(true);
  expect(await admits(provider, { ...claims, aud: 'aud-preview' })).toBe(true);
  expect(await admits(provider, { ...claims, aud: ['other'] })).toBe(false);
});

test('no usable audience tag is refused at construction', () => {
  expect(() => providerWith({ audience: [] })).toThrow(/audience/);
  expect(() => providerWith({ audience: ['  '] })).toThrow(/audience/);
});

test('an email allowlist admits listed emails case-insensitively and refuses unlisted or missing ones', async () => {
  const provider = providerWith({ audience: 'aud-main', allowedEmails: [' OWNER@example.com '] });
  expect(await admits(provider, claims)).toBe(true);
  expect(await admits(provider, { ...claims, email: 'intruder@example.com' })).toBe(false);
  expect(await admits(provider, { ...claims, email: undefined })).toBe(false);
  expect(await admits(provider, { ...claims, email: 42 })).toBe(false);
});

test('an empty or absent allowlist admits any verified identity, with or without an email', async () => {
  for (const allowedEmails of [undefined, [], [' ']]) {
    const provider = providerWith({ audience: 'aud-main', ...(allowedEmails ? { allowedEmails } : {}) });
    expect(await admits(provider, { ...claims, email: 'anyone@example.com' })).toBe(true);
    expect(await admits(provider, { ...claims, email: undefined })).toBe(true);
  }
});

test.each(['127.0.0.1', '10.0.0.5', 'printer.local', 'db.internal'])('keys are never fetched from a team domain of %j: the provider cannot decide, so nobody is let in', async (teamDomain) => {
  const provider = cloudflareAccessProvider({ teamDomain, audience: 'aud-main', now: () => NOW });
  await expect(provider.authenticate({ headers: { 'cf-access-jwt-assertion': jwt(claims) }, remoteAddress: '203.0.113.9' })).rejects.toThrow(/public team domain/);
});

describe('fetchCerts', () => {
  const URL = 'https://team.example.com/cdn-cgi/access/certs';

  test.each(['127.0.0.1', '10.0.0.5', '172.16.4.4', '192.168.1.1', '100.64.0.1', '169.254.169.254', 'fd00::1', 'fe80::1', '::1', '224.0.0.1'])(
    'refuses at connect time a name resolving to %s, even beside a public address (a rebinding answer)',
    async (address) => {
      const resolve = async () => [{ address: '104.16.0.1', family: 4 }, { address, family: address.includes(':') ? 6 : 4 }];
      await expect(fetchCerts(URL, { resolve })).rejects.toThrow(/private or local/);
    },
  );

  test('never follows a redirect', async () => {
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      if (init?.redirect === 'error') throw new TypeError('unexpected redirect');
      return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } });
    });
    await expect(fetchCerts(URL, { fetchImpl: fetchImpl as unknown as typeof fetch })).rejects.toThrow(/redirect/);
  });

  test('refuses a body over 256 KB, declared or streamed', async () => {
    const big = 'x'.repeat(256 * 1024 + 1);
    const streamed = async () => new Response(new Blob([big]).stream(), { status: 200 });
    const declared = async () => new Response(big, { status: 200, headers: { 'content-length': String(big.length) } });
    for (const fetchImpl of [streamed, declared]) {
      await expect(fetchCerts(URL, { fetchImpl: fetchImpl as unknown as typeof fetch })).rejects.toThrow(/larger than 262144/);
    }
  });
});

describe('testCloudflareCerts', () => {
  const publicIp = async (): Promise<string[]> => ['104.16.0.1'];
  const certs = async () => ({ status: 200, body: { keys: [{ kty: 'RSA', kid: 'a' }, { kty: 'EC', kid: 'b' }] } });

  test('counts the RSA signing keys of a public team domain, tolerating a pasted https:// and slash', async () => {
    expect(await testCloudflareCerts(' HTTPS://Team.CloudflareAccess.com/ ', { resolve: publicIp, fetchJson: certs })).toEqual({
      ok: true,
      url: 'https://team.cloudflareaccess.com/cdn-cgi/access/certs',
      keyCount: 1,
    });
  });

  test.each(['localhost', 'a.localhost', 'printer.local', 'db.internal', '127.0.0.1', '10.0.0.1', 'host:8080', 'user@host.com', 'a.com/path', 'single', ''])('%j is refused without any lookup', async (input) => {
    const resolve = vi.fn(publicIp);
    expect((await testCloudflareCerts(input, { resolve, fetchJson: certs })).ok).toBe(false);
    expect(resolve).not.toHaveBeenCalled();
  });

  test.each(['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fe80::1', 'fd00::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', 'not-an-ip'])('a name resolving to %s is refused, even beside a public address', async (address) => {
    const fetchJson = vi.fn(certs);
    const result = await testCloudflareCerts('team.example.com', { resolve: async () => ['104.16.0.1', address], fetchJson });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('private') });
    expect(fetchJson).not.toHaveBeenCalled();
  });

  test('a failing fetch, a bad status or an empty key set is reported, not thrown', async () => {
    const run = (fetchJson: () => Promise<{ status: number; body: unknown }>) => testCloudflareCerts('team.example.com', { resolve: publicIp, fetchJson });
    expect((await run(async () => ({ status: 404, body: null }))).error).toContain('404');
    expect((await run(async () => ({ status: 200, body: { keys: [] } }))).ok).toBe(false);
    expect((await run(async () => ({ status: 200, body: { keys: 'bad' } }))).error).toContain('no signing keys');
    expect((await run(async () => ({ status: 200, body: { keys: [null] } }))).error).toContain('no signing keys');
    expect((await run(async () => { throw new Error('redirect'); })).error).toBe('redirect');
  });
});
