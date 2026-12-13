import { generateKeyPairSync, sign } from 'node:crypto';
import { expect, test } from 'vitest';
import { cloudflareAccessProvider } from './cloudflare';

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
