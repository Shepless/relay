import type { IncomingMessage, ServerResponse } from 'node:http';
import { expect, test, vi } from 'vitest';
import { guardedHandler, type AuthProvider } from '../index';
import { openDatabase } from '@relay-v3/storage';
import { CodedError } from '../ws/project-served';
import { serve } from './fixture';
import { mcpOAuthRoutes } from './mcp-oauth';

const finish = vi.fn();
const base = () => serve(mcpOAuthRoutes({ finish }));
const nonceOf = (csp: string | null): string => /'nonce-([^']+)'/.exec(csp ?? '')?.[1] ?? '';

test('a completed sign-in answers 200 HTML that tells the opener, with no-store, referrer and per-response nonce CSP', async () => {
  finish.mockResolvedValue({ serverId: 's1' });
  const url = await base();
  const first = await fetch(`${url}/api/mcp/oauth/callback?state=st&code=c1`);
  expect(finish).toHaveBeenCalledWith({ state: 'st', code: 'c1' });
  expect(first.status).toBe(200);
  expect(first.headers.get('content-type')).toContain('text/html');
  expect(first.headers.get('cache-control')).toBe('no-store');
  expect(first.headers.get('referrer-policy')).toBe('no-referrer');
  const nonce = nonceOf(first.headers.get('content-security-policy'));
  const html = await first.text();
  expect(html).toContain(`<script nonce="${nonce}">`);
  expect(html).toContain('data-server="s1"');
  const second = await fetch(`${url}/api/mcp/oauth/callback?state=st&code=c1`);
  expect(nonceOf(second.headers.get('content-security-policy'))).not.toBe(nonce);
});

test('a refused sign-in answers 400 HTML and escapes the provider text', async () => {
  finish.mockRejectedValue(new CodedError('failed', 'Sign-in was refused (access_denied)'));
  const res = await fetch(`${await base()}/api/mcp/oauth/callback?state=st&error=access_denied&error_description=${encodeURIComponent('<script>alert(1)</script>')}`);
  expect(finish).toHaveBeenLastCalledWith({ state: 'st', error: 'access_denied' });
  expect(res.status).toBe(400);
  const html = await res.text();
  expect(html).not.toContain('<script>alert(1)');
  expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  expect(html).toContain('data-ok="false"');
});

test('the callback is not exempt from edge auth', async () => {
  const served = vi.fn();
  const deny: AuthProvider = { authenticate: async () => null } as unknown as AuthProvider;
  const out = { status: 0 };
  const res = { setHeader: () => res, writeHead: (status: number) => { out.status = status; return res; }, end: () => res };
  const req = { method: 'GET', url: '/api/mcp/oauth/callback?state=x&code=y', headers: {}, socket: { remoteAddress: '127.0.0.1' } } as unknown as IncomingMessage;
  await guardedHandler({ db: openDatabase(':memory:'), auth: deny, version: '3.0.0', serve: served })(req, res as unknown as ServerResponse);
  expect(out.status).toBe(401);
  expect(served).not.toHaveBeenCalled();
});
