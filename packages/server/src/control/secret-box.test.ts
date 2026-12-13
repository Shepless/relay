import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { loadIntegrationKey, maskSecretHint, SecretBox } from './secret-box';

const SECRET = 'dckr_pat_SENTINEL_a1b2';

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'relay-secret-box-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the host key is made once, 32 bytes, owner-only, and a key of the wrong size is refused', async () => {
  const dir = home();
  const key = await loadIntegrationKey(dir);
  expect(key).toHaveLength(32);
  expect(statSync(join(dir, 'integrations.key')).mode & 0o777).toBe(0o600);
  expect(await loadIntegrationKey(dir)).toEqual(key);

  const short = home();
  writeFileSync(join(short, 'integrations.key'), Buffer.alloc(16));
  await expect(loadIntegrationKey(short)).rejects.toThrow(/exactly 32 bytes; it holds 16/);
});

test('a sealed secret opens only for its own row and key: a fresh IV each time, tampering and swapped rows read as unreadable', async () => {
  const box = new SecretBox(await loadIntegrationKey(home()));
  const first = box.seal('conn-a', SECRET);
  const again = box.seal('conn-a', SECRET);
  expect(first).toMatchObject({ keyVersion: 1, hint: '••••a1b2' });
  expect(Buffer.from(first.blob).subarray(0, 12)).not.toEqual(Buffer.from(again.blob).subarray(0, 12));
  expect(Buffer.from(first.blob).toString('latin1')).not.toContain('SENTINEL');
  expect(box.open('conn-a', first.blob, 1)).toBe(SECRET);

  const tampered = Buffer.from(first.blob);
  tampered[tampered.length - 1]! ^= 1;
  expect(box.open('conn-a', tampered, 1)).toBeNull();
  expect(box.open('conn-b', first.blob, 1)).toBeNull();
  expect(box.open('conn-a', first.blob, 2)).toBeNull();
  expect(box.open('conn-a', new Uint8Array(4), 1)).toBeNull();
  // restored onto a host with another key: unreadable, never a crash
  expect(new SecretBox(await loadIntegrationKey(home())).open('conn-a', first.blob, 1)).toBeNull();
});

test('the hint shows the last 4 characters only of a secret long enough to spare them', () => {
  expect(maskSecretHint('12345678')).toBe('••••5678');
  expect(maskSecretHint('1234567')).toBe('••••');
});

test('namespaces isolate AAD across tables while preserving default integration_connection decryption', async () => {
  const key = await loadIntegrationKey(home());
  const defaultBox = new SecretBox(key);
  const explicitIntegrationBox = new SecretBox(key, 1, 'integration_connection');
  const subscriptionBox = new SecretBox(key, 1, 'subscription_secret');

  const integrationSealed = defaultBox.seal('conn-a', SECRET);
  expect(explicitIntegrationBox.open('conn-a', integrationSealed.blob, 1)).toBe(SECRET);
  expect(subscriptionBox.open('conn-a', integrationSealed.blob, 1)).toBeNull();

  const subSealed = subscriptionBox.seal('claude:CLAUDE_CODE_OAUTH_TOKEN', SECRET);
  expect(subscriptionBox.open('claude:CLAUDE_CODE_OAUTH_TOKEN', subSealed.blob, 1)).toBe(SECRET);
  // Cross-namespace and cross-row AAD mismatches are rejected.
  expect(defaultBox.open('claude:CLAUDE_CODE_OAUTH_TOKEN', subSealed.blob, 1)).toBeNull();
  expect(subscriptionBox.open('codex:CLAUDE_CODE_OAUTH_TOKEN', subSealed.blob, 1)).toBeNull();
  expect(subscriptionBox.open('claude:ANTHROPIC_API_KEY', subSealed.blob, 1)).toBeNull();
});
