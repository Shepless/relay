import { expect, test, vi } from 'vitest';
import { controlStore } from '../control/fixture';
import { SecretBox } from '../control/secret-box';
import type { RunHookGh } from './github-hook-api';
import { GithubWebhooks } from './github-webhooks';

const URL_ = 'https://relay.example.com/api/webhooks/github';
const key = Buffer.alloc(32, 7);

interface FakeHook { id: number; active: boolean; events: string[]; config: { url: string; content_type: string; insecure_ssl: string; secret?: string }; last_response: { code: number | null; status: string; message: string | null } }
const EVENTS = ['pull_request', 'pull_request_review', 'pull_request_review_comment', 'issue_comment', 'check_run', 'check_suite', 'status', 'push'];
const hook = (id: number, url = URL_, last: FakeHook['last_response'] = { code: null, status: 'unused', message: null }): FakeHook =>
  ({ id, active: true, events: EVENTS, config: { url, content_type: 'json', insecure_ssl: '0' }, last_response: last });

/** A small stand-in for GitHub's hooks REST API, speaking `gh api --include` output; `denied` repositories answer like one the user cannot administer (verbatim 404 body). */
function fakeGithub(initial: Record<string, FakeHook[]> = {}) {
  const hooks = new Map<string, FakeHook[]>(Object.entries(initial));
  const denied = new Set<string>();
  const calls: string[] = [];
  const on: { call?: (call: string) => void } = {};
  let nextId = 100;
  const reply = (status: number, body: unknown) => ({ code: status < 300 ? 0 : 1, stdout: `HTTP/2.0 ${status} X\r\n\r\n${body === null ? '' : JSON.stringify(body)}` });
  const run: RunHookGh = async (args, stdin) => {
    const method = args[args.indexOf('-X') + 1];
    const [, owner, name, , id, tail] = (args.at(-1) as string).split('?')[0]!.split('/');
    const full = `${owner}/${name}`;
    const list = hooks.get(full) ?? [];
    calls.push(`${method} ${full}${id ? ` #${id}` : ''}${tail ? ` ${tail}` : ''}`);
    on.call?.(calls.at(-1) as string);
    if (denied.has(full)) return reply(404, { message: 'Not Found', status: '404' });
    const body = stdin === '' ? {} : (JSON.parse(stdin) as { config?: FakeHook['config']; events?: string[] });
    if (method === 'GET') return reply(200, list);
    if (tail === 'pings') return reply(204, null);
    if (method === 'POST') {
      const made = { ...hook(nextId++), config: { ...hook(0).config, ...body.config } };
      hooks.set(full, [...list, made]);
      return reply(201, made);
    }
    const found = list.find((h) => h.id === Number(id));
    if (found === undefined) return reply(404, { message: 'Not Found' });
    if (method === 'DELETE') {
      hooks.set(full, list.filter((h) => h !== found));
      return reply(204, null);
    }
    found.config = { ...found.config, ...body.config };
    return reply(200, found);
  };
  return { run, hooks, denied, calls, on };
}

function setup(initial: Record<string, FakeHook[]> = {}, repos: string[] = ['o/r']) {
  const clock = { now: 1_000_000 };
  const store = controlStore(clock);
  store.hostAccess.save({ publicUrl: 'https://relay.example.com' });
  store.projects.add({ id: 'p-c', name: 'C', path: '/projects/c', position: 2 });
  ['p-a', 'p-b', 'p-c'].slice(0, repos.length).forEach((id, i) => store.githubPulls.setProjectRepo(id, repos[i] as string));
  const github = fakeGithub(initial);
  let n = 0;
  const service = new GithubWebhooks({ store, box: new SecretBox(key, 1, 'github_webhook'), run: github.run, now: () => clock.now, makeSecret: () => `secret-${++n}` });
  const row = (repo = 'o/r') => store.githubWebhooks.get(repo);
  return { clock, store, github, service, row };
}

test('webhook-service-reconcile: syncing creates one hook, saves its sealed secret before pinging, and a second sync adds nothing', async () => {
  const { service, github, row, store } = setup();
  const atPing: unknown[] = [];
  github.on.call = (call) => { if (call.endsWith('pings')) atPing.push(service.secretForHook(100)); };
  await service.reconcile();
  expect(github.calls).toEqual(['GET o/r', 'POST o/r', 'POST o/r #100 pings']);
  expect(atPing).toEqual([['secret-1']]); // the sealed secret is saved before GitHub is asked to ping
  expect(row()).toMatchObject({ state: 'registered', hookId: 100, hookUrl: URL_ });
  expect(service.secretForHook(100)).toEqual(['secret-1']);
  expect(Buffer.from(row()?.secretBlob ?? []).includes('secret-1')).toBe(false); // sealed, never plain
  expect(service.delivered(100, 5)).toBe(true);
  expect(store.githubWebhooks.get('o/r')?.state).toBe('verified');
  github.calls.length = 0;
  await service.sync('o/r');
  expect(github.calls).toEqual(['GET o/r']); // a verified hook that needs no change is only read
});

test('webhook-service-reconcile: an existing hook at the address is reused, duplicates and old-address copies are deleted, other hooks are untouched', async () => {
  const other = hook(5, 'https://ci.example.com/hook');
  const { service, github, row } = setup({ 'o/r': [other, hook(9), hook(7)] });
  await service.reconcile();
  expect(github.hooks.get('o/r')?.map((h) => h.id)).toEqual([5, 7]);
  expect(row()).toMatchObject({ hookId: 7, state: 'registered' });
  expect(github.calls.filter((c) => c.startsWith('POST o/r') && !c.includes('pings'))).toEqual([]);
  expect(github.calls).toContain('PATCH o/r #7'); // adopted: its secret is unknown, so it is patched with a new one
  expect(github.calls).toContain('POST o/r #7 pings');
});

test('webhook-service-reconcile: hooks of repositories nobody watches are deleted, and clearing the public address tears every hook down', async () => {
  const { service, github, row, store } = setup({}, ['o/r', 'o/two']);
  await service.reconcile();
  expect([row('o/r')?.hookId, row('o/two')?.hookId]).toEqual([100, 101]);
  store.githubPulls.setProjectRepo('p-b', null);
  await service.reconcile();
  expect(github.hooks.get('o/two')).toEqual([]);
  expect(row('o/two')).toBeUndefined();
  expect(row('o/r')?.hookId).toBe(100);
  store.hostAccess.save({ publicUrl: null });
  await service.reconcile();
  expect(github.hooks.get('o/r')).toEqual([]);
  expect(row('o/r')).toBeUndefined();
  expect(await service.statusForProject('p-a')).toMatchObject({ state: 'no_public_url', instant: false });
});

test('webhook-service-reconcile: a new public address moves a verified hook at once, long before it is due', async () => {
  const { service, github, row, store, clock } = setup();
  await service.reconcile();
  service.delivered(100, clock.now);
  const nudge = vi.spyOn(store.githubPulls, 'nudge');
  store.hostAccess.save({ publicUrl: 'https://new.example.com' });
  github.calls.length = 0;
  await service.reconcile();
  const moved = 'https://new.example.com/api/webhooks/github';
  expect(github.calls).toEqual(['GET o/r', 'PATCH o/r #100', 'POST o/r #100 pings']);
  expect(github.hooks.get('o/r')?.map((h) => h.config.url)).toEqual([moved]);
  expect(row()).toMatchObject({ hookId: 100, hookUrl: moved, state: 'registered' });
  expect(nudge).toHaveBeenCalledWith('o/r', { wholeRepo: true }); // not instant until the new address proves itself
});

test('webhook-service-recovery: no admin access blocks only that repository, keeps its alerts on background checks and is retried only after hours or a re-check', async () => {
  const { service, github, row, store, clock } = setup({}, ['o/r', 'o/two']);
  github.denied.add('o/r');
  const nudge = vi.spyOn(store.githubPulls, 'nudge');
  await service.reconcile();
  expect(row('o/r')).toMatchObject({ state: 'blocked', problem: 'no_admin', nextSyncAt: clock.now + 6 * 3_600_000 });
  expect(row('o/two')?.state).toBe('registered');
  expect(store.githubPulls.watchedRepos().map((w) => w.repo)).toEqual(['o/r', 'o/two']); // still watched: the watcher keeps polling it
  expect(nudge).not.toHaveBeenCalled(); // it was never verified, so the 10-minute waits never applied
  expect(await service.statusForProject('p-a')).toMatchObject({ state: 'blocked', problem: 'no_admin', instant: false });
  github.calls.length = 0;
  await service.reconcile();
  expect(github.calls).toEqual([]);
  expect(await service.recheckAll()).toBe(2); // the blocked one and the one still waiting for GitHub's first message
  expect(github.calls).toEqual(['GET o/r', 'GET o/two', 'POST o/two #100 pings']);
});

test('webhook-service-recovery: re-registering renews the secret in place, and the old one still verifies for exactly 60 seconds', async () => {
  const { service, github, row, clock } = setup();
  await service.reconcile();
  service.delivered(100, clock.now);
  const before = row()?.secretBlob;
  const status = await service.registerForProject('p-a');
  expect(github.calls).toContain('PATCH o/r #100');
  expect(row()?.secretBlob).not.toEqual(before);
  expect(row()).toMatchObject({ hookId: 100, state: 'registered' }); // a renewed secret must prove itself again
  expect(status).toMatchObject({ state: 'registered', instant: false });
  expect(service.secretForHook(100)).toEqual(['secret-2', 'secret-1']);
  clock.now += 59_999;
  expect(service.secretForHook(100)).toEqual(['secret-2', 'secret-1']);
  clock.now += 1;
  expect(service.secretForHook(100)).toEqual(['secret-2']);
});

test('webhook-service-recovery: a hook leaving verified makes its pull requests due at once, and a failed delivery re-checks the sibling hooks', async () => {
  const { service, github, row, store, clock } = setup({}, ['o/r', 'o/two']);
  await service.reconcile();
  service.delivered(100, clock.now);
  service.delivered(101, clock.now);
  const nudge = vi.spyOn(store.githubPulls, 'nudge');
  github.hooks.get('o/r')![0]!.last_response = { code: 403, status: 'failed', message: 'Forbidden' }; // Cloudflare Access answering instead of Relay
  const soon = vi.spyOn(service, 'reconcileSoon');
  await service.sync('o/r');
  expect(row()).toMatchObject({ state: 'registered', problem: 'delivery_blocked', lastResponseCode: 403 });
  expect(nudge).toHaveBeenCalledWith('o/r', { wholeRepo: true });
  expect(row('o/two')?.state).toBe('verified');
  expect(store.githubWebhooks.listDue(clock.now, 10).map((r) => r.repo)).toContain('o/two'); // sibling due for a read-back now
  expect(soon).toHaveBeenCalled();
  expect(await service.statusForProject('p-a')).toMatchObject({ state: 'registered', problem: 'delivery_blocked', instant: false });
  expect(github.calls.at(-1)).toBe('POST o/r #100 pings'); // GitHub never redelivers: a broken hook is pinged so a fixed route can prove itself
  github.calls.length = 0;
  await service.recheckAll(); // the owner fixed the route and clicks "Check again": the stale 403 is still GitHub's last record
  expect(github.calls.filter((c) => c.startsWith('POST o/r #100'))).toEqual(['POST o/r #100 pings']);
  expect(service.delivered(100, clock.now)).toBe(true);
  expect(row()?.state).toBe('verified');
});

test('webhook-service-recovery: removing deletes the hook and is never undone by reconcile; a rate limit pauses every call until it lifts', async () => {
  const { service, github, row, clock } = setup();
  await service.reconcile();
  expect(await service.removeForProject('p-a')).toMatchObject({ state: 'removed' });
  expect(github.hooks.get('o/r')).toEqual([]);
  github.calls.length = 0;
  await service.reconcile();
  expect(github.calls).toEqual([]);
  expect(row()?.state).toBe('removed');

  const limited = fakeGithub();
  const run = vi.fn<RunHookGh>(async () => ({ code: 1, stdout: `HTTP/2.0 403 X\r\nx-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${clock.now / 1000 + 120}\r\n\r\n{"message":"API rate limit exceeded"}` }));
  const paused = setup();
  const svc = new GithubWebhooks({ store: paused.store, box: new SecretBox(key, 1, 'github_webhook'), run, now: () => paused.clock.now });
  await svc.reconcile();
  await svc.reconcile();
  expect(run).toHaveBeenCalledTimes(1);
  expect(paused.row()?.state).toBe('pending'); // a pause is not a problem
  paused.clock.now += 121_000;
  await svc.reconcile();
  expect(run).toHaveBeenCalledTimes(2);
  expect(limited.calls).toEqual([]);
});
