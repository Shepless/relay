import { expect, test } from 'vitest';
import { migratedGlobalDb, storeAt } from './fixture';

test('host access starts local and undismissed, saves a patch, dismisses onboarding and resets to the local hatch, announcing each write', () => {
  const clock = { now: 5_000 };
  const announced: (readonly [string, string | number])[] = [];
  const { hostAccess } = storeAt(migratedGlobalDb(), clock, announced);

  expect(hostAccess.get()).toMatchObject({ listenMode: 'local', port: 4170, authMode: 'local', tokenBlob: null, tokenGeneration: 1, onboardingDismissedAt: null, updatedAt: 0 });

  const token = new Uint8Array([1, 2, 3]);
  const saved = hostAccess.save({ listenMode: 'network', authMode: 'token', tokenBlob: token, tokenKeyVersion: 1, tokenHint: 'rly_…abcd', previewDomain: 'p.example.com' });
  expect(saved).toMatchObject({ listenMode: 'network', authMode: 'token', tokenKeyVersion: 1, tokenHint: 'rly_…abcd', previewDomain: 'p.example.com', updatedAt: 5_000 });
  expect(new Uint8Array(saved.tokenBlob ?? [])).toEqual(token);
  expect(hostAccess.save({ port: 8080 })).toMatchObject({ port: 8080, authMode: 'token' }); // a field left out is kept

  hostAccess.dismissOnboarding(7_000);
  expect(hostAccess.get().onboardingDismissedAt).toBe(7_000);

  expect(hostAccess.reset()).toMatchObject({ listenMode: 'local', port: 4170, authMode: 'local', tokenBlob: null, tokenHint: null, previewDomain: 'p.example.com', onboardingDismissedAt: 7_000 });
  expect(announced).toEqual([['host_access', 1], ['host_access', 1], ['host_access', 1], ['host_access', 1]]);
});

test('a network listener without token or Cloudflare auth is rejected and leaves the row unchanged', () => {
  const { hostAccess } = storeAt(migratedGlobalDb(), { now: 1 });
  expect(() => hostAccess.save({ listenMode: 'network' })).toThrow(/needs token or Cloudflare/);
  expect(hostAccess.save({ listenMode: 'network', authMode: 'cloudflare' }).listenMode).toBe('network');
  expect(() => hostAccess.save({ authMode: 'local' })).toThrow(/needs token or Cloudflare/);
  expect(hostAccess.get().authMode).toBe('cloudflare');
});
