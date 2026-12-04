import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { runSaid } from './Project';
import { HowPage, ProductPage, type ProductPick } from './Product';
import type { ProductService, ProductStep } from '../../../src/shared/contracts/product';
import { serviceSaid } from './model';
import { noop, MIN, NOW, bridge } from './shellTestKit';

suite('Run (the approved design’s Product screens; named Run since 2026-11-29)', () => {
  const recipe = { start: 'docker compose up -d', stop: 'docker compose down', url: 'http://127.0.0.1:3000', content: ['data/app.db'] };
  const running = (state: 'running' | 'stopped' | 'failed', extra: Record<string, unknown> = {}) =>
    ({
      view: { recipe, problem: null, targets: [], backups: [], run: state === 'stopped' ? null : { target: 'main', state, url: recipe.url, reason: state === 'failed' ? 'port 3000 is in use' : null, copied: false, startedAt: NOW - 30 * MIN }, ...extra },
      now: { target: 'main', state },
      start: noop,
      stop: noop,
      open: noop,
      log: noop,
      setup: noop,
    }) as never;
  const act = { restart: async () => undefined, backupNow: async () => undefined, restore: async () => undefined, restartService: async () => undefined };
  const services = [
    { name: 'web', state: 'running' as const, port: 3000, exitCode: null },
    { name: 'db', state: 'running' as const, port: 5432, exitCode: null },
    { name: 'backup-trial', state: 'exited' as const, port: null, exitCode: 1 },
  ];
  const page = (run: never, picked: ProductPick = { page: 'overview' }, list: { name: string; state: 'running' | 'exited'; port: number | null; exitCode: number | null }[] = services) => renderToStaticMarkup(<ProductPage bridge={bridge} project="argus" running={run} services={list} picked={picked} onPick={noop} act={act} />);

  test('one page (the owner, 2026-11-29): its state once, as its name with its address, and Restart + Open in browser (with Stop under More); a stopped service said; its services one line each', () => {
    const html = page(running('running'));
    assert.match(html, /<footer class="editor-actions">.*>Stop<\/button>.*>Restart<\/button>.*>Open in browser<\/button><\/footer>/);
    assert.match(html, /<h1 class="k-page-title">Running<\/h1><span class="k-line"><code[^>]*>127\.0\.0\.1:3000<\/code><span class="rl-muted">since /);
    assert.doesNotMatch(html, /the running product|What’s in it/);
    assert.equal((html.match(/>Running</g) ?? []).length, 3, 'the product once, and its two services that run');
    assert.match(html, /<h3>backup-trial stopped<\/h3>.*See its log/);
    assert.match(html, /<span class="run-svc-name">web<\/span><span class="run-svc-port">:3000<\/span><span class="run-svc-word">Running<\/span>/);
    assert.match(html, /Your data.*No backups yet\..*>Backups<\/button>.*How it runs.*From your project folder, with its own start command, at 127\.0\.0\.1:3000\..*>Details<\/button>/);
  });

  test('stopped: Start is the one main button; a start that failed says why; what was added lately is not listed here (the owner, 2026-11-30)', () => {
    const stopped = page(running('stopped'));
    assert.match(stopped, /<h1 class="k-page-title">Not running<\/h1>.*Start it to try argus as it is now/);
    assert.match(stopped, /class="k-btn k-btn-primary"[^>]*>.*Start<\/button>/);
    assert.match(page(running('failed')), /<h3>It did not start: port 3000 is in use<\/h3>.*See what it printed/);
    // (running, stopped after a run, never run: no list of what was added, under any of its three names)
    const ranLater = running('stopped', { run: { target: 'main', state: 'stopped', url: null, reason: null, copied: false, startedAt: NOW - 30 * 24 * 60 * MIN } });
    for (const html of [stopped, page(ranLater), page(running('running')), page(running('failed'))]) {
      assert.doesNotMatch(html, /Added in the last 7 days|New since it last ran|Added since it started|k-hrows|Core backend/);
      // (straight to what the page is for)
      assert.match(html, /Services.*Your data.*How it runs/);
    }
  });

  test('started outside Relay (the owner, 2026-11-30): it is running, and says so once; Open, Restart and Stop, never Start; a one-shot service that ended with exit code 0 is Finished, not a red Stopped', () => {
    // As tiktok was: started before Relay opened, every service up, the two -init jobs done
    const tiktok = [
      { name: 'backend', state: 'running' as const, port: 8001, exitCode: null },
      { name: 'db', state: 'running' as const, port: null, exitCode: null },
      { name: 'db-init', state: 'exited' as const, port: null, exitCode: 0 },
      { name: 'frontend', state: 'running' as const, port: 5175, exitCode: null },
      { name: 'frontend-init', state: 'exited' as const, port: null, exitCode: 0 },
    ];
    // (what the engine gives for it, `ProductRuns.view`: running, with no time it started)
    const outside = { view: { recipe, problem: null, targets: [], backups: [], run: { target: 'main', state: 'running', url: recipe.url, reason: null, copied: false, startedAt: 0, outside: true } }, now: { target: 'main', state: 'running' }, start: noop, stop: noop, open: noop, log: noop, setup: noop } as never;
    const html = page(outside, { page: 'overview' }, tiktok);
    assert.match(html, /<h1 class="k-page-title">Running<\/h1><span class="k-line"><code[^>]*>127\.0\.0\.1:3000<\/code><span class="rl-muted">started outside Relay<\/span><\/span>/);
    assert.match(html, /<footer class="editor-actions">.*>Stop<\/button>.*>Restart<\/button>.*>Open in browser<\/button><\/footer>/);
    assert.doesNotMatch(html, /Not running|Start it to try|>Start<|codicon-play|since \d/);
    assert.equal((html.match(/started outside Relay/g) ?? []).length, 1, 'said once');
    // Its services: three running, two finished; nothing red, and no box saying a service stopped
    assert.deepEqual([...html.matchAll(/<span class="rl-dot rl-dot-(\w+)"[^>]*><\/span><span class="run-svc-name">([\w-]+)<\/span><span class="run-svc-port">(?::\d+)?<\/span><span class="run-svc-word">([^<]+)<\/span>/g)].map((m) => `${m[2]} ${m[1]} ${m[3]}`), ['backend done Running', 'db done Running', 'db-init quiet Finished', 'frontend done Running', 'frontend-init quiet Finished']);
    assert.doesNotMatch(html, /k-box-bad|exit code|stopped<\/h3>/);
    // The one rule for a service's word (serviceSaid): finished, or what went wrong; its own page says the same
    assert.deepEqual([serviceSaid(tiktok[2]), serviceSaid({ state: 'exited', exitCode: 137 }), serviceSaid({ state: 'exited', exitCode: null }), serviceSaid({ state: 'stopped', exitCode: null })], [{ tone: 'quiet', word: 'Finished', failed: false }, { tone: 'bad', word: 'Stopped · exit code 137', failed: true }, { tone: 'bad', word: 'Stopped', failed: true }, { tone: 'quiet', word: 'Stopped', failed: false }]);
    const init = page(outside, { page: 'service', name: 'db-init' }, tiktok);
    assert.match(init, /State.*Finished/);
    assert.doesNotMatch(init, /k-box-bad|Its log below says why/);
    // The word and the pill: running, with a note that it was not Relay's start
    assert.deepEqual(runSaid({ state: 'running', url: 'http://localhost:5175/', outside: true }), { tone: 'done', word: 'Running', url: 'localhost:5175', note: 'started outside Relay' });
  });

  test('A project with no recipe asks Lead to set it up; Backups lists each with Restore; a service shows its log', () => {
    const none = renderToStaticMarkup(<ProductPage bridge={bridge} project="argus" running={{ view: { recipe: null, problem: null, targets: [], run: null }, now: { target: null, state: 'stopped' }, setup: noop } as never} services={[]} picked={{ page: 'overview' }} onPick={noop} act={act} />);
    assert.match(none, />Ask Lead to set it up<\/button>.*Relay doesn’t know how to run argus yet/);
    const backups = page(running('running', { backups: [{ id: 'b1', at: NOW - 60 * MIN, why: 'before "Fix the export" reaches the product', bytes: 48_000_000 }] }), { page: 'backups' });
    assert.match(backups, />Back up now<\/button>.*What is backed up.*data\/app\.db.*before &quot;Fix the export&quot; reaches the product · 48 MB.*>Restore<\/button>/);
    const service = page(running('running'), { page: 'service', name: 'backup-trial' });
    assert.match(service, /<h3>Stopped · exit code 1<\/h3>.*Log · newest last.*role="switch"/);
  });

});

suite('Run while it starts (docs/design/mockups/run-starting.html, signed off 2026-11-30): the markup of each state', () => {
  // tiktok's real start at 11:31, as the mock-up draws it
  const T0 = new Date(2026, 10, 30, 11, 31, 19).getTime();
  const S = 1000;
  const recipe = { start: 'docker compose -f docker-compose.yml -f docker-compose.native.yml up --build -d && docker compose run --rm backend alembic upgrade head', stop: 'docker compose down', url: 'http://localhost:5175', backup: 'make backup' };
  const LINES = {
    build: 'Image tiktok-backend-dev Built',
    db: '2026-11-30 11:31:52.773 UTC [1] LOG:  database system is ready to accept connections',
    enc: '{"native_encryptor_ipc_ready":true,"network_used":false}',
    sig: '{"native_auth_candidate_ipc_ready":true,"research_only":true,"network_used":false}',
    backendStart: 'INFO:     Started reloader process [1] using StatReload',
    backendNow: 'INFO:     Application startup complete.',
    frontendNow: '➜  Network: http://172.28.0.3:5173/',
    migrate: 'Container tiktok-dev-backend-run-4e03f3e87049 Created',
  };
  const step = (name: string, state: ProductStep['state'], from: number | null, to: number | null, more: Partial<ProductStep> = {}): ProductStep => ({ name, shown: null, state, startedAt: from === null ? null : T0 + from * S, endedAt: to === null ? null : T0 + to * S, line: null, services: false, ...more });
  const up = (frontend: string | null, backend: string): ProductService[] => [
    { name: 'db', state: 'running', port: null, exitCode: null, health: 'healthy', line: LINES.db, lineAt: T0 + 33 * S },
    { name: 'native-encryptor-init', state: 'exited', port: null, exitCode: 0, line: null },
    { name: 'native-signer-init', state: 'exited', port: null, exitCode: 0, line: null },
    { name: 'native-encryptor', state: 'running', port: null, exitCode: null, health: 'healthy', line: LINES.enc, lineAt: T0 + 36 * S },
    { name: 'native-signer', state: 'running', port: null, exitCode: null, health: 'healthy', line: LINES.sig, lineAt: T0 + 36 * S },
    { name: 'backend', state: 'running', port: 8001, exitCode: null, line: backend, lineAt: T0 + 60 * S },
    { name: 'frontend', state: 'running', port: 5175, exitCode: null, line: frontend, lineAt: frontend ? T0 + 45 * S : T0 + 40 * S },
  ];
  const act = { restart: async () => undefined, backupNow: async () => undefined, restore: async () => undefined, restartService: async () => undefined };
  const backups = [{ id: 'b1', at: T0 - 4 * 60 * S, why: 'Backed up when you asked', bytes: 1000 }];
  const page = (state: 'starting' | 'failed' | 'running' | 'stopped', run: Record<string, unknown> | null, services: ProductService[], now: number) =>
    renderToStaticMarkup(
      <ProductPage
        bridge={bridge}
        project="tiktok"
        running={{ view: { recipe, problem: null, targets: [], backups, run: run && { target: 'main', url: recipe.url, reason: null, copied: false, startedAt: T0, ...run } }, now: { target: 'main', state }, start: noop, stop: noop, open: noop, log: noop, setup: noop } as never}
        services={services}
        picked={{ page: 'overview' }}
        onPick={noop}
        act={act}
        now={now}
      />,
    ).replace(/<!-- -->/g, '');
  const STEPS_START = [step('Build its images', 'done', 0, 30, { line: LINES.build }), step('Start its services', 'done', 30, 40, { services: true })];
  const svc = (dot: string, name: string, port: string, word: string, line: string) => `<div class="run-svc" role="button" tabindex="0" title="Its state and live log">${dot}<span class="run-svc-name">${name}</span><span class="run-svc-port">${port}</span><span class="run-svc-word${word === 'Unhealthy' ? ' bad' : ''}">${word}</span>${line}</div>`;
  const dot = (tone: string) => `<span class="rl-dot rl-dot-${tone}" aria-hidden="true"></span>`;
  const said = (text: string) => `<span class="run-line" title="${text.replace(/"/g, '&quot;')}">${text.replace(/"/g, '&quot;')}</span>`;
  const none = (text: string) => `<span class="run-line run-line-none">${text}</span>`;

  test('Starting, 0:42 in: the clock and the last start\'s time; what it is doing now; the steps with their times; the services under the step that starts them, each with its latest line', () => {
    const start = { beganAt: T0, lastGoodMs: 46 * S, tookMs: null, failure: null, note: null, steps: [...STEPS_START, step('Update the database', 'now', 40, null, { shown: 'alembic upgrade head', line: LINES.migrate }), step('Wait for localhost:5175 to answer', 'ahead', null, null, { address: true })] };
    const html = page('starting', { state: 'starting', start }, up(null, LINES.backendStart), T0 + 42 * S);
    assert.match(html, /<h1 class="k-page-title">Starting<\/h1><span class="k-line"><span class="k-spin" aria-hidden="true"><\/span><span class="run-clock">0:42<\/span><span class="rl-muted">last start took 46 s<\/span><\/span>/);
    assert.match(html, /<footer class="editor-actions"><button type="button" class="k-btn" title="Stops it with its stop command"><span class="codicon codicon-debug-stop" aria-hidden="true"><\/span>Stop<\/button><\/footer>/);
    assert.match(html, /<p class="run-intro">Relay is starting tiktok from your project folder\. Now: <b>updating the database<\/b>\. It is running once localhost:5175 answers\.<\/p><ol class="run-steps" aria-label="The start, step by step">/);
    assert.ok(html.includes(`<li class="run-step run-step-done"><span class="run-ico run-ico-done"><span class="codicon codicon-check" aria-hidden="true"></span></span><span class="run-step-name">Build its images</span><span class="run-step-time">30 s</span><div class="run-step-sub">${said(LINES.build)}</div></li>`), html);
    assert.ok(html.includes(`<span class="run-step-name">Start its services</span><span class="run-step-time">10 s</span><div class="run-svcs">${svc(dot('done'), 'db', '', 'Running', said(LINES.db))}${svc(dot('quiet'), 'native-encryptor-init', '', 'Finished', none('Printed nothing'))}`));
    assert.ok(html.includes(svc(dot('done'), 'backend', ':8001', 'Running', said(LINES.backendStart)) + svc(dot('done'), 'frontend', ':5175', 'Running', none('Printed nothing yet'))));
    assert.ok(html.includes(`<li class="run-step run-step-now"><span class="run-ico"><span class="k-spin" aria-hidden="true"></span></span><span class="run-step-name">Update the database<code class="k-code">alembic upgrade head</code></span><span class="run-step-time">0:02</span><div class="run-step-sub">${said(LINES.migrate)}</div><div class="run-step-sub"><span class="run-wait"><span class="k-spin" aria-hidden="true"></span>waiting for it to finish</span></div></li>`));
    assert.ok(html.includes('<li class="run-step run-step-ahead"><span class="run-ico run-ico-ahead"></span><span class="run-step-name">Wait for localhost:5175 to answer</span><span class="run-step-time"></span></li></ol><div class="run-rest"><div class="k-label"><span>Your data</span></div><div class="k-line"><span class="rl-muted">1 backup kept'));
    // (a healthy service just runs: the word is never "healthy"; and it is not yet said to run)
    assert.doesNotMatch(html, /healthy|run-slow|k-box-bad|>Running<\/h1>|Open in browser/);
  });

  test('Slow, 1:31 in: one line above the steps says what it still waits for, and opens the quiet service\'s output; nothing else changes', () => {
    const start = { beganAt: T0, lastGoodMs: 46 * S, tookMs: null, failure: null, note: null, steps: [...STEPS_START, step('Update the database', 'done', 40, 46, { shown: 'alembic upgrade head', line: LINES.migrate }), step('Wait for localhost:5175 to answer', 'now', 46, null, { address: true })] };
    const html = page('starting', { state: 'starting', start }, up(null, LINES.backendNow), T0 + 91 * S);
    assert.match(html, /<span class="run-clock">1:31<\/span><span class="rl-muted">last start took 46 s<\/span>/);
    assert.match(html, /<p class="run-intro">Relay is starting tiktok from your project folder\. Now: <b>waiting for localhost:5175 to answer<\/b>\.<\/p><div class="run-slow"><span class="rl-dot rl-dot-needs" aria-hidden="true"><\/span><span>Slower than last time\. Still waiting for <b>localhost:5175<\/b> to answer: frontend serves it, and has printed nothing for 51 s\.<\/span><button type="button" class="k-btn k-btn-quiet k-btn-sm">frontend’s output<\/button><\/div><ol class="run-steps"/);
    assert.match(html, /<span class="run-step-name">Update the database<code class="k-code">alembic upgrade head<\/code><\/span><span class="run-step-time">6 s<\/span>/);
    assert.match(html, /<li class="run-step run-step-now">.*?<span class="run-step-name">Wait for localhost:5175 to answer<\/span><span class="run-step-time">0:45<\/span><div class="run-step-sub"><span class="run-wait"><span class="k-spin" aria-hidden="true"><\/span>localhost:5175 does not answer yet<\/span><\/div><\/li>/);
  });

  test('Failed, a service never became healthy: Stop stays at the top (it left services running); what failed, at which step, what Lead found, its last lines, and buttons that say what they do', () => {
    const failure = { kind: 'service', what: 'native-signer never became healthy, so backend and frontend did not start.', at: T0 + 72 * S, step: 1, service: 'native-signer', waiting: ['backend', 'frontend'], lines: 'Exception in thread "main" java.lang.UnsatisfiedLinkError: /runtime/natives/libunicorn.so\ndependency failed to start: container tiktok-dev-native-signer-1 is unhealthy', found: 'It stops while loading its native library, so its health check never passes.', looking: false, holder: null };
    const start = { beganAt: T0, lastGoodMs: 46 * S, tookMs: null, failure, note: null, steps: [step('Build its images', 'done', 0, 30, { line: LINES.build }), step('Start its services', 'failed', 30, 72, { services: true }), step('Update the database', 'skipped', null, null, { shown: 'alembic upgrade head' }), step('Wait for localhost:5175 to answer', 'skipped', null, null, { address: true })] };
    const services: ProductService[] = [
      ...up(null, '').slice(0, 4),
      { name: 'native-signer', state: 'running', port: null, exitCode: null, health: 'unhealthy', line: 'Exception in thread "main" java.lang.UnsatisfiedLinkError: /runtime/natives/libunicorn.so' },
      { name: 'backend', state: 'waiting', port: 8001, exitCode: null, line: null, waits: { on: 'native-signer', healthy: true } },
      { name: 'frontend', state: 'waiting', port: 5175, exitCode: null, line: null, waits: { on: 'backend', healthy: false } },
    ];
    const html = page('failed', { state: 'failed', reason: 'native-signer never became healthy, so backend and frontend did not start', start }, services, T0 + 80 * S);
    assert.match(html, /<h1 class="k-page-title">Could not start<\/h1><span class="rl-muted">after 1:12<\/span><footer class="editor-actions"><button type="button" class="k-btn" title="Stops the 3 services this start left running"><span class="codicon codicon-debug-stop" aria-hidden="true"><\/span>Stop<\/button><\/footer>/);
    assert.match(html, /<section class="k-box k-box-bad rl-failure"><div class="k-line"><span class="k-chip k-chip-accent k-chip-bad">Failed<\/span><span class="k-hint">at step 2 of 4 · at \d\d:\d\d<\/span><\/div><h3>native-signer never became healthy, so backend and frontend did not start\.<\/h3><div class="rl-tried"><div class="k-label"><span>What Lead found<\/span><\/div><div class="rl-tried-row"><b>Lead<\/b><p>It stops while loading its native library, so its health check never passes\.<\/p><\/div><\/div><details class="k-fold" open=""><summary><b>The output<\/b><span class="rl-muted">the last lines native-signer printed<\/span><\/summary><pre class="rl-out">Exception in thread &quot;main&quot; java\.lang\.UnsatisfiedLinkError/);
    assert.match(html, /<\/details><div class="k-line"><button type="button" class="k-btn k-btn-primary" title="Lead finds what stops it and sends the fix through a slice, then starts tiktok again">Let Lead fix it, then start again<\/button><button type="button" class="k-btn" title="Runs its start command again, unchanged">Start it again as it is<\/button><button type="button" class="k-btn k-btn-quiet">Open the full output<\/button><\/div><\/section><ol class="run-steps"/);
    assert.ok(html.includes(`<li class="run-step run-step-bad"><span class="run-ico run-ico-bad"><span class="codicon codicon-close" aria-hidden="true"></span></span><span class="run-step-name">Start its services</span><span class="run-step-time">0:42</span><div class="run-svcs">`));
    assert.ok(html.includes(svc(dot('bad'), 'native-signer', '', 'Unhealthy', said('Exception in thread "main" java.lang.UnsatisfiedLinkError: /runtime/natives/libunicorn.so'))));
    assert.ok(html.includes(svc(dot('open'), 'backend', ':8001', 'Waiting', none('Not started: waits for native-signer to be healthy')) + svc(dot('open'), 'frontend', ':5175', 'Waiting', none('Not started: waits for backend'))));
    assert.match(html, /<span class="run-step-name">Update the database<code class="k-code">alembic upgrade head<\/code><\/span><span class="run-step-time">not reached<\/span>/);
    assert.doesNotMatch(html, />Retry<|>Try again<|Start it to try/);
    // While Lead reads it, the owner is not asked yet: no buttons
    const reading = page('failed', { state: 'failed', start: { ...start, failure: { ...failure, found: null, looking: true } } }, services, T0 + 80 * S);
    assert.match(reading, /<b>Lead<\/b><p class="k-line"><span class="k-spin" aria-hidden="true"><\/span>Reading what it printed…<\/p>/);
    assert.doesNotMatch(reading, /Let Lead fix it|Start it again as it is/);
  });

  test('Failed, port 5175 in use by another program: before anything started; the program and its process named by Relay; the owner decides; no Stop, since nothing runs', () => {
    const at = new Date();
    at.setHours(11, 30, 51, 0);
    const failure = { kind: 'port', what: 'Port 5175 is already in use by another program.', at: at.getTime(), step: 0, service: null, waiting: [], lines: '', found: null, looking: false, holder: { port: 5175, pid: '4242', command: 'node' } };
    const start = { beganAt: at.getTime(), lastGoodMs: 46 * S, tookMs: null, failure, note: null, steps: [step('Check localhost:5175 is free', 'failed', null, 0), step('Build its images', 'skipped', null, null), step('Start its services', 'skipped', null, null, { services: true }), step('Update the database', 'skipped', null, null, { shown: 'alembic upgrade head' }), step('Wait for localhost:5175 to answer', 'skipped', null, null, { address: true })] };
    const html = page('failed', { state: 'failed', start }, [], at.getTime() + 5 * S);
    assert.match(html, /<h1 class="k-page-title">Could not start<\/h1><span class="rl-muted">today 11:30[^<]*<\/span><footer class="editor-actions"><\/footer>/);
    assert.match(html, /<span class="k-hint">before anything started · at \d\d:\d\d<\/span><\/div><h3>Port 5175 is already in use by another program\.<\/h3><p class="rl-muted">Relay looks at the port before it starts anything, so nothing of tiktok was started\.<\/p><div class="rl-tried"><div class="k-label"><span>What Relay found<\/span><\/div><div class="rl-tried-row"><b>Relay<\/b><p>The program on port 5175 is node, process 4242\.<\/p><\/div><\/div><div class="k-line"><button type="button" class="k-btn k-btn-primary" title="Lead checks what the program is and stops it only if it belongs to tiktok; otherwise it says so">Let Lead free the port, then start<\/button><button type="button" class="k-btn" title="Once you have closed that program">Start it again<\/button><\/div><\/section>/);
    assert.match(html, /<li class="run-step run-step-bad"><span class="run-ico run-ico-bad">.*?<\/span><\/span><span class="run-step-name">Check localhost:5175 is free<\/span><span class="run-step-time"><\/span><\/li><li class="run-step run-step-ahead"><span class="run-ico run-ico-ahead"><\/span><span class="run-step-name">Build its images<\/span><span class="run-step-time">not reached<\/span><\/li>/);
  });

  test('Running: the steps fold away; the title keeps when it started and how long it took; the services in the same rows, each with its latest line', () => {
    const start = { beganAt: T0, lastGoodMs: 40 * S, tookMs: 46 * S, failure: null, note: null, steps: [] };
    const html = page('running', { state: 'running', startedAt: T0 + 46 * S, start }, up(LINES.frontendNow, LINES.backendNow), T0 + 10 * 60 * S);
    assert.match(html, /<h1 class="k-page-title">Running<\/h1><span class="k-line"><code class="k-code">localhost:5175<\/code><span class="rl-muted">since 11:32[^<]* · started in 46 s<\/span><\/span><footer class="editor-actions"><span class="k-menu">.*?aria-label="More".*?>Stop<\/button><\/span><\/span><button type="button" class="k-btn" title="Stops it with its stop command, then starts it again from your project">Restart<\/button><button type="button" class="k-btn k-btn-primary"><span class="codicon codicon-link-external" aria-hidden="true"><\/span>Open in browser<\/button><\/footer>/);
    assert.ok(html.includes(`<div class="k-label"><span>Services</span></div><div class="run-svcs run-svcs-plain">${svc(dot('done'), 'db', '', 'Running', said(LINES.db))}`));
    assert.ok(html.includes(svc(dot('done'), 'frontend', ':5175', 'Running', said(LINES.frontendNow))));
    assert.doesNotMatch(html, /run-steps|run-intro|k-spin/);
  });

  test('Relay\'s own run found stopped outside Relay (the owner, 2026-11-30): Stopped, with when it was last seen up, and Start; no failure, since nothing failed', () => {
    const html = page('stopped', { state: 'stopped', goneAt: T0 + 60 * S }, [], T0 + 120 * 60 * S);
    assert.match(html, /<h1 class="k-page-title">Stopped<\/h1><span class="rl-muted">it was stopped outside Relay at about 11:32[^<]*<\/span>/);
    assert.match(html, /class="k-btn k-btn-primary"[^>]*><span class="codicon codicon-play"[^>]*><\/span>Start<\/button>/);
    assert.doesNotMatch(html, /k-box-bad|Could not start|outside Relay<\/span><\/span>/);
    assert.deepEqual(runSaid({ state: 'stopped', url: null, goneAt: T0 + 60 * S }).word, 'Stopped');
  });

  test('How it runs: Edit changes it in place, with Start, Stop and Address, and Backup when it has one; Save and Cancel; a refusal said under its field in one line', () => {
    const running = { view: { recipe, problem: null, targets: [], run: null }, now: { target: null, state: 'running' }, setup: noop } as never;
    const shown = renderToStaticMarkup(<HowPage project="tiktok" recipe={recipe} running={running} act={act} />);
    assert.match(shown, /<footer class="editor-actions">.*>Change with Lead<\/button>.*>Edit<\/button><\/footer>/);
    const html = renderToStaticMarkup(<HowPage project="tiktok" recipe={recipe} running={running} act={act} editing refusedAtFirst={{ field: 'start', problem: 'Docker Compose cannot read it: open missing.yml: no such file or directory.' }} />);
    assert.match(html, /<footer class="editor-actions">.*>Cancel<\/button>.*class="k-btn k-btn-primary"[^>]*>Save<\/button><\/footer>/);
    assert.deepEqual([...html.matchAll(/<span class="k-field-name">([^<]+)<\/span>/g)].map((match) => match[1]), ['Start', 'Stop', 'Address', 'Backup', 'After a merge']);
    assert.ok(html.includes(`<label class="k-field"><span class="k-field-name">Start</span><input class="k-input" type="text" aria-label="Start" value="${recipe.start.replace(/&&/g, '&amp;&amp;')}"/><span class="run-refused">Docker Compose cannot read it: open missing.yml: no such file or directory.</span></label>`), html);
    assert.equal((html.match(/run-refused/g) ?? []).length, 1, 'under its own field only');
  });

  test('How it runs › After a merge: one more field under Details, one rule a line; shown as each rule\'s paths and what it does; the Run page says the refresh in one quiet line, and a failed one in the failure box', () => {
    const rules = [
      { when: 'backend/scripts/*.py', run: 'scripts/dev/reload-daemons.sh --rebuild', what: 'reloaded the Blender daemons' },
      { when: ['backend/scripts/*.py', 'physics/**'], restart: ['physics'] },
    ];
    const withRules = { ...recipe, refresh: rules };
    const running = (extra: Record<string, unknown> = {}) => ({ view: { recipe: withRules, problem: null, targets: [], backups: [], run: { target: 'main', state: 'running', url: recipe.url, reason: null, copied: false, startedAt: NOW - 30 * MIN }, ...extra }, now: { target: 'main', state: 'running' }, setup: noop, start: noop, stop: noop, open: noop, log: noop }) as never;
    const html = renderToStaticMarkup(<HowPage project="wan-editor" recipe={withRules} running={running()} act={act} editing />);
    assert.ok(
      html.includes(
        '<label class="k-field"><span class="k-field-name">After a merge</span><textarea class="k-input" rows="3" aria-label="After a merge" placeholder="backend/scripts/*.py: run scripts/dev/reload-daemons.sh # reloaded the daemons">backend/scripts/*.py: run scripts/dev/reload-daemons.sh --rebuild # reloaded the Blender daemons\nbackend/scripts/*.py, physics/**: restart physics</textarea><span class="k-field-help">Done by itself to the running product after each merge that changes those files. One rule a line: the paths, then run a command, restart services, or restart all; after #, what it does in a few words.</span></label>',
      ),
      html,
    );
    const shown = renderToStaticMarkup(<HowPage project="wan-editor" recipe={withRules} running={running()} act={act} />);
    assert.match(shown, /<dt>After a merge<\/dt><dd><span class="k-stack"><span class="k-line"><code class="k-code">backend\/scripts\/\*\.py<\/code><span>reloaded the Blender daemons<\/span><\/span><span class="k-line"><code class="k-code">backend\/scripts\/\*\.py, physics\/\*\*<\/code><span>restarted physics<\/span><\/span><\/span><\/dd>/);
    assert.match(renderToStaticMarkup(<HowPage project="wan-editor" recipe={recipe} running={running()} act={act} />), /<dt>After a merge<\/dt><dd>not set yet: Lead works it out the first time a merge changes files while it runs<\/dd>/);
    assert.match(renderToStaticMarkup(<HowPage project="wan-editor" recipe={{ ...recipe, refresh: [] }} running={running()} act={act} />), /<dt>After a merge<\/dt><dd>nothing: it reloads by itself<\/dd>/);
    // The Run page: the one quiet line once it is done
    const line = 'Refreshed after 03 merged: reloaded the Blender daemons, restarted physics · 12 s';
    const done = { state: 'done', after: '03', beganAt: NOW - 1 * MIN, at: NOW - 1 * MIN + 12_000, did: ['reloaded the Blender daemons', 'restarted physics'], line, failure: null };
    const overview = renderToStaticMarkup(<ProductPage bridge={bridge} project="wan-editor" running={running({ refresh: done })} services={[]} picked={{ page: 'overview' }} onPick={noop} act={act} />);
    assert.ok(overview.includes(`<p class="rl-muted run-refreshed">${line}</p>`), overview);
    // A failed one: the failure box, Lead's reading first, buttons that say what they do
    const what = 'Refreshing it after 03 merged failed: `scripts/dev/reload-daemons.sh --rebuild` ended with exit code 1.';
    const failed = { ...done, state: 'failed', did: [], line: what, failure: { what, lines: 'Not restarting: 1 generation job(s) still running.', found: 'A generation job was still running.', looking: false } };
    const box = renderToStaticMarkup(<ProductPage bridge={bridge} project="wan-editor" running={running({ refresh: failed })} services={[]} picked={{ page: 'overview' }} onPick={noop} act={act} />);
    assert.match(box, /<section class="k-box k-box-bad rl-failure"><div class="k-line"><span class="k-chip k-chip-accent k-chip-bad">Failed<\/span><span class="k-hint">the refresh after 03 merged<\/span><\/div><h3>Refreshing it after 03 merged failed: /);
    assert.match(box, /What Lead found.*<p>A generation job was still running\.<\/p>.*>Let Lead fix the refresh<\/button>.*>Restart it instead<\/button>/);
    assert.doesNotMatch(box, /run-refreshed|>Retry</);
  });
});
