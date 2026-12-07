import * as assert from 'node:assert';
import type { StoreTable } from '../../shared/contracts/runtimeApi';
import { ViewHub, type ViewMessage } from './ViewHub';

const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The hub's timers on a clock the test moves: `setTimeout`, `setInterval` and their clears are replaced until `restore`,
 * and each timer runs when the clock reaches it (a build moves the clock on by what it takes).
 */
function fakeClock() {
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };
  let next = 1;
  const due = new Map<number, { at: number; run: () => void }>();
  const clock = {
    now: 1000,
    /** Lets the hub's promises run. */
    flush: () => new Promise<void>((resolve) => setImmediate(resolve)),
    async advance(ms: number) {
      const until = clock.now + ms;
      for (;;) {
        await clock.flush();
        const first = [...due.entries()].sort(([a, x], [b, y]) => x.at - y.at || a - b).find(([, timer]) => timer.at <= until);
        if (!first) {
          break;
        }
        due.delete(first[0]);
        clock.now = Math.max(clock.now, first[1].at);
        first[1].run();
      }
      clock.now = Math.max(clock.now, until);
    },
    restore() {
      Object.assign(globalThis, real);
    },
  };
  const once = (run: () => void, ms = 0) => (due.set(next, { at: clock.now + ms, run }), next++);
  const every = (run: () => void, ms = 1) => {
    const id = next++;
    const arm = () => void due.set(id, { at: clock.now + Math.max(1, ms), run: () => (arm(), run()) });
    arm();
    return id;
  };
  const clear = (id?: number) => void (id !== undefined && due.delete(id));
  Object.assign(globalThis, { setTimeout: once, clearTimeout: clear, setInterval: every, clearInterval: clear });
  return clock;
}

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

  test('a view that takes over 250 ms to make is noted in the log with how long; a quick one is not, and a slow one not more than once a minute', async () => {
    let now = 1000;
    let takes = 5;
    const noted: { event: string; facts: unknown }[] = [];
    const hub = new ViewHub({ plan: { build: () => ((now += takes), { at: now }), tables: ['slices'], everyMs: 0 } }, { warn: () => undefined, info: (event, facts) => void noted.push({ event, facts }) }, () => now);
    hub.watch('plan', () => undefined);
    await settle(5);
    assert.deepEqual(noted, [], '5 ms: not slow');
    const again = async () => {
      // (three seconds on: past the rest a slow view is given)
      now += 3_000;
      hub.changed({ table: 'slices' });
      await settle(10);
    };
    takes = 250;
    await again();
    assert.deepEqual(noted, [], '250 ms is the limit, not over it');
    takes = 450;
    await again();
    assert.deepEqual(noted, [{ event: 'views.slow_build', facts: { view: 'plan', ms: 450, builds: 1, worstMs: 450 } }]);
    takes = 800;
    await again();
    takes = 300;
    await again();
    assert.equal(noted.length, 1, 'slow again within the minute: counted, not a line each');
    now += 60_000;
    await again();
    assert.deepEqual(noted[1], { event: 'views.slow_build', facts: { view: 'plan', ms: 300, builds: 3, worstMs: 800 } });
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

  test('a view that fails to be made is no longer current, says so in the log, and is tried again while it is shown', async function () {
    this.timeout(6000);
    const warned: string[] = [];
    let fail = false;
    let n = 1;
    const hub = new ViewHub({ plan: { build: () => {
          if (fail) {
            throw new Error('no');
          }
          return { ok: n };
        }, tables: 'all', everyMs: 5, retryMs: 30 } }, { warn: (event) => void warned.push(event) });
    const got: ViewMessage[] = [];
    hub.watch('plan', (message) => got.push(message));
    await settle(1);
    assert.deepEqual(hub.current('plan'), { ok: 1 });
    fail = true;
    hub.changed({ table: 'slices' });
    await settle(20);
    // (the window keeps what it shows, but what it had is not served as current: the Dock count waits for a good one)
    assert.equal(got.length, 1);
    assert.deepEqual(warned, ['views.build_failed']);
    assert.equal(hub.current('plan'), undefined);
    // Nothing else changes; it is made again by itself, and the new value is sent
    fail = false;
    n = 2;
    await settle(100);
    assert.deepEqual(hub.current('plan'), { ok: 2 });
    assert.equal(got.length, 2);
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
    const clock = fakeClock();
    try {
      let n = 0;
      const hub = new ViewHub({ git: { build: () => ({ n: n++ }), refreshMs: 10, everyMs: 5 } }, undefined, () => clock.now);
      const got: ViewMessage[] = [];
      const stop = hub.watch('git', (message) => got.push(message));
      await clock.advance(35);
      stop();
      const seen = got.length;
      assert.equal(seen, 4, 'made at once, then again every 10 ms while shown');
      await clock.advance(30);
      assert.equal(got.length, seen, 'and not once nobody shows it');
      hub.dispose();
    } finally {
      clock.restore();
    }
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
          everyMs: 5,
          retryMs: 30,
        },
      },
      { warn: () => undefined },
    );
    const got: ViewMessage[] = [];
    hub.watch('health', (message) => got.push(message));
    await settle(120);
    assert.deepEqual(got.map((message) => (message as { value?: unknown }).value), [{ ok: true }]);
    hub.dispose();
  });

  test('a change of its table that a view does not show does not make it again: a word more of a reply is not a change to the list of chats', async () => {
    let builds = 0;
    const hub = new ViewHub({ dashboard: { build: () => ({ n: ++builds }), tables: ['items', 'turns'], unless: (event) => event.table === 'items' && event.op === 'update' && event.kind === 'assistant_message', everyMs: 0 } });
    hub.watch('dashboard', () => undefined);
    await settle(5);
    for (let word = 0; word < 50; word++) {
      hub.changed({ table: 'items', op: 'update', kind: 'assistant_message' });
    }
    await settle(10);
    assert.equal(builds, 1, 'fifty words of a reply: not made again');
    hub.changed({ table: 'items', op: 'insert', kind: 'assistant_message' });
    await settle(10);
    hub.changed({ table: 'items', op: 'update', kind: 'question' });
    await settle(10);
    hub.changed({ table: 'turns' });
    await settle(10);
    assert.equal(builds, 4, 'a reply begun, a question answered and a turn ended each count');
    hub.dispose();
  });

  test('however many views are watched and changing, making them takes at most a quarter of the engine\'s time between them', async () => {
    const clock = fakeClock();
    try {
      const spans: Record<string, number> = { plan: 0, dashboard: 0, sessions: 0 };
      const view = (name: string) => ({ build: () => ((clock.now += 400), (spans[name] += 400), { n: spans[name] }), tables: [name as StoreTable], everyMs: 100 });
      const hub = new ViewHub({ plan: view('plan'), dashboard: view('dashboard'), sessions: view('sessions') }, undefined, () => clock.now);
      for (const name of Object.keys(spans)) {
        hub.watch(name, () => undefined);
      }
      await clock.flush();
      const from = clock.now;
      // A simulated minute, each view's table changing every 50 ms
      while (clock.now < from + 60_000) {
        for (const name of Object.keys(spans)) {
          hub.changed({ table: name as StoreTable });
        }
        await clock.advance(50);
      }
      const made = Object.values(spans).reduce((sum, ms) => sum + ms, 0) - 3 * 400;
      assert.ok(made <= (clock.now - from) / 4 + 400, `made for ${made} ms of ${clock.now - from}`);
      assert.ok(Object.values(spans).every((ms) => ms >= 5 * 400), `each made in turn (${Object.values(spans)})`);
      hub.dispose();
    } finally {
      clock.restore();
    }
  });

  test('a change that comes while a view waits its turn is shown once its wait is over', async () => {
    const clock = fakeClock();
    try {
      let n = 0;
      const hub = new ViewHub({ plan: { build: () => ((clock.now += 1000), { at: clock.now }), tables: ['slices'], everyMs: 0 }, subs: { build: () => ({ n }), topics: ['subs'], everyMs: 0 } }, undefined, () => clock.now);
      const got: ViewMessage[] = [];
      hub.watch('plan', () => undefined);
      hub.watch('subs', (message) => got.push(message));
      await clock.flush();
      // The plan took a second: nothing is made for three seconds, however soon the next change comes
      n = 1;
      hub.told('subs');
      await clock.advance(2_900);
      assert.equal(got.length, 1, 'waiting');
      await clock.advance(200);
      assert.deepEqual(got.at(-1), { type: 'view', view: 'subs', version: 2, patch: [{ path: ['n'], value: 1 }] });
      hub.dispose();
    } finally {
      clock.restore();
    }
  });

  test('a value is compared as made: a field that is undefined is the same as one that is absent', async () => {
    const values: Record<string, unknown>[] = [{ a: 1, gone: undefined }, { a: 2 }, { a: 2, gone: undefined }, { a: 2, b: 3 }, { a: 2, b: undefined }];
    let at = 0;
    const hub = new ViewHub({ plan: { build: () => values[at], topics: ['plan'], everyMs: 0 } });
    const got: ViewMessage[] = [];
    hub.watch('plan', (message) => got.push(message));
    await settle(1);
    for (at = 1; at < values.length; at++) {
      hub.told('plan');
      await settle(5);
    }
    // (as each window has it: the message crosses as JSON)
    assert.deepEqual(JSON.parse(JSON.stringify(got)), [
      { type: 'view', view: 'plan', version: 1, value: { a: 1 } },
      { type: 'view', view: 'plan', version: 2, patch: [{ path: ['a'], value: 2 }] },
      { type: 'view', view: 'plan', version: 3, patch: [{ path: ['b'], value: 3 }] },
      { type: 'view', view: 'plan', version: 4, patch: [{ path: ['b'], remove: true }] },
    ]);
    hub.dispose();
  });

  test('while no window is shown, a view only windows watch is not made: a change, a topic or its timer waits, and it is made once, sent as what changed, when one is shown again', async () => {
    let state = { slices: [{ id: 'a', state: 'building' }], at: 1 };
    let builds = 0;
    const hub = new ViewHub({ plan: { build: () => (builds++, state), tables: ['slices'], topics: ['plan'], everyMs: 5 } });
    const got: ViewMessage[] = [];
    hub.watch('plan', (message) => got.push(message), { window: true });
    await settle(5);
    assert.equal(builds, 1);
    hub.setShown(false);
    state = { slices: [{ id: 'a', state: 'done' }], at: 1 };
    hub.changed({ table: 'slices' });
    hub.told('plan');
    await settle(30);
    assert.equal(builds, 1, 'hidden: not made for a change or a topic');
    assert.equal(hub.current('plan'), undefined, 'and not current meanwhile');
    hub.setShown(true);
    await settle(30);
    assert.equal(builds, 2, 'made once when shown');
    assert.deepEqual(got.slice(1), [{ type: 'view', view: 'plan', version: 2, patch: [{ path: ['slices', 0, 'state'], value: 'done' }] }], 'sent only what changed, not the whole');
    assert.deepEqual(hub.current('plan'), state);
    hub.dispose();
  });

  test('while no window is shown, a view looked at again on a timer (the Run button\'s port, git) is not made', async () => {
    const clock = fakeClock();
    try {
      let builds = 0;
      const hub = new ViewHub({ product: { build: () => (builds++, { n: builds }), everyMs: 5, refreshMs: 10 } }, undefined, () => clock.now);
      hub.watch('product', () => undefined, { window: true });
      await clock.advance(0);
      hub.setShown(false);
      const before = builds;
      await clock.advance(60);
      assert.equal(builds, before, 'hidden: its timer makes nothing');
      hub.setShown(true);
      await clock.advance(30);
      assert.ok(builds > before, 'shown: made again');
      hub.dispose();
    } finally {
      clock.restore();
    }
  });

  test('the engine\'s own watch (the Dock\'s count) keeps a view up to date while no window is shown', async () => {
    let n = 0;
    let builds = 0;
    const hub = new ViewHub({ dashboard: { build: () => (builds++, { n }), tables: ['slices'], everyMs: 5 } });
    const window: ViewMessage[] = [];
    const engine: ViewMessage[] = [];
    hub.watch('dashboard', (message) => window.push(message), { window: true });
    await settle(5);
    hub.watch('dashboard', (message) => engine.push(message));
    await settle(5);
    hub.setShown(false);
    n = 1;
    hub.changed({ table: 'slices' });
    await settle(20);
    assert.equal(builds, 2);
    assert.deepEqual(hub.current('dashboard'), { n: 1 });
    assert.deepEqual(engine.at(-1), { type: 'view', view: 'dashboard', version: 2, patch: [{ path: ['n'], value: 1 }] });
    hub.setShown(true);
    await settle(20);
    assert.equal(builds, 2, 'nothing was behind: not made again when shown');
    hub.dispose();
  });

  test('a window that starts watching while hidden is sent the whole view at once', async () => {
    let builds = 0;
    const hub = new ViewHub({ git: { build: () => (builds++, { n: builds }), tables: ['slices'], everyMs: 5 } });
    hub.setShown(false);
    const got: ViewMessage[] = [];
    hub.watch('git', (message) => got.push(message), { window: true });
    await settle(5);
    assert.deepEqual(got, [{ type: 'view', view: 'git', version: 1, value: { n: 1 } }]);
    hub.dispose();
  });
});
