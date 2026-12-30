import { expect, test } from 'vitest';
import { isPublicHostname, isWebhookWaiting, nextRecheckDelay, publicUrlCheck, splitAttention, suggestPublicUrl } from './host-webhooks';

const at = (href: string) => { const url = new URL(href); return { protocol: url.protocol, hostname: url.hostname, origin: url.origin }; };

test('suggests only an https origin on a public host', () => {
  expect(suggestPublicUrl(at('https://relay.acme.dev/projects'))).toBe('https://relay.acme.dev');
  for (const href of ['http://relay.acme.dev', 'https://localhost:4170', 'https://192.168.1.4', 'https://box.ts.net']) expect(suggestPublicUrl(at(href))).toBeNull();
  expect(isPublicHostname('relay.')).toBe(false);
});

test('validates the Public URL like the server: blank clears, a bare https origin passes, anything else says why', () => {
  expect(publicUrlCheck('  ')).toEqual({ value: null, problem: null });
  expect(publicUrlCheck(' https://relay.acme.dev/ ')).toEqual({ value: 'https://relay.acme.dev', problem: null });
  expect(publicUrlCheck('http://relay.acme.dev').problem).toContain('https://');
  expect(publicUrlCheck('https://relay.acme.dev/app').problem).toContain('path');
});

test('re-checks every 2 s and stops after 30 s', () => {
  expect(nextRecheckDelay(0)).toBe(2_000);
  expect(nextRecheckDelay(14)).toBe(2_000);
  expect(nextRecheckDelay(15)).toBeNull();
});

test('repositories still connecting are waiting, not failing, exactly as the server summary lists them', () => {
  const connecting = { repo: 'acme/web', state: 'pending', problem: null };
  const failed = { repo: 'acme/api', state: 'registered', problem: 'delivery_failed' };
  const noAdmin = { repo: 'acme/pay', state: 'blocked', problem: 'no_admin' };
  expect(splitAttention([connecting, failed, noAdmin])).toEqual({ waiting: [connecting], problems: [failed, noAdmin] });
  const url = 'https://relay.acme.dev/api/webhooks/github';
  expect(isWebhookWaiting({ url, state: 'pending', attention: [connecting, failed] })).toBe(true);
  expect(isWebhookWaiting({ url, state: 'pending', attention: [failed] })).toBe(false);
  expect(isWebhookWaiting({ url, state: 'blocked', attention: [noAdmin] })).toBe(false);
  expect(isWebhookWaiting({ url: null, state: 'pending', attention: [connecting] })).toBe(false);
});
