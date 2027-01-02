import { openGlobalStore } from '@relay-v3/storage';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { CodedError } from '../../src/ws/project-served';
import { effectiveAccess, HostAccessService, MutableAuthProvider, type EnvOverrides } from '../../src/control/host-access';
import { SecretBox } from '../../src/control/secret-box';

const NO_ENV: EnvOverrides = { port: null, host: null, previewDomain: null, cloudflare: null };
const LOCAL = { headers: {}, remoteAddress: '127.0.0.1' };
const REMOTE = { headers: {}, remoteAddress: '203.0.113.9' };

/** A service over a real `global.db` and sealing box, with a fake listener that records where it was asked to bind. */
function setup(env: EnvOverrides = NO_ENV) {
  const { store, conn } = openGlobalStore(':memory:', () => 1_000);
  const announced: string[] = [];
  conn.onChange(({ table }) => void announced.push(table));
  const box = new SecretBox(randomBytes(32), 1, 'host_access');
  const auth = new MutableAuthProvider();
  const bound = { host: '127.0.0.1', port: 4170 };
  const live = {
    listen: vi.fn(async (host: string, port: number) => void Object.assign(bound, { host, port })),
    address: () => bound,
    rebind: vi.fn(async (host: string, port: number, commit: () => void) => {
      if (port === 1) throw new CodedError('failed', 'Could not listen on port 1: EACCES');
      commit();
      Object.assign(bound, { host, port });
    }),
  };
  const previews = { setNetwork: vi.fn(async () => undefined), vacatePort: vi.fn(async () => false) };
  const mux = { disconnectRemote: vi.fn() };
  const previewSockets = { disconnectRemote: vi.fn() };
  const testCerts = vi.fn(async (url: string) => ({ ok: true as const, url, keyCount: 2 }));
  const routeProber = { test: vi.fn(async (domain: string) => ({ ok: true, url: `https://preview-relay-check.${domain}/__relay_preview_ping`, status: 200 })) };
  const sessions = { revocations: store.revokedSessions, onLogout: vi.fn() };
  const service = new HostAccessService({ store: store.hostAccess, box, env, auth, sessions, live, previews, mux, previewSockets, testCerts, routeProber });
  return { service, store: store.hostAccess, announced, auth, live, previews, mux, previewSockets, testCerts, routeProber };
}

/** Signs in with `token` the way the unlock page does and returns the cookie the server set. */
async function unlock(auth: MutableAuthProvider, token: string): Promise<string> {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ token }))]), { headers: { 'content-type': 'application/json' }, socket: { remoteAddress: '203.0.113.9' } });
  let setCookie: unknown;
  const res = { writableEnded: false, destroyed: false, writeHead: (_status: number, headers: Record<string, unknown>) => (setCookie = headers['set-cookie'], { end: () => undefined }) };
  await auth.gate()?.unlock(req as never, res as never);
  return String(setCookie).split(';')[0] ?? '';
}

test('a public URL is saved as a bare https origin, cleared with null, and anything else is refused, each save announced so webhooks reconcile at once', async () => {
  const { service, store, announced } = setup();
  await service.set({ publicUrl: ' https://Relay.example.com/ ' });
  expect(store.get().publicUrl).toBe('https://relay.example.com');
  expect(service.get().publicUrl).toBe('https://relay.example.com');
  for (const bad of ['http://relay.example.com', 'https://relay.example.com/app', 'https://u:p@relay.example.com', 'https://relay.example.com/?x=1']) {
    await expect(service.set({ publicUrl: bad }), bad).rejects.toThrow();
  }
  expect(store.get().publicUrl).toBe('https://relay.example.com');
  expect(announced).toEqual(['host_access']); // a refused value announces nothing
  await service.set({ publicUrl: null });
  expect(store.get().publicUrl).toBeNull();
  expect(announced).toEqual(['host_access', 'host_access']);
});

test('the environment wins: its port, host, Cloudflare setup and preview domain are applied and read-only, and an unchanged value may be saved back', async () => {
  const env: EnvOverrides = {
    port: { value: 8080, name: 'PORT' },
    host: null,
    previewDomain: { value: 'p.example.com', name: 'RELAY_PREVIEW_DOMAIN' },
    cloudflare: { value: { teamDomain: 't.cloudflareaccess.com', audience: ['aud'], allowedEmails: [] }, name: 'RELAY_CF_TEAM_DOMAIN' },
  };
  const { service, live, store } = setup(env);
  await service.listen();
  // Cloudflare from the environment is a network deployment, as the Docker image was before
  expect(live.listen).toHaveBeenCalledWith('0.0.0.0', 8080);
  expect(service.get()).toMatchObject({
    authMode: 'cloudflare', bindHost: '0.0.0.0', port: 8080, previewDomain: 'p.example.com',
    envManaged: { any: true, port: true, host: true, cloudflare: true, previewDomain: true, vars: ['PORT', 'RELAY_CF_TEAM_DOMAIN', 'RELAY_PREVIEW_DOMAIN'] },
  });

  await expect(service.set({ port: 9090 })).rejects.toThrow('Managed by environment: unset PORT to edit in UI');
  await expect(service.set({ authMode: 'token' })).rejects.toThrow('unset RELAY_CF_TEAM_DOMAIN');
  await expect(service.set({ previewDomain: 'other.example.com' })).rejects.toThrow('RELAY_PREVIEW_DOMAIN');
  await service.set({ port: 8080, authMode: 'cloudflare' });
  expect(store.get().port).toBe(4170);

  expect(effectiveAccess(store.get(), { ...NO_ENV, host: { value: '10.0.0.5', name: 'RELAY_HOST' } })).toMatchObject({ listenMode: 'network', bindHost: '10.0.0.5' });
  expect(effectiveAccess(store.get(), { ...NO_ENV, host: { value: 'localhost', name: 'RELAY_HOST' } }).listenMode).toBe('local');
});

test('going to the network fails closed without auth; token mode seals a token and cookie secret, admits this machine and a signed-in browser only', async () => {
  const { service, store, auth, live, mux } = setup();
  await service.listen();
  expect(live.listen).toHaveBeenCalledWith('127.0.0.1', 4170);
  await expect(service.set({ listenMode: 'network' })).rejects.toThrow(/needs token or Cloudflare/);
  await expect(service.set({ listenMode: 'network', authMode: 'cloudflare', cfTeamDomain: 'team.example.com' })).rejects.toThrow(/audience/);
  await expect(service.set({ port: 70_000 })).rejects.toBeInstanceOf(CodedError);
  expect(live.rebind).not.toHaveBeenCalled();
  expect(store.get()).toMatchObject({ listenMode: 'local', authMode: 'local' });

  const view = await service.set({ listenMode: 'network', authMode: 'token' });
  expect(live.rebind).toHaveBeenCalledWith('0.0.0.0', 4170, expect.any(Function));
  const row = store.get();
  expect(view).toMatchObject({ listenMode: 'network', authMode: 'token', tokenHint: row.tokenHint });
  expect(JSON.stringify(view)).not.toContain(service.revealToken());
  // sealed: the stored blob is not the token
  expect(Buffer.from(row.tokenBlob ?? []).toString('utf8')).not.toContain(service.revealToken());

  expect(await auth.authenticate(LOCAL)).toEqual({ subject: 'local' });
  expect(await auth.authenticate(REMOTE)).toBeNull();
  const cookie = await unlock(auth, service.revealToken());
  expect(await auth.authenticate({ headers: { cookie }, remoteAddress: '203.0.113.9' })).toMatchObject({ subject: 'token' });

  // back to this machine only: remote tabs are signed out
  await service.set({ listenMode: 'local', authMode: 'local' });
  expect(mux.disconnectRemote).toHaveBeenCalledWith(4401, 'Server switched to local-only mode');
});

test('rotating the token invalidates earlier cookies and disconnects remote sockets', async () => {
  const { service, store, auth, mux, previewSockets } = setup();
  await service.set({ authMode: 'token' });
  previewSockets.disconnectRemote.mockClear();
  const oldToken = service.revealToken();
  const oldCookie = await unlock(auth, oldToken);
  expect(await auth.authenticate({ headers: { cookie: oldCookie }, remoteAddress: '203.0.113.9' })).not.toBeNull();

  await service.rotateToken();
  expect(service.revealToken()).not.toBe(oldToken);
  expect(store.get().tokenGeneration).toBe(2);
  expect(await auth.authenticate({ headers: { cookie: oldCookie }, remoteAddress: '203.0.113.9' })).toBeNull();
  expect(mux.disconnectRemote).toHaveBeenCalledWith(4401, 'Access token rotated');
  expect(previewSockets.disconnectRemote).toHaveBeenCalledTimes(1);
  await expect(setup().service.rotateToken()).rejects.toThrow('not on');
});

test('a token stored before the environment set Cloudflare Access is not rotated, so Cloudflare tabs stay connected', async () => {
  const cloudflare: EnvOverrides = { ...NO_ENV, cloudflare: { value: { teamDomain: 't.cloudflareaccess.com', audience: ['aud'], allowedEmails: [] }, name: 'RELAY_CF_TEAM_DOMAIN' } };
  const { service, store, mux } = setup(cloudflare);
  store.save({ authMode: 'token' });
  await expect(service.rotateToken()).rejects.toThrow('not on');
  expect(store.get().tokenGeneration).toBe(1);
  expect(mux.disconnectRemote).not.toHaveBeenCalled();
});

test('changes run one at a time: a save made while a bind is in flight builds on the one before it', async () => {
  const { service, store, live, auth } = setup();
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const rebind = live.rebind.getMockImplementation();
  live.rebind.mockImplementationOnce(async (host, port, commit) => (await gate, rebind?.(host, port, commit)));
  const first = service.set({ listenMode: 'network', authMode: 'token' });
  const second = service.set({ port: 4171 });
  await Promise.resolve();
  release();
  await Promise.all([first, second]);
  expect(live.rebind).toHaveBeenLastCalledWith('0.0.0.0', 4171, expect.any(Function));
  expect(store.get()).toMatchObject({ listenMode: 'network', authMode: 'token', port: 4171 });
  expect(await auth.authenticate(REMOTE)).toBeNull();
});

test('a save that leaves the sign-in as it was keeps the live token sessions', async () => {
  const { service, auth } = setup();
  await service.set({ authMode: 'token' });
  const gate = auth.gate();
  await unlock(auth, service.revealToken());
  await service.set({ previewDomain: 'p.example.com', port: 4171 });
  expect(auth.gate()).toBe(gate);
  expect(service.get().activeSessionCount).toBe(1);
});

test('a failed bind keeps the stored choice, the sign-in and the preview domain as they were', async () => {
  const { service, store, auth, previews } = setup();
  await expect(service.set({ listenMode: 'network', authMode: 'token', port: 1, previewDomain: 'x.example.com' })).rejects.toThrow(/EACCES/);
  expect(store.get()).toMatchObject({ listenMode: 'local', authMode: 'local', port: 4170, tokenBlob: null, previewDomain: null });
  expect(auth.gate()).toBeUndefined();
  expect(previews.setNetwork).not.toHaveBeenCalled();
});

test('a preview domain change reaches the preview manager, and Cloudflare certs and the preview wildcard route are tested through the SSRF-safe checks', async () => {
  const { service, previews, testCerts, routeProber } = setup();
  await service.set({ previewDomain: ' Preview.Example.com ' });
  expect(previews.setNetwork).toHaveBeenCalledWith({ listenMode: 'local', previewDomain: 'preview.example.com', relayPort: 4170, bindHost: '127.0.0.1' });
  await expect(service.testCertificates('t.cloudflareaccess.com')).resolves.toMatchObject({ ok: true, keyCount: 2 });
  expect(testCerts).toHaveBeenCalledWith('t.cloudflareaccess.com');
  await expect(service.testPreviewRoute('example.com')).resolves.toMatchObject({ ok: true, status: 200 });
  expect(routeProber.test).toHaveBeenCalledWith('example.com');
});

test('previews are told how they are reached at boot with the bound port, and again only when that changes', async () => {
  const { service, previews, live } = setup();
  await service.listen();
  expect(previews.setNetwork).toHaveBeenCalledTimes(1);
  expect(previews.setNetwork).toHaveBeenLastCalledWith({ listenMode: 'local', previewDomain: null, relayPort: 4170, bindHost: '127.0.0.1' });

  // sign-in changes alone leave them where they are
  await service.set({ authMode: 'token' });
  expect(previews.setNetwork).toHaveBeenCalledTimes(1);

  await service.set({ listenMode: 'network' });
  expect(previews.setNetwork).toHaveBeenLastCalledWith({ listenMode: 'network', previewDomain: null, relayPort: 4170, bindHost: '0.0.0.0' });
  await service.set({ listenMode: 'local' });
  expect(previews.setNetwork).toHaveBeenLastCalledWith({ listenMode: 'local', previewDomain: null, relayPort: 4170, bindHost: '127.0.0.1' });
  expect(previews.vacatePort).not.toHaveBeenCalled();
  expect(live.rebind).toHaveBeenCalledTimes(2);
});

test('a port move gives up a preview proxy on the new port before the rebind, and puts it back when the rebind fails', async () => {
  const { service, previews, live, store } = setup();
  previews.vacatePort.mockResolvedValue(true);

  await service.set({ port: 4171 });
  expect(previews.vacatePort).toHaveBeenCalledWith(4171);
  expect(Math.max(...previews.vacatePort.mock.invocationCallOrder)).toBeLessThan(Math.min(...live.rebind.mock.invocationCallOrder));
  expect(previews.setNetwork).toHaveBeenLastCalledWith({ listenMode: 'local', previewDomain: null, relayPort: 4171, bindHost: '127.0.0.1' });

  previews.setNetwork.mockClear();
  await expect(service.set({ port: 1 })).rejects.toThrow(/EACCES/);
  expect(previews.setNetwork).toHaveBeenCalledOnce();
  expect(previews.setNetwork).toHaveBeenCalledWith({ listenMode: 'local', previewDomain: null, relayPort: 4171, bindHost: '127.0.0.1' });
  expect(store.get().port).toBe(4171);
});

test('boot fails closed: an environment network host without sign-in, or an unsafe Cloudflare team domain, never starts listening', async () => {
  const exposed = setup({ ...NO_ENV, host: { value: '0.0.0.0', name: 'RELAY_HOST' } });
  await expect(exposed.service.listen()).rejects.toThrow(/needs token or Cloudflare/);
  expect(exposed.live.listen).not.toHaveBeenCalled();

  const cloudflare = (teamDomain: string): EnvOverrides => ({ ...NO_ENV, cloudflare: { value: { teamDomain, audience: ['aud'], allowedEmails: [] }, name: 'RELAY_CF_TEAM_DOMAIN' } });
  const unsafe = setup(cloudflare('10.0.0.5'));
  await expect(unsafe.service.listen()).rejects.toThrow(/team domain/);
  expect(unsafe.live.listen).not.toHaveBeenCalled();
});

test.each(['10.0.0.5', '[::1]', 'printer.local', 'db.internal', 'localhost', 'https://team.example.com', 'team.example.com/path', 'single'])('a Cloudflare team domain of %j is refused', async (cfTeamDomain) => {
  const { service, store } = setup();
  await expect(service.set({ listenMode: 'network', authMode: 'cloudflare', cfTeamDomain, cfAudience: ['aud'] })).rejects.toThrow(/team domain/);
  expect(store.get().cfTeamDomain).toBeNull();
});

test('editing who Cloudflare admits (allowed emails, audience) signs remote tabs out; a save that changes nothing there does not', async () => {
  const { service, mux, previewSockets } = setup();
  await service.set({ listenMode: 'network', authMode: 'cloudflare', cfTeamDomain: 'team.example.com', cfAudience: ['aud-1'] });
  mux.disconnectRemote.mockClear();

  await service.set({ previewDomain: 'p.example.com' });
  expect(mux.disconnectRemote).not.toHaveBeenCalled();

  await service.set({ cfAllowedEmails: ['owner@example.com'] });
  expect(mux.disconnectRemote).toHaveBeenCalledTimes(1);
  expect(mux.disconnectRemote).toHaveBeenLastCalledWith(4401, 'Sign-in method changed');

  await service.set({ cfAudience: ['aud-1', 'aud-2'] });
  expect(mux.disconnectRemote).toHaveBeenCalledTimes(2);
  // the first change (local to Cloudflare) cut preview sockets too
  expect(previewSockets.disconnectRemote).toHaveBeenCalledTimes(3);
});
