import * as assert from 'node:assert';
import { ViewHub, type ViewMessage } from './ViewHub';

const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

suite('Screens that are always current: views made once in the engine', () => {
  test('a window that watches is sent the whole view, then only what changed', async () => {
    let state = { slices: [{ id: 'a', state: 'building' }, { id: 'b', state: 'planned' }] };
    let builds = 0;
    const hub = new ViewHub({ plan: { build: () => (builds++, state), tables: ['slices'], everyMs: 5 } });
    const got: ViewMessage[] = [];
    hub.watch('plan', (message) => got.push(message));
    await settle(1);
    assert.deepEqual(got, [{ type: 'view', view: 'plan', version: 1, value: state }]);
    state = { slices: [{ id: 'a', state: 'done' }, { id: 'b', state: 'planned' }] };
    hub.changed({ table: 'slices' });
    hub.changed({ table: 'slices' });
    hub.changed({ table: 'sessions' });
    await settle(20);
    assert.deepEqual(got[1], { type: 'view', view: 'plan', version: 2, patch: [{ path: ['slices', 0, 'state'], value: 'done' }] });
    assert.equal(got.length, 2);
    assert.equal(builds, 2, 'made again once for several changes; not for a table it does not read');
    hub.dispose();
  });

  test('a view that takes over 20 ms to make is noted in the log with how long; a quick one is not, and a slow one not more than every ten seconds', async () => {
    let now = 1000;
    let takes = 5;
    const noted: { event: string; facts: unknown }[] = [];
    const hub = new ViewHub({ plan: { build: () => ((now += takes), { at: now }), tables: ['slices'], everyMs: 0 } }, { warn: () => undefined, info: (event, facts) => void noted.push({ event, facts }) }, () => now);
    hub.watch('plan', () => undefined);
    await settle(5);
    assert.deepEqual(noted, [], '5 ms: not slow');
    const again = async () => {
      hub.changed({ table: 'slices' });
      await settle(10);
    };
    takes = 20;
    await again();
    assert.deepEqual(noted, [], '20 ms is the limit, not over it');
    takes = 45;
    await again();
    assert.deepEqual(noted, [{ event: 'views.slow_build', facts: { view: 'plan', ms: 45, builds: 1, worstMs: 45 } }]);
    takes = 80;
    await again();
    takes = 30;
    await again();
    assert.equal(noted.length, 1, 'slow again within ten seconds: counted, not a line each');
    now += 10_000;
    await again();
    assert.deepEqual(noted[1], { event: 'views.slow_build', facts: { view: 'plan', ms: 30, builds: 3, worstMs: 80 } });
    hub.dispose();
  });

  test('made once however many windows watch; nothing sent when nothing changed', async () => {
    let builds = 0;
    const hub = new ViewHub({ home: { build: () => (builds++, { n: 1 }), tables: 'all', everyMs: 5 } });
    const one: ViewMessage[] = [];
    const two: ViewMessage[] = [];
    hub.watch('home', (message) => one.push(message));
    await settle(1);
    hub.watch('home', (message) => two.push(message));
    assert.equal(two.length, 1, 'the second window is sent what is already made');
    hub.changed({ table: 'items' });
    await settle(20);
    assert.equal(builds, 2);
    assert.deepEqual([one.length, two.length], [1, 1]);
    hub.dispose();
  });

  test('a view nobody watches is not made; watched again, it is made fresh', async () => {
    let builds = 0;
    let n = 0;
    const hub = new ViewHub({ subs: { build: () => (builds++, { n }), topics: ['subs'], everyMs: 5 } });
    const stop = hub.watch('subs', () => undefined);
    await settle(1);
    stop();
    n = 5;
    hub.told('subs');
    await settle(20);
    assert.equal(builds, 1);
    const got: ViewMessage[] = [];
    hub.watch('subs', (message) => got.push(message));
    await settle(1);
    assert.deepEqual(got, [{ type: 'view', view: 'subs', version: 2, value: { n: 5 } }]);
    hub.dispose();
  });

  test('a view that fails to be made keeps what it had, and says so in the log', async () => {
    const warned: string[] = [];
    let fail = false;
    const hub = new ViewHub({ plan: { build: () => {
          if (fail) {
            throw new Error('no');
          }
          return { ok: 1 };
        }, tables: 'all', everyMs: 5 } }, { warn: (event) => void warned.push(event) });
    const got: ViewMessage[] = [];
    hub.watch('plan', (message) => got.push(message));
    await settle(1);
    fail = true;
    hub.changed({ table: 'slices' });
    await settle(20);
    assert.equal(got.length, 1);
    assert.deepEqual(warned, ['views.build_failed']);
    hub.dispose();
  });
  test('a view of one thing is made for what follows its colon, and let go when nobody shows it', async () => {
    const asked: (string | undefined)[] = [];
    const hub = new ViewHub({ 'job:': { build: (runId) => (asked.push(runId), { runId }), tables: ['runs'], everyMs: 5 } });
    const got: ViewMessage[] = [];
    const stop = hub.watch('job:r1', (message) => got.push(message));
    await settle(1);
    assert.deepEqual(got, [{ type: 'view', view: 'job:r1', version: 1, value: { runId: 'r1' } }]);
    stop();
    assert.deepEqual(hub.names(), [], 'let go');
    assert.deepEqual(asked, ['r1']);
    hub.watch('nothing:here', () => assert.fail('no such kind'));
    hub.dispose();
  });

  test('what changes outside Relay is looked at again while it is shown', async () => {
    let n = 0;
    const hub = new ViewHub({ git: { build: () => ({ n: n++ }), refreshMs: 10, everyMs: 5 } });
    const got: ViewMessage[] = [];
    const stop = hub.watch('git', (message) => got.push(message));
    await settle(35);
    stop();
    const seen = got.length;
    assert.ok(seen >= 3, `made again while shown (${seen})`);
    await settle(30);
    assert.equal(got.length, seen, 'and not once nobody shows it');
    hub.dispose();
  });
  test('left while it was being made, and changed meanwhile: it is made again when next watched, not sent as it was', async () => {
    let n = 1;
    let release: () => void = () => undefined;
    const slow = () => new Promise<{ n: number }>((resolve) => (release = () => resolve({ n })));
    const hub = new ViewHub({ team: { build: slow, topics: ['team'], everyMs: 1 } });
    const stop = hub.watch('team', () => undefined);
    stop();
    n = 2;
    hub.told('team');
    release();
    await settle(5);
    const got: ViewMessage[] = [];
    hub.watch('team', (message) => got.push(message));
    release();
    await settle(5);
    assert.deepEqual(got.map((message) => (message as { value?: unknown }).value), [{ n: 2 }]);
    hub.dispose();
  });

  test('a view that could not be made at first is tried again while it is shown', async function () {
    this.timeout(6000);
    let fails = 1;
    const hub = new ViewHub(
      {
        health: {
          build: () => {
            if (fails-- > 0) {
              throw new Error('mid-write');
            }
            return { ok: true };
          },
          topics: ['health'],
        },
      },
      { warn: () => undefined },
    );
    const got: ViewMessage[] = [];
    hub.watch('health', (message) => got.push(message));
    await settle(3200);
    assert.deepEqual(got.map((message) => (message as { value?: unknown }).value), [{ ok: true }]);
    hub.dispose();
  });
});
