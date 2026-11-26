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
});
