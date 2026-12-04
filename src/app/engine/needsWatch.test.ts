import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DEFAULT_NOTIFICATION_PREFS } from '../../shared/notifications';
import { ViewHub } from '../../runtime/views/ViewHub';
import { SettingsFiles } from './settings';
import { noticeOf, shouldNotifyNotice, watchNeeds, type Notice } from './needsWatch';

const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const slice = (file: string, title: string, extra: Record<string, unknown> = {}) => ({ specPath: `.relay/milestones/M4/${file}`, specFile: file, title, hasSpec: true, status: 'agreed', checked: false, record: null, chatId: null, sessionId: null, ...extra });
const ask = (extra: Record<string, unknown> = {}) => ({ kind: 'answer', text: 'Split long alerts, or send them as a file?\nMore words.', agent: 'Lead', sessionId: 's1', chatId: 'c1', runId: null, questionId: 'q1', gateId: null, options: [], ...extra });

suite('The menu bar and notifications: what needs the owner', () => {
  test('a notification says what is asked, in a line, and opens it; only questions, decisions, failures, a usage limit that stopped work and a milestone ready to release notify', () => {
    const plan = { milestones: [{ id: 'M4', slices: [slice('03.md', 'Ans key logic')], record: null }] } as never;
    assert.deepEqual(noticeOf({ key: 'need:s1:q1', about: 'chat', why: 'answer', ask: ask() as never }, plan, 'argus'), { title: 'Relay · argus', body: 'Lead asks: Split long alerts, or send them as a file?', event: 'questions', open: { kind: 'chat', sessionId: 'c1' } });
    assert.deepEqual(noticeOf({ key: 'need:s1:d1', about: 'chat', why: 'decision', ask: ask({ kind: 'decision', text: 'Ship it?' }) as never }, plan, 'argus'), { title: 'Relay · argus', body: 'Lead needs a decision: Ship it?', event: 'questions', open: { kind: 'chat', sessionId: 'c1' } });
    assert.deepEqual(noticeOf({ key: 'slice:x', about: 'slice', why: 'failed', specPath: '.relay/milestones/M4/03.md' }, plan, 'argus'), { title: 'Relay · argus', body: "Agents couldn't finish: Ans key logic", event: 'failures', open: { kind: 'slice', specPath: '.relay/milestones/M4/03.md' } });
    const settleNotice = noticeOf({ key: 'slice:x', about: 'slice', why: 'settle', specPath: '.relay/milestones/M4/03.md' }, plan, 'argus');
    assert.equal(settleNotice?.body, "Couldn't settle: Ans key logic");
    assert.equal(settleNotice?.event, 'failures');
    assert.deepEqual(noticeOf({ key: 'limit:claude', about: 'limit', why: 'limit', limit: { runnerKind: 'claude', tool: 'Claude Code', agents: ['Lead', 'Coder'], sessions: ['s1', 's2'], resetsAt: null } }, plan, 'argus'), { title: 'Relay · argus', body: 'Claude Code is out of usage: Lead and Coder stopped part-way.', event: 'usageLimit', open: { kind: 'home' } });
    // A milestone ready to release notifies, and so does a release that failed; both open the Project page, where its card is
    const ready = { milestones: [{ id: 'M4', title: 'Alerts', slices: [], record: null, release: { state: 'ready' } }] } as never;
    assert.deepEqual(noticeOf({ key: 'release:M4', about: 'milestone', why: 'release', milestoneId: 'M4' }, ready, 'argus'), { title: 'Relay · argus', body: 'Alerts is ready to release', event: 'releaseReady', open: { kind: 'home' } });
    const failedRelease = noticeOf({ key: 'release:M4', about: 'milestone', why: 'release', milestoneId: 'M4' }, { milestones: [{ id: 'M4', title: 'Alerts', slices: [], record: null, release: { state: 'failed' } }] } as never, 'argus');
    assert.equal(failedRelease?.body, 'The release of Alerts failed');
    assert.equal(failedRelease?.event, 'failures');
    // (a chat that was cut off when the window closed is listed, and carried on from its card: it does not notify)
    assert.equal(noticeOf({ key: 'need:s1:cut_off', about: 'chat', why: 'cut_off', ask: ask({ kind: 'cut_off' }) as never }, plan, 'argus'), undefined);
  });

  test('the count is told as it changes; a need already waiting at start does not notify, a new one does, once; a plan to build is never one', async () => {
    const failed = { state: 'failed', reason: 'the tests still fail after 3 tries', failure: null };
    // (a plan that was never agreed, and one changed since: neither waits on the owner, nothing is agreed before a build)
    let plan = { milestones: [{ id: 'M4', slices: [slice('03.md', 'Ans key logic', { record: failed }), slice('04.md', 'Alerts', { status: 'draft' }), slice('05.md', 'Digest', { status: 'drifted' })], record: null }] };
    let dashboard = { needsYou: [] as unknown[] };
    const hub = new ViewHub({ plan: { build: () => plan, tables: 'all', everyMs: 1 }, dashboard: { build: () => dashboard, tables: 'all', everyMs: 1 } });
    const counts: number[] = [];
    const kinds: string[] = [];
    const notices: Notice[] = [];
    const withdrawn: string[][] = [];
    const stop = watchNeeds(hub, 'argus', { count: (n, by) => (counts.push(n), kinds.push(Object.entries(by).filter(([, count]) => count).map(([kind, count]) => `${kind} ${count}`).join(', '))), notify: (notice) => notices.push(notice), withdraw: (keys) => withdrawn.push(keys) });
    await settle(10);
    assert.deepEqual([counts, notices.length], [[1], 0], 'the failure was already waiting');
    dashboard = { needsYou: [ask()] };
    hub.changed({ table: 'items' });
    await settle(20);
    hub.changed({ table: 'items' });
    await settle(20);
    assert.deepEqual(counts, [1, 2]);
    assert.deepEqual(notices.map((notice) => notice.body), ['Lead asks: Split long alerts, or send them as a file?']);
    plan = { ...plan, milestones: [{ ...plan.milestones[0], slices: [slice('03.md', 'Ans key logic'), ...plan.milestones[0].slices.slice(1)] }] };
    hub.changed({ table: 'slices' });
    await settle(20);
    assert.deepEqual(counts, [1, 2, 1]);
    // (the failure is settled: a notification about it is withdrawn, by its key; the question's stays)
    assert.equal(withdrawn.length, 1);
    assert.match(withdrawn[0][0], /03\.md/);
    assert.equal(typeof notices[0].key, 'string');
    assert.notDeepEqual(withdrawn[0], [notices[0].key]);
    // (and of which kind each is, for the project switcher's coloured dots: a failure, then a question too)
    assert.deepEqual(kinds, ['failed 1', 'failed 1, question 1', 'question 1']);
    stop();
    hub.dispose();
  });

  test('what Lead itself asks in the project’s chat is counted once, as a question, and its notification opens the Project page', async () => {
    const plan = { milestones: [] };
    let dashboard: { needsYou: unknown[]; projectChats: string[] } = { needsYou: [], projectChats: ['own'] };
    const hub = new ViewHub({ plan: { build: () => plan, tables: 'all', everyMs: 1 }, dashboard: { build: () => dashboard, tables: 'all', everyMs: 1 } });
    const told: [number, number][] = [];
    const notices: Notice[] = [];
    const stop = watchNeeds(hub, 'argus', { count: (n, by) => told.push([n, by.question]), notify: (notice) => notices.push(notice) });
    await settle(10);
    // (two questions of Lead's in the project's chat are still one on the rail's Project: they are answered there)
    dashboard = { ...dashboard, needsYou: [ask({ sessionId: 'own', chatId: 'own', text: 'Build it now?' }), ask({ sessionId: 'own', chatId: 'own', questionId: 'q2', text: 'On which branch?' })] };
    hub.changed({ table: 'items' });
    await settle(20);
    assert.deepEqual(told.at(-1), [1, 1]);
    assert.deepEqual(notices.map(({ key: _key, ...notice }) => notice), [
      { title: 'Relay · argus', body: 'Lead asks: Build it now?', event: 'questions', open: { kind: 'home' } },
      { title: 'Relay · argus', body: 'Lead asks: On which branch?', event: 'questions', open: { kind: 'home' } },
    ]);
    stop();
    hub.dispose();
  });

  test('a failed or cut-off project chat is classified as failed (red), not question, and a failed one notifies', async () => {
    const plan = { milestones: [] };
    let dashboard: { needsYou: unknown[]; projectChats: string[] } = { needsYou: [], projectChats: ['own'] };
    const hub = new ViewHub({ plan: { build: () => plan, tables: 'all', everyMs: 1 }, dashboard: { build: () => dashboard, tables: 'all', everyMs: 1 } });
    const told: [number, number, number][] = [];
    const notices: Notice[] = [];
    const stop = watchNeeds(hub, 'argus', { count: (n, by) => told.push([n, by.failed, by.question]), notify: (notice) => notices.push(notice) });
    await settle(10);
    dashboard = { ...dashboard, needsYou: [ask({ sessionId: 'own', chatId: 'own', kind: 'failed', questionId: null, text: 'The runner exited unexpectedly.' })] };
    hub.changed({ table: 'sessions' });
    await settle(20);
    assert.deepEqual(told.at(-1), [1, 1, 0]);
    assert.deepEqual(notices.map(({ key: _key, ...notice }) => notice), [
      { title: 'Relay · argus', body: "Lead couldn't finish: The runner exited unexpectedly.", event: 'failures', open: { kind: 'home' } },
    ]);
    dashboard = { ...dashboard, needsYou: [ask({ sessionId: 'own', chatId: 'own', kind: 'cut_off', questionId: null, text: 'Cut off.' })] };
    hub.changed({ table: 'sessions' });
    await settle(20);
    assert.deepEqual(told.at(-1), [1, 1, 0]);
    stop();
    hub.dispose();
  });

  test('seeds historical state on startup with zero spam and emits milestoneReleased, sliceCompleted, previewFailed, and leadReplied only on transitions', async () => {
    let plan = {
      milestones: [
        {
          id: 'M1',
          title: 'Old release',
          slices: [slice('01.md', 'Already done', { record: { state: 'done', reason: null, failure: null } })],
          record: null,
          release: { state: 'released', version: 'v1.0.0' },
        },
        {
          id: 'M2',
          title: 'Next release',
          slices: [slice('02.md', 'Build alerts', { record: { state: 'building', reason: null, failure: null } })],
          record: null,
          release: { state: 'releasing', version: 'v1.1.0' },
        },
      ],
    };
    let dashboard: Record<string, unknown> = {
      needsYou: [],
      projectChats: ['lead-chat'],
      now: [],
      yourTurn: [
        {
          sessionId: 'lead-chat',
          stage: 'your_turn',
          asks: false,
          why: 'Lead finished. It is waiting for your next message.',
          updatedAt: 100,
          endedAt: 100,
          root: { sessionId: 'lead-chat', agent: 'Lead', state: 'idle', activity: 'Finished its reply' },
        },
      ],
      recent: [],
    };
    let product: Record<string, unknown> = {
      recipe: null,
      problem: null,
      targets: [],
      run: { target: 'main', state: 'failed', url: null, reason: 'Historical failure', copied: false, startedAt: 10, goneAt: 50 },
      refresh: { state: 'failed', after: '01', beganAt: 10, at: 20, did: [], line: 'failed', failure: { what: 'Old refresh failed', lines: '', found: null, looking: false } },
    };

    const hub = new ViewHub({
      plan: { build: () => plan, tables: 'all', everyMs: 1 },
      dashboard: { build: () => dashboard, tables: 'all', everyMs: 1 },
      product: { build: () => product, tables: 'all', everyMs: 1 },
    });
    const notices: Notice[] = [];
    const stop = watchNeeds(hub, 'argus', {
      count: () => undefined,
      notify: (notice) => notices.push(notice),
    });
    try {
      await settle(15);
      assert.equal(notices.length, 0, 'startup snapshots must never emit historical notifications');

      // 1. sliceCompleted: building -> done (and no duplicate on subsequent refresh)
      plan = {
        ...plan,
        milestones: [
          plan.milestones[0],
          {
            ...plan.milestones[1],
            slices: [slice('02.md', 'Build alerts', { record: { state: 'done', reason: null, failure: null } })],
          },
        ],
      };
      hub.changed({ table: 'slices' });
      await settle(15);
      hub.changed({ table: 'slices' });
      await settle(15);
      assert.deepEqual(
        notices.map((n) => ({ event: n.event, body: n.body, open: n.open })),
        [{ event: 'sliceCompleted', body: 'Slice completed: Build alerts', open: { kind: 'slice', specPath: '.relay/milestones/M4/02.md' } }],
      );

      // 2. milestoneReleased: releasing -> released (and no duplicate on subsequent refresh)
      plan = {
        ...plan,
        milestones: [
          plan.milestones[0],
          {
            ...plan.milestones[1],
            release: { state: 'released', version: 'v1.1.0' },
          },
        ],
      };
      hub.changed({ table: 'milestones' });
      await settle(15);
      hub.changed({ table: 'milestones' });
      await settle(15);
      assert.equal(notices.length, 2);
      assert.deepEqual(
        { event: notices[1].event, body: notices[1].body, open: notices[1].open },
        { event: 'milestoneReleased', body: 'Next release (v1.1.0) was released', open: { kind: 'milestone', milestoneId: 'M2' } },
      );

      // 3. previewFailed: running -> failed, unexpected goneAt, and refresh.state -> failed
      product = {
        ...product,
        run: { target: 'main', state: 'running', url: 'http://127.0.0.1:3000', reason: null, copied: false, startedAt: 200 },
        refresh: { state: 'refreshing', after: '02', beganAt: 210, at: null, did: [], line: 'refreshing', failure: null },
      };
      hub.changed({ table: 'product_runs' });
      await settle(15);
      assert.equal(notices.length, 2);

      product = {
        ...product,
        run: { target: 'main', state: 'failed', url: null, reason: 'Port 3000 in use', copied: false, startedAt: 200 },
      };
      hub.changed({ table: 'product_runs' });
      await settle(15);
      assert.equal(notices.length, 3);
      assert.deepEqual(
        { event: notices[2].event, body: notices[2].body, open: notices[2].open },
        { event: 'previewFailed', body: 'App preview failed: Port 3000 in use', open: { kind: 'preview' } },
      );

      product = {
        ...product,
        run: { target: 'main', state: 'stopped', url: null, reason: null, copied: false, startedAt: 300, goneAt: 350 },
      };
      hub.changed({ table: 'product_runs' });
      await settle(15);
      assert.equal(notices.length, 4);
      assert.equal(notices[3].event, 'previewFailed');
      assert.match(notices[3].body, /stopped unexpectedly/i);

      product = {
        ...product,
        refresh: { state: 'failed', after: '02', beganAt: 210, at: 400, did: [], line: 'failed', failure: { what: 'Docker restart failed', lines: '', found: null, looking: false } },
      };
      hub.changed({ table: 'product_runs' });
      await settle(15);
      assert.equal(notices.length, 5);
      assert.equal(notices[4].event, 'previewFailed');
      assert.equal(notices[4].body, 'App preview refresh failed: Docker restart failed');

      // 4. leadReplied: working -> your_turn emits once; failed or asking does not emit leadReplied
      dashboard = {
        ...dashboard,
        now: [
          {
            sessionId: 'lead-chat',
            stage: 'working',
            asks: false,
            why: '',
            updatedAt: 500,
            endedAt: null,
            root: { sessionId: 'lead-chat', agent: 'Lead', state: 'working', activity: 'Writing' },
          },
        ],
        yourTurn: [],
      };
      hub.changed({ table: 'sessions' });
      await settle(15);
      assert.equal(notices.length, 5);

      dashboard = {
        ...dashboard,
        now: [],
        yourTurn: [
          {
            sessionId: 'lead-chat',
            stage: 'your_turn',
            asks: false,
            why: 'Lead finished. It is waiting for your next message.',
            updatedAt: 550,
            endedAt: 550,
            root: { sessionId: 'lead-chat', agent: 'Lead', state: 'idle', activity: 'Finished its reply' },
          },
        ],
      };
      hub.changed({ table: 'turns' });
      await settle(15);
      hub.changed({ table: 'turns' });
      await settle(15);
      assert.equal(notices.length, 6);
      assert.deepEqual(
        { event: notices[5].event, body: notices[5].body, open: notices[5].open },
        { event: 'leadReplied', body: 'Lead finished. It is waiting for your next message.', open: { kind: 'home' } },
      );

      // Failed Lead turn must not emit leadReplied
      dashboard = {
        ...dashboard,
        now: [
          {
            sessionId: 'lead-chat',
            stage: 'working',
            asks: false,
            why: '',
            updatedAt: 600,
            endedAt: null,
            root: { sessionId: 'lead-chat', agent: 'Lead', state: 'working', activity: 'Thinking' },
          },
        ],
        yourTurn: [],
      };
      hub.changed({ table: 'turns' });
      await settle(15);

      dashboard = {
        ...dashboard,
        now: [],
        yourTurn: [
          {
            sessionId: 'lead-chat',
            stage: 'your_turn',
            asks: false,
            why: 'Lead stopped with a problem.',
            updatedAt: 650,
            endedAt: 650,
            root: { sessionId: 'lead-chat', agent: 'Lead', state: 'failed', activity: 'Stopped with a problem' },
          },
        ],
      };
      hub.changed({ table: 'turns' });
      await settle(15);
      assert.equal(notices.length, 6);
    } finally {
      stop();
      hub.dispose();
    }
  });

  test('uses store-backed productState without polling stopped product, tracks outside fallback & fast failures, and probes standing only while running', async () => {
    let productBuilds = 0;
    let probeCalls = 0;
    let productState: Record<string, unknown> = {
      recipe: { start: 'docker compose up -d', stop: 'docker compose down', url: 'http://127.0.0.1:3000' },
      problem: null,
      targets: [],
      run: {
        target: 'main',
        state: 'failed',
        url: null,
        reason: 'Old boot failure',
        copied: false,
        startedAt: 10,
        goneAt: 50,
        start: { beganAt: 10, steps: [], lastGoodMs: null, tookMs: null, note: null, failure: { kind: 'step', what: 'Old boot failure', at: 15, step: 0, service: null, waiting: [], lines: '', found: null, looking: false, holder: null } },
      },
      refresh: { state: 'failed', after: '01', beganAt: 20, at: 25, did: [], line: 'failed', failure: { what: 'Old refresh', lines: '', found: null, looking: false } },
    };

    const hub = new ViewHub({
      plan: { build: () => ({ milestones: [] }), tables: 'all', everyMs: 1 },
      dashboard: { build: () => ({ needsYou: [], projectChats: [] }), tables: 'all', everyMs: 1 },
      product: { build: () => (productBuilds++, productState), tables: ['product_runs'], everyMs: 1, refreshMs: 10 },
      productState: { build: () => productState, tables: ['product_runs'], everyMs: 1 },
    });
    const notices: Notice[] = [];
    const stop = watchNeeds(hub, 'argus', {
      count: () => undefined,
      notify: (notice) => notices.push(notice),
      probeProduct: () => {
        probeCalls++;
      },
      productProbeMs: 15,
    });
    try {
      hub.setShown(false);
      await settle(40);
      assert.equal(productBuilds, 0, 'watchNeeds must watch store-backed productState, never the heavy product view');
      assert.equal(probeCalls, 0, 'standing probe must not run when product is failed/stopped');
      assert.equal(notices.length, 0);

      // External dev server starts (outside: true) -> must not probe standing; when it stops and falls back to historical own failure, must not re-notify
      productState = {
        ...productState,
        run: { target: 'main', state: 'running', url: 'http://127.0.0.1:3000', reason: null, copied: false, startedAt: 0, outside: true },
      };
      hub.changed({ table: 'product_runs' });
      await settle(35);
      assert.equal(probeCalls, 0, 'outside: true runs must not start own standing probe');

      productState = {
        ...productState,
        run: {
          target: 'main',
          state: 'failed',
          url: null,
          reason: 'Old boot failure',
          copied: false,
          startedAt: 10,
          goneAt: 50,
          start: { beganAt: 10, steps: [], lastGoodMs: null, tookMs: null, note: null, failure: { kind: 'step', what: 'Old boot failure', at: 15, step: 0, service: null, waiting: [], lines: '', found: null, looking: false, holder: null } },
        },
      };
      hub.changed({ table: 'product_runs' });
      await settle(20);
      assert.equal(notices.length, 0, 'falling back from outside run to historical failure/goneAt must not notify');

      // Back-to-back failed starts within 1s (failed -> failed with new start.beganAt) must both notify
      productState = {
        ...productState,
        run: {
          target: 'main',
          state: 'failed',
          url: null,
          reason: 'First retry failed',
          copied: false,
          startedAt: 10,
          start: { beganAt: 100, steps: [], lastGoodMs: null, tookMs: null, note: null, failure: { kind: 'step', what: 'First retry failed', at: 105, step: 0, service: null, waiting: [], lines: '', found: null, looking: false, holder: null } },
        },
      };
      hub.changed({ table: 'product_runs' });
      await settle(15);
      productState = {
        ...productState,
        run: {
          target: 'main',
          state: 'failed',
          url: null,
          reason: 'Second retry failed',
          copied: false,
          startedAt: 10,
          start: { beganAt: 120, steps: [], lastGoodMs: null, tookMs: null, note: null, failure: { kind: 'step', what: 'Second retry failed', at: 125, step: 0, service: null, waiting: [], lines: '', found: null, looking: false, holder: null } },
        },
      };
      hub.changed({ table: 'product_runs' });
      await settle(15);
      assert.deepEqual(
        notices.map((n) => n.body),
        ['App preview failed: First retry failed', 'App preview failed: Second retry failed'],
      );

      // Back-to-back failed refreshes (failed -> failed with new beganAt) must both notify
      productState = {
        ...productState,
        refresh: { state: 'failed', after: '02', beganAt: 200, at: 205, did: [], line: 'failed', failure: { what: 'Refresh 1 failed', lines: '', found: null, looking: false } },
      };
      hub.changed({ table: 'product_runs' });
      await settle(15);
      productState = {
        ...productState,
        refresh: { state: 'failed', after: '03', beganAt: 210, at: 215, did: [], line: 'failed', failure: { what: 'Refresh 2 failed', lines: '', found: null, looking: false } },
      };
      hub.changed({ table: 'product_runs' });
      await settle(15);
      assert.deepEqual(notices.slice(2).map((n) => n.body), [
        'App preview refresh failed: Refresh 1 failed',
        'App preview refresh failed: Refresh 2 failed',
      ]);

      // Relay's own running preview starts standing probe, and stops it once run stops/goneAt fires
      productState = {
        ...productState,
        run: { target: 'main', state: 'running', url: 'http://127.0.0.1:3000', reason: null, copied: false, startedAt: 300 },
      };
      hub.changed({ table: 'product_runs' });
      await settle(45);
      assert.ok(probeCalls >= 1, 'standing probe runs while own preview is in state === running');

      productState = {
        ...productState,
        run: { target: 'main', state: 'stopped', url: null, reason: null, copied: false, startedAt: 300, goneAt: 350 },
      };
      hub.changed({ table: 'product_runs' });
      await settle(15);
      const probesAtStop = probeCalls;
      await settle(40);
      assert.equal(probeCalls, probesAtStop, 'standing probe stops once run leaves state === running');
      assert.equal(notices.at(-1)?.body, 'App preview stopped unexpectedly.');
    } finally {
      stop();
      hub.dispose();
    }
  });

  test('leadReplied ignores Ready, Closed, queued-wakeup, model-switch, force-stop, and truncated-recent re-entry, while catching debounced completed turns', async () => {
    const truncatedRecent = Array.from({ length: 12 }, (_, i) => ({
      sessionId: `old-${i}`,
      stage: 'done',
      asks: false,
      why: '',
      updatedAt: 500 + i * 10,
      endedAt: 500 + i * 10,
      lastCompletedTurnId: `old-turn-${i}`,
      root: { sessionId: `old-${i}`, agent: 'Coder', state: 'idle', activity: 'Finished its reply' },
    }));
    let dashboard: Record<string, unknown> = {
      needsYou: [],
      projectChats: ['lead-chat', 'lead-old'],
      now: [],
      yourTurn: [
        {
          sessionId: 'lead-chat',
          stage: 'your_turn',
          asks: false,
          why: 'Lead finished. It is waiting for your next message.',
          updatedAt: 1000,
          endedAt: 1000,
          lastCompletedTurnId: 't-seed',
          root: { sessionId: 'lead-chat', agent: 'Lead', state: 'idle', activity: 'Finished its reply' },
        },
      ],
      recent: truncatedRecent,
    };

    const hub = new ViewHub({
      plan: { build: () => ({ milestones: [] }), tables: 'all', everyMs: 1 },
      dashboard: { build: () => dashboard, tables: 'all', everyMs: 1 },
    });
    const notices: Notice[] = [];
    const stop = watchNeeds(hub, 'argus', {
      count: () => undefined,
      notify: (notice) => notices.push(notice),
    });
    try {
      await settle(15);
      assert.equal(notices.length, 0);

      // 1. Fresh Lead session opening: starting -> idle with Ready (0 turns, lastCompletedTurnId: null)
      dashboard = {
        ...dashboard,
        projectChats: ['lead-chat', 'lead-old', 'lead-fresh'],
        now: [{ sessionId: 'lead-fresh', stage: 'working', asks: false, why: '', updatedAt: 1010, endedAt: null, lastCompletedTurnId: null, root: { sessionId: 'lead-fresh', agent: 'Lead', state: 'starting', activity: 'Starting' } }],
      };
      hub.changed({ table: 'sessions' });
      await settle(15);
      dashboard = {
        ...dashboard,
        now: [],
        yourTurn: [
          ...(dashboard.yourTurn as unknown[]),
          { sessionId: 'lead-fresh', stage: 'your_turn', asks: false, why: 'Lead finished. It is waiting for your next message.', updatedAt: 1020, endedAt: 1020, lastCompletedTurnId: null, root: { sessionId: 'lead-fresh', agent: 'Lead', state: 'idle', activity: 'Ready' } },
        ],
      };
      hub.changed({ table: 'sessions' });
      await settle(15);
      assert.equal(notices.length, 0, 'opening a fresh Lead session (Ready) must not notify');

      // 2. Closing / force-stopping a running Lead session (working -> stopped/Closed)
      dashboard = {
        ...dashboard,
        now: [{ sessionId: 'lead-chat', stage: 'working', asks: false, why: '', updatedAt: 1030, endedAt: null, lastCompletedTurnId: 't-seed', root: { sessionId: 'lead-chat', agent: 'Lead', state: 'working', activity: 'Writing' } }],
        yourTurn: [],
      };
      hub.changed({ table: 'sessions' });
      await settle(15);
      dashboard = {
        ...dashboard,
        now: [],
        yourTurn: [{ sessionId: 'lead-chat', stage: 'your_turn', asks: false, why: 'Lead finished. It is waiting for your next message.', updatedAt: 1040, endedAt: 1040, lastCompletedTurnId: 't-seed', root: { sessionId: 'lead-chat', agent: 'Lead', state: 'stopped', activity: 'Closed' } }],
      };
      hub.changed({ table: 'sessions' });
      await settle(15);
      assert.equal(notices.length, 0, 'closing/force-stopping Lead must not notify');

      // 3. Helper wakeup queued on idle Lead or stopped with queued message waiting
      dashboard = {
        ...dashboard,
        yourTurn: [{ sessionId: 'lead-chat', stage: 'your_turn', asks: false, why: 'Lead finished. It is waiting for your next message.', updatedAt: 1050, endedAt: 1050, lastCompletedTurnId: 't-seed', root: { sessionId: 'lead-chat', agent: 'Lead', state: 'idle', activity: '1 message waiting to send' } }],
      };
      hub.changed({ table: 'turns' });
      await settle(15);
      assert.equal(notices.length, 0, 'queued message waiting must not notify');

      // 4. Switching model/runner (stopped -> starting -> idle with Finished its reply from old t-seed)
      dashboard = {
        ...dashboard,
        now: [{ sessionId: 'lead-chat', stage: 'working', asks: false, why: '', updatedAt: 1060, endedAt: null, lastCompletedTurnId: 't-seed', root: { sessionId: 'lead-chat', agent: 'Lead', state: 'starting', activity: 'Starting' } }],
        yourTurn: [],
      };
      hub.changed({ table: 'sessions' });
      await settle(15);
      dashboard = {
        ...dashboard,
        now: [],
        yourTurn: [{ sessionId: 'lead-chat', stage: 'your_turn', asks: false, why: 'Lead finished. It is waiting for your next message.', updatedAt: 1070, endedAt: 1070, lastCompletedTurnId: 't-seed', root: { sessionId: 'lead-chat', agent: 'Lead', state: 'idle', activity: 'Finished its reply' } }],
      };
      hub.changed({ table: 'sessions' });
      await settle(15);
      assert.equal(notices.length, 0, 'model switch reusing old lastCompletedTurnId must not notify');

      // 5. Historical chat truncated out of recent at startup re-entering yourTurn without a newer turn
      dashboard = {
        ...dashboard,
        yourTurn: [
          ...(dashboard.yourTurn as unknown[]),
          { sessionId: 'lead-old', stage: 'your_turn', asks: false, why: 'Lead finished. It is waiting for your next message.', updatedAt: 400, endedAt: 400, lastCompletedTurnId: 't-ancient', root: { sessionId: 'lead-old', agent: 'Lead', state: 'idle', activity: 'Finished its reply' } },
        ],
      };
      hub.changed({ table: 'sessions' });
      await settle(15);
      assert.equal(notices.length, 0, 'historical truncated chat re-entering must not notify');

      // 6. Fast Lead reply completing within 250ms debounce window (no working state observed, new lastCompletedTurnId)
      dashboard = {
        ...dashboard,
        yourTurn: [
          { sessionId: 'lead-chat', stage: 'your_turn', asks: false, why: 'Lead finished. It is waiting for your next message.', updatedAt: 1100, endedAt: 1100, lastCompletedTurnId: 't-new-1', root: { sessionId: 'lead-chat', agent: 'Lead', state: 'idle', activity: 'Finished its reply' } },
        ],
      };
      hub.changed({ table: 'turns' });
      await settle(15);
      assert.equal(notices.length, 1);
      assert.equal(notices[0].event, 'leadReplied');
      assert.equal(notices[0].key, 'lead:lead-chat:t-new-1');
    } finally {
      stop();
      hub.dispose();
    }
  });

  test('shouldNotifyNotice filters desktop notices uniformly and reflects cross-instance SettingsFiles updates after reload()', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-needswatch-prefs-'));
    const prevRelayHome = process.env.RELAY_HOME;
    process.env.RELAY_HOME = tmp;
    try {
      const projectFile = path.join(tmp, 'proj', 'settings.json');
      const writer = new SettingsFiles(projectFile);
      const reader = new SettingsFiles(projectFile);

      const sliceNotice: Notice = {
        title: 'Relay · argus',
        body: 'Slice completed: Alerts',
        event: 'sliceCompleted',
        open: { kind: 'slice', specPath: '.relay/m6/02.md' },
      };
      const questionNotice: Notice = {
        title: 'Relay · argus',
        body: 'Lead asks: Proceed?',
        event: 'questions',
        open: { kind: 'home' },
      };

      // Defaults: questions allowed, sliceCompleted suppressed
      assert.equal(shouldNotifyNotice(reader.notificationPrefs(), questionNotice), true);
      assert.equal(shouldNotifyNotice(reader.notificationPrefs(), sliceNotice), false);

      // Sibling engine writes sliceCompleted: true -> reader sees it immediately after reload() without waiting for fs.watch debounce
      writer.write('notifyEvents', { sliceCompleted: true });
      reader.reload();
      assert.equal(shouldNotifyNotice(reader.notificationPrefs(), sliceNotice), true);

      // Master switch off suppresses all categories including questions
      writer.write('notify', false);
      reader.reload();
      assert.deepEqual(
        [
          shouldNotifyNotice(reader.notificationPrefs(), questionNotice),
          shouldNotifyNotice(reader.notificationPrefs(), sliceNotice),
        ],
        [false, false],
      );
      assert.equal(shouldNotifyNotice({ notify: true, notifyEvents: { ...DEFAULT_NOTIFICATION_PREFS, questions: false } }, questionNotice), false);
    } finally {
      if (prevRelayHome === undefined) {
        delete process.env.RELAY_HOME;
      } else {
        process.env.RELAY_HOME = prevRelayHome;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
