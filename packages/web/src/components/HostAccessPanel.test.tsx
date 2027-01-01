// @vitest-environment jsdom
import { openWire, pageRoot, unmountPages } from '../transport/fake-wire';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { HostAccessPanel, suggestPreviewDomain } from './HostAccessPanel';
type Sent = { readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown } };
const NO_ENV = { any: false, port: false, host: false, cloudflare: false, previewDomain: false, vars: [] };
const NO_WEBHOOKS = { url: null, bypassPath: '/api/webhooks/github', state: 'no_public_url', totalCount: 0, verifiedCount: 0, attentionCount: 0, attention: [] };
const access = (extra: object = {}) => ({
  listenMode: 'local', bindHost: '127.0.0.1', port: 4170, authMode: 'local', tokenHint: null, activeSessionCount: 0, cloudflare: null, previewDomain: null, publicUrl: null, webhooks: NO_WEBHOOKS, envManaged: NO_ENV, ...extra,
});
function render() {
  const { sent, events, socket } = openWire<Sent>();
  const root = pageRoot();
  act(() => root.render(<TransportProvider socket={socket}><HostAccessPanel /></TransportProvider>));
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  return {
    calls: () => sent.map((message) => message.call?.input),
    answer: (output: object) => say({ type: 'rpc.answer', callId: sent.at(-1)?.callId, answer: { name: 'global.host.access', output } }),
    fail: (message: string) => say({ type: 'rpc.error', callId: sent.at(-1)?.callId, error: { code: 'failed', message } }),
  };
}
const text = () => document.body.textContent ?? '';
const button = (label: string) => Array.from(document.querySelectorAll('button')).find((each) => each.textContent?.trim() === label) as HTMLButtonElement;
const press = (label: string) => act(() => button(label).click());
const radio = (label: string) => Array.from(document.querySelectorAll<HTMLElement>('[role="radio"]')).find((each) => each.textContent?.startsWith(label)) as HTMLElement;
const choose = (label: string) => act(() => radio(label).click());
const type = (label: string, value: string) => {
  const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`) ?? (Array.from(document.querySelectorAll('label')).find((each) => each.textContent?.startsWith(label))?.querySelector('input') as HTMLInputElement);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
  act(() => void input.dispatchEvent(new Event('input', { bubbles: true })));
};
afterEach(() => { unmountPages(); vi.unstubAllGlobals(); });
test('this machine only needs no sign-in; choosing Network offers the token, and Save & apply sends exactly that change', async () => {
  const screen = render();
  expect(screen.calls()).toEqual([{ op: 'get' }]);
  await screen.answer({ access: access() });
  expect(radio('This machine only').getAttribute('aria-checked')).toBe('true');
  expect(text()).not.toContain('Sign-in method');
  expect(button('Save & apply').disabled).toBe(true);
  choose('Network / Remote');
  expect(text()).toContain('Sign-in method');
  expect(text()).toContain('you can never lock yourself out');
  type('Preview domain', ' relay.example ');
  press('Save & apply');
  expect(screen.calls().at(-1)).toEqual({ op: 'set', listenMode: 'network', authMode: 'token', previewDomain: 'relay.example' });
  await screen.fail('port busy');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Not saved');
  press('Discard');
  expect(radio('This machine only').getAttribute('aria-checked')).toBe('true');
});
test('the token shows as a hint, Copy reveals the real one on demand, and Rotate asks first', async () => {
  const copied = vi.fn(() => Promise.resolve());
  vi.stubGlobal('navigator', { clipboard: { writeText: copied } });
  const screen = render();
  await screen.answer({ access: access({ listenMode: 'network', authMode: 'token', tokenHint: 'rly_••••9f2a', activeSessionCount: 2 }) });
  expect(text()).toContain('rly_••••9f2a');
  expect(text()).toContain('2 active sessions');
  expect(text()).not.toContain('rly_secret');
  press('Copy');
  expect(screen.calls().at(-1)).toEqual({ op: 'revealToken' });
  await screen.answer({ access: access(), token: 'rly_secret' });
  expect(copied).toHaveBeenCalledWith('rly_secret');
  press('Rotate & sign out all');
  expect(screen.calls().at(-1)).toEqual({ op: 'revealToken' }); // nothing sent before the owner confirms
  act(() => button('Rotate & sign out all')?.click());
  const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')).find((each) => each.textContent === 'Rotate & sign out all');
  act(() => confirm?.click());
  expect(screen.calls().at(-1)).toEqual({ op: 'rotateToken' });
});
test('Copy says so when there is no clipboard, and Rotate waits until token sign-in is the one in force', async () => {
  vi.stubGlobal('navigator', {});
  const screen = render();
  await screen.answer({ access: access({ tokenHint: 'rly_••••9f2a' }) });
  choose('Network / Remote');
  expect(button('Rotate & sign out all').disabled).toBe(true);
  press('Copy');
  await screen.answer({ access: access(), token: 'rly_secret' });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Couldn’t copy the token');
  expect(document.body.textContent).toContain('Open Relay over HTTPS to copy to the clipboard.');
});
test('Cloudflare Access fails closed without a team domain and audience, tests certs, and reports verified or the error', async () => {
  const screen = render();
  await screen.answer({ access: access({ listenMode: 'network', authMode: 'cloudflare' }) });
  type('Team domain', 'team.cloudflareaccess.com');
  expect(button('Save & apply').disabled).toBe(true);
  expect(text()).toContain('needs a team domain and at least one audience tag');
  type('Audience tag(s)', 'aud1, aud2');
  type('Allowed emails', 'me@example.com');
  press('Test certs');
  expect(screen.calls().at(-1)).toEqual({ op: 'testCloudflareCerts', teamDomain: 'team.cloudflareaccess.com' });
  expect(text()).toContain('Fetching certs…');
  await screen.answer({ access: access(), certTest: { ok: true, url: 'https://x/certs', keyCount: 2 } });
  expect(text()).toContain('Verified · 2 public signing keys found');
  type('Team domain', 'typo.cloudflareaccess.com');
  expect(text()).not.toContain('Verified');
  type('Team domain', 'team.cloudflareaccess.com');
  press('Test certs');
  await screen.answer({ access: access(), certTest: { ok: false, url: 'https://x/certs', error: 'answered 404' } });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Couldn't read signing keys");
  press('Save & apply');
  expect(screen.calls().at(-1)).toEqual({ op: 'set', listenMode: 'network', authMode: 'cloudflare', cloudflare: { teamDomain: 'team.cloudflareaccess.com', audience: ['aud1', 'aud2'], allowedEmails: ['me@example.com'] }, previewDomain: null });
});
test('what the environment fixes is read-only and left out of the change', async () => {
  const screen = render();
  const cloudflare = { teamDomain: 'team.cloudflareaccess.com', audience: ['aud1'], allowedEmails: [] };
  await screen.answer({ access: access({ listenMode: 'network', authMode: 'cloudflare', cloudflare, envManaged: { any: true, port: true, host: false, cloudflare: true, previewDomain: false, vars: ['RELAY_CF_TEAM_DOMAIN', 'RELAY_CF_AUDIENCE'] } }) });
  expect(text()).toContain('Managed by environment');
  expect(text()).toContain('RELAY_CF_AUDIENCE are set where Relay starts');
  expect(document.querySelector<HTMLInputElement>('input[value="team.cloudflareaccess.com"]')?.readOnly).toBe(true);
  type('Preview domain', 'p.example');
  press('Save & apply');
  expect(screen.calls().at(-1)).toEqual({ op: 'set', listenMode: 'network', previewDomain: 'p.example' });
});
const atHost = (hostname: string) => vi.stubGlobal('location', { hostname });
test('local mode hides the domain input behind a calm automatic row, and leaving network clears the saved domain', async () => {
  const screen = render();
  await screen.answer({ access: access({ listenMode: 'network', authMode: 'token', previewDomain: 'relay.example' }) });
  expect(document.querySelector('input[aria-label="Preview domain"]')).not.toBeNull();
  choose('This machine only');
  expect(document.querySelector('input[aria-label="Preview domain"]')).toBeNull();
  expect(text()).toContain('Previews');
  expect(text()).toContain('Automatic · local proxy ports');
  press('Save & apply');
  expect(screen.calls().at(-1)).toEqual({ op: 'set', listenMode: 'local', authMode: 'local', previewDomain: null });
});
test('an environment-set preview domain stays visible in local mode and is never sent', async () => {
  const screen = render();
  await screen.answer({ access: access({ previewDomain: 'env.example', envManaged: { ...NO_ENV, any: true, previewDomain: true, vars: ['RELAY_PREVIEW_DOMAIN'] } }) });
  expect(text()).toContain('https://preview-<project>.env.example/');
  expect(text()).toContain('Subdomain · env');
  expect(text()).not.toContain('Automatic · local proxy ports');
  choose('Network / Remote');
  press('Save & apply');
  expect(screen.calls().at(-1)).toEqual({ op: 'set', listenMode: 'network', authMode: 'token' });
});
test('network mode offers the parent domain in one click, shows the example URL, and tests the route per domain', async () => {
  atHost('relay.shepless.uk');
  const screen = render();
  await screen.answer({ access: access({ listenMode: 'network', authMode: 'token' }) });
  expect(text()).toContain('/preview/<project>/');
  expect(button('Test route').disabled).toBe(true);
  press('Use shepless.uk');
  expect(button('Use shepless.uk')).toBeUndefined();
  expect(text()).toContain('https://preview-<project>.shepless.uk/');
  press('Test route');
  expect(screen.calls().at(-1)).toEqual({ op: 'testPreviewRoute', domain: 'shepless.uk' });
  expect(text()).toContain('Checking wildcard route…');
  expect(button('Test route').disabled).toBe(true);
  await screen.answer({ access: access(), previewRouteTest: { ok: true, url: 'https://preview-relay-check.shepless.uk/__relay_preview_ping', status: 200 } });
  expect(text()).toContain('Verified · wildcard route reached this server');
  type('Preview domain', 'other.example');
  expect(text()).not.toContain('Verified');
  press('Test route');
  await screen.answer({ access: access(), previewRouteTest: { ok: false, url: 'https://preview-relay-check.other.example/__relay_preview_ping', error: 'redirected' } });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Wildcard route check failed');
  expect(document.querySelector('[role="alert"]')?.textContent).not.toContain('redirected');
  press('Technical details');
  expect(document.querySelector('[role="alert"] pre')?.textContent).toContain('redirected');
  type('Preview domain', 'other.example.org');
  expect(document.querySelector('[role="alert"]')).toBeNull();
});
test('a route test that cannot be asked reports why, and an environment-set domain offers no suggestion', async () => {
  atHost('relay.shepless.uk');
  const screen = render();
  await screen.answer({ access: access({ listenMode: 'network', authMode: 'token', previewDomain: 'env.example', envManaged: { ...NO_ENV, any: true, previewDomain: true, vars: ['RELAY_PREVIEW_DOMAIN'] } }) });
  expect(button('Use shepless.uk')).toBeUndefined();
  press('Test route');
  await screen.fail('host unreachable');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');
});
test('the suggested preview domain is the parent, never an address, a private name or a public suffix', () => {
  const cases: ReadonlyArray<readonly [string, string | null]> = [
    ['relay.shepless.uk', 'shepless.uk'], ['Relay.Dev.Example.com.', 'dev.example.com'], ['shepless.uk', 'shepless.uk'],
    ['relay.co.uk', 'relay.co.uk'], ['co.uk', null], ['a.relay.co.uk', 'relay.co.uk'],
    ['192.168.1.5', null], ['[::1]', null], ['localhost', null], ['relay', null], ['', null],
    ['box.local', null], ['box.internal', null], ['host.tail1234.ts.net', null], ['x.localhost', null], ['nas.home.arpa', null],
  ];
  for (const [host, expected] of cases) expect(suggestPreviewDomain(host), host).toBe(expected);
});
test('a Public URL is saved as a bare https origin and a bad one blocks Save; the webhook warning sits under the URL', async () => {
  const screen = render();
  await screen.answer({ access: access({ publicUrl: 'https://relay.acme.dev', webhooks: { ...NO_WEBHOOKS, url: 'https://relay.acme.dev/api/webhooks/github', state: 'blocked', attentionCount: 1, attention: [{ repo: 'acme/api', state: 'blocked', problem: 'delivery_blocked', detail: null, lastResponseCode: 302, lastDeliveryAt: null, sharedProjects: 1 }] } }) });
  expect(text()).toContain('Blocked by sign-in');
  expect(text()).toContain('acme/api');
  type('Public URL', 'http://relay.acme.dev/x');
  expect(button('Save & apply').disabled).toBe(true);
  type('Public URL', ' https://hooks.acme.dev/ ');
  press('Save & apply');
  expect(screen.calls().at(-1)).toEqual({ op: 'set', listenMode: 'local', authMode: 'local', previewDomain: null, publicUrl: 'https://hooks.acme.dev' });
});
test('repositories still connecting show one shimmering wait that re-reads every 2 s, not a wall of failures; once some connect only real problems are listed', async () => {
  vi.useFakeTimers();
  try {
    const url = 'https://relay.acme.dev/api/webhooks/github';
    const row = (repo: string, state: string, problem: string | null) => ({ repo, state, problem, detail: null, lastResponseCode: null, lastDeliveryAt: null, sharedProjects: 1 });
    const connecting = { ...NO_WEBHOOKS, url, state: 'pending', totalCount: 2, attentionCount: 2, attention: [row('acme/web', 'pending', null), row('acme/api', 'registered', null)] };
    const screen = render();
    await screen.answer({ access: access({ publicUrl: 'https://relay.acme.dev', webhooks: connecting }) });
    expect(text()).toContain('Waiting for GitHub…');
    expect(document.querySelector('[aria-label="Repositories needing attention"]')).toBeNull();
    await act(async () => { vi.advanceTimersByTime(2_000); });
    expect(screen.calls().at(-1)).toEqual({ op: 'get' });
    const partial = { ...NO_WEBHOOKS, url, state: 'pending', totalCount: 3, verifiedCount: 2, attentionCount: 1, attention: [row('acme/pay', 'registered', 'delivery_failed')] };
    await screen.answer({ access: access({ publicUrl: 'https://relay.acme.dev', webhooks: partial }) });
    expect(text()).not.toContain('Waiting for GitHub');
    expect(text()).not.toContain('Setting up instant alerts');
    expect(text()).toContain('2 connected');
    expect(text()).toContain('1 need attention');
    expect(text()).toContain('acme/pay');
  } finally {
    vi.useRealTimers();
  }
});
