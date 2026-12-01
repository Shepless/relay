import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { AddingPage } from './Adding';
import { DidNote } from '../kit';
import { InsideRelay } from '../inside';
import type { AddingView, Look } from '../../../src/shared/contracts/adding';
import type { Baseline } from '../../../src/shared/contracts/core';

const noop = () => undefined;
const NOW = new Date(2026, 10, 30, 6, 0).getTime();
const S = 1000;

/** tiktok as the look found it (the mock-up's own data, drawn from tiktok's files). */
const look: Look = {
  compose: [
    { file: 'docker-compose.yml', name: 'tiktok-dev', services: ['db', 'redis', 'backend', 'worker', 'scheduler', 'signer', 'frontend'], ports: [{ service: 'backend', port: 8001, variable: 'DEV_BACKEND_PORT' }, { service: 'frontend', port: 5175, variable: 'DEV_FRONTEND_PORT' }], secrets: ['.secrets/a', '.secrets/b', '.secrets/c', '.secrets/d', '.secrets/e'], data: 'db' },
    { file: 'docker-compose.test.yml', name: null, services: ['tests'], ports: [], secrets: [], data: null },
  ],
  make: [
    { name: 'dev', help: null },
    { name: 'dev-down', help: null },
    { name: 'migrate', help: null },
    { name: 'test', help: null },
  ],
  makeNotes: ['configure .secrets first, then make migrate'],
  scripts: [{ part: 'frontend', name: 'test', command: 'vitest run' }],
  env: ['.env'],
  test: { command: 'make test', from: 'makefile', compose: 'docker-compose.test.yml', config: ['frontend/vitest.config.ts'] },
  copies: { copy: ['.env'], link: ['.venv'], install: ['npm --prefix frontend ci'] },
  git: { repo: true, branch: 'main', changed: 0, remote: 'origin', remoteUrl: 'github.com/Shepless/tiktok', ahead: 3, behind: 0 },
  ci: [{ file: '.github/workflows/ci.yml', name: 'Offline Docker checks', runs: ['make install', 'make check'] }],
  docs: { files: ['AGENTS.md', 'IMPLEMENTATION_PLAN.md', 'README.md', 'docs/platform/a.md'], plan: { file: 'IMPLEMENTATION_PLAN.md', milestones: [{ title: 'Safety fixes', goal: null, tasks: 8, done: false }], tasks: 8, left: [] }, topics: [{ name: 'project', title: 'Project', files: ['README.md'] }, { name: 'platform', title: 'Platform', files: ['docs/platform/a.md'] }] },
  tools: ['Claude Code', 'Antigravity'],
  team: [{ name: 'Lead', runner: 'Claude Code', model: 'Fable 5.2' }],
};

const view = (patch: Partial<AddingView>): AddingView => ({
  stage: 'found',
  name: 'tiktok',
  root: '/Users/shepless/Development/tiktok',
  startedAt: NOW - 24 * S,
  addedAt: null,
  rows: [],
  look,
  run: { state: 'guessed', start: 'make dev && make migrate', stop: 'make dev-down', url: 'http://localhost:5175', why: 'its Makefile says “configure .secrets first, then make migrate”, so the start is two of its targets put together.', by: 'files', changed: false },
  plan: 'in',
  brought: null,
  knowledge: { topics: ['project', 'platform'], done: 0 },
  lead: null,
  withoutTests: false,
  ...patch,
});

const recipe = { install: ['npm --prefix frontend ci'], test: 'make test', link: ['.venv'], copy: ['.env'], ports: [], data: [], source: 'manifests' as const };
const baseline = (patch: Partial<Baseline>): Baseline => ({ state: 'none', running: true, recipe, at: null, tookMs: null, commit: '49ec3f0', tail: null, missing: [], hooks: [], ...patch });

/** The page as the shell draws it: its name and buttons go into the bar, here drawn in place. */
const draw = (one: AddingView, line?: Baseline) => renderToStaticMarkup(<InsideRelay.Provider value={{ actions: null, title: null }}><AddingPage view={one} baseline={line} now={NOW} act={noop} /></InsideRelay.Provider>);

/** The page's name and what is beside it, as the bar holds them. */
const bar = (one: AddingView, line?: Baseline) => renderToStaticMarkup(<AddingPage view={one} baseline={line} now={NOW} act={noop} />);

suite('Adding a project: the screens (docs/design/mockups/add-project.html)', () => {
  test('step 2, looking: its clock, Cancel, and the rows as they finish: done with its time and line, the one under way with what it reads, the rest ahead', () => {
    const rows: AddingView['rows'] = [
      { id: 'run', state: 'done', since: NOW - 24 * S, ms: 3 * S, reading: null },
      { id: 'test', state: 'done', since: null, ms: 1 * S, reading: null },
      { id: 'git', state: 'done', since: null, ms: 1 * S, reading: null },
      { id: 'ci', state: 'done', since: null, ms: 1 * S, reading: null },
      { id: 'docs', state: 'now', since: NOW - 18 * S, ms: null, reading: 'docs/design/native-session-auth.md' },
      { id: 'tools', state: 'ahead', since: null, ms: null, reading: null },
    ];
    const one = view({ stage: 'looking', rows, run: null });
    const top = bar(one);
    assert.match(top, /<h1 class="k-page-title">Adding tiktok<\/h1><span class="k-line"><span class="k-spin" aria-hidden="true"><\/span><span class="run-clock">0:24<\/span><span class="rl-muted">looking · reads only<\/span><\/span>/);
    assert.match(top, /<footer class="editor-actions"><button type="button" class="k-btn k-btn-quiet" title="Takes tiktok off Relay’s list; nothing in the folder changed">Cancel<\/button><\/footer>/);
    const html = draw(one);
    assert.match(html, /<p class="run-intro">Relay is looking at <span class="add-path">\/Users\/shepless\/Development\/tiktok<\/span>\. It only reads: nothing is written in the folder\. Then it shows what it found, for you to check\.<\/p><ol class="run-steps" aria-label="What Relay looks at">/);
    assert.match(html, /<li class="run-step run-step-done"><span class="run-ico run-ico-done"><span class="codicon codicon-check" aria-hidden="true"><\/span><\/span><span class="run-step-name">How it runs<\/span><span class="run-step-time">3 s<\/span><div class="run-step-sub"><code class="k-code">docker-compose\.yml<\/code> 7 services · <code class="k-code">Makefile<\/code> dev, dev-down, migrate · ports 8001, 5175 · needs <code class="k-code">\.env<\/code> and <code class="k-code">\.secrets\/<\/code> \(5 files\)<\/div><\/li>/);
    assert.match(html, /<span class="run-step-name">How it’s tested<\/span><span class="run-step-time">1 s<\/span><div class="run-step-sub"><code class="k-code">make test<\/code> in containers · <code class="k-code">docker-compose\.test\.yml<\/code> · <code class="k-code">frontend\/package\.json<\/code> vitest<\/div>/);
    assert.match(html, /<span class="run-step-name">Its git state<\/span><span class="run-step-time">1 s<\/span><div class="run-step-sub">main · nothing uncommitted · 3 commits not on origin \(github\.com\/Shepless\/tiktok\)<\/div>/);
    assert.match(html, /<span class="run-step-name">CI<\/span><span class="run-step-time">1 s<\/span><div class="run-step-sub"><code class="k-code">\.github\/workflows\/ci\.yml<\/code> “Offline Docker checks”: make install, make check<\/div>/);
    assert.match(html, /<li class="run-step run-step-now"><span class="run-ico"><span class="k-spin" aria-hidden="true"><\/span><\/span><span class="run-step-name">Its docs and plans<\/span><span class="run-step-time">0:18<\/span><div class="run-step-sub"><span class="run-line" title="docs\/design\/native-session-auth\.md">docs\/design\/native-session-auth\.md<\/span><\/div><div class="run-step-sub"><span class="run-wait"><span class="k-spin" aria-hidden="true"><\/span>reading its docs and plans<\/span><\/div><\/li>/);
    assert.match(html, /<li class="run-step run-step-ahead"><span class="run-ico run-ico-ahead"><\/span><span class="run-step-name">The AI tools on this Mac<\/span><span class="run-step-time"><\/span><\/li><\/ol>/);
  });

  test('step 3, what Relay found: one word each, Guessed with why, "Looks right" and "Change" only on the guess, the plan as a choice, and "Add tiktok"', () => {
    const one = view({});
    const top = bar(one);
    assert.match(top, /<h1 class="k-page-title">Here’s what I found<\/h1><span class="rl-muted">6 found, 1 guessed, nothing needs you<\/span>/);
    assert.match(top, /<footer class="editor-actions"><button type="button" class="k-btn k-btn-quiet" title="Takes tiktok off Relay’s list; nothing in the folder changed">Cancel<\/button><button type="button" class="k-btn k-btn-primary" title="Adds it as checked here, then checks it can be built">Add tiktok<\/button><\/footer>/);
    const html = draw(one);
    assert.match(html, /<p class="run-intro">tiktok, at <span class="add-path">\/Users\/shepless\/Development\/tiktok<\/span>\. Change what is wrong; the rest is used as found\.<\/p><ol class="add-list" aria-label="What Relay found">/);
    assert.match(html, /<li class="add-item"><span class="k-chip k-chip-needs">Guessed<\/span><div class="add-what"><b>How it runs<\/b><p>From its Makefile: <code class="k-code">make dev<\/code> starts its 7 services, <code class="k-code">make migrate<\/code> updates the database and <code class="k-code">make dev-down<\/code> stops it\. It answers at <b>localhost:5175<\/b> \(<code class="k-code">DEV_FRONTEND_PORT<\/code> in <code class="k-code">\.env<\/code>\)\. Its data is in the <b>db<\/b> service\.<\/p><p class="add-why">Guessed: its Makefile says “configure \.secrets first, then make migrate”, so the start is two of its targets put together\.<\/p><\/div><div class="add-do"><button type="button" class="k-btn k-btn-sm">Looks right<\/button><button type="button" class="k-btn k-btn-quiet k-btn-sm">Change<\/button><\/div><\/li>/);
    assert.match(html, /<li class="add-item"><span class="k-chip k-chip-done">Found<\/span><div class="add-what"><b>How it’s tested<\/b><p><code class="k-code">make test<\/code> runs its tests in containers \(<code class="k-code">docker-compose\.test\.yml<\/code>\)\. Its CI runs <code class="k-code">make install<\/code>, then <code class="k-code">make check<\/code>\.<\/p><\/div><div class="add-do"><button type="button" class="k-btn k-btn-quiet k-btn-sm">Change<\/button><\/div><\/li>/);
    assert.match(html, /<b>What a build copy needs<\/b><p>Each build works in its own copy\. It is given <code class="k-code">\.env<\/code> \(its ports changed to the copy’s own\), is linked to <code class="k-code">\.venv<\/code> and installs with <code class="k-code">npm --prefix frontend ci<\/code>\.<\/p>/);
    assert.match(html, /<b>Main branch<\/b><p><b>main<\/b>, with nothing uncommitted\. 3 commits are not on <code class="k-code">origin<\/code> \(github\.com\/Shepless\/tiktok\) yet\. Finished work is merged into main; Relay pushes nothing\.<\/p>/);
    assert.match(html, /<b>Its plan<\/b><p>Bring in <code class="k-code">IMPLEMENTATION_PLAN\.md<\/code> as the roadmap\? It has <b>1 phase and 8 tasks<\/b>: they become 1 milestone, none started; Lead plans each into slices when you ask\. The file stays as it is\.<\/p><\/div><div class="add-do"><span class="add-seg" role="group" aria-label="Its plan"><button type="button" aria-pressed="true">Bring it in<\/button><button type="button" aria-pressed="false">Leave it out<\/button><\/span><\/div>/);
    assert.match(html, /<b>Its knowledge<\/b><p>Built from 4 docs: <code class="k-code">AGENTS\.md<\/code>, <code class="k-code">IMPLEMENTATION_PLAN\.md<\/code>, <code class="k-code">README\.md<\/code> and the 1 in <code class="k-code">docs\/<\/code>, as 2 topics: project, platform\. In the background, after adding; kept in Relay, not in the folder\.<\/p>/);
    assert.match(html, /<b>Who works on it<\/b><p>Relay’s 1 agent\. <b>Lead<\/b> plans, on Claude Code · Fable 5\.2\.<\/p>/);
    assert.match(html, /<\/ol><p class="rl-muted">Nothing is written in tiktok’s folder: what Relay keeps of it is in Relay’s own\.<\/p>$/);
    // (checked by the owner: Found, said so, and only "Change")
    const checked = draw(view({ run: { ...one.run!, state: 'found', by: 'owner', changed: false, why: null } }));
    assert.match(checked, /<span class="k-chip k-chip-done">Found<\/span><div class="add-what"><b>How it runs<\/b><p>Starts with <code class="k-code">make dev &amp;&amp; make migrate<\/code>, stops with <code class="k-code">make dev-down<\/code>, at <b>localhost:5175<\/b>\. Its data is in the <b>db<\/b> service\.<\/p><p>Checked by you\.<\/p><\/div><div class="add-do"><button type="button" class="k-btn k-btn-quiet k-btn-sm">Change<\/button><\/div>/);
    // (left out: said so, and the choice shows it)
    assert.match(draw(view({ plan: 'out' })), /<p><code class="k-code">IMPLEMENTATION_PLAN\.md<\/code> is left out\. The roadmap starts empty; Lead can bring it in later\.<\/p><\/div><div class="add-do"><span class="add-seg" role="group" aria-label="Its plan"><button type="button" aria-pressed="false">Bring it in<\/button><button type="button" aria-pressed="true">Leave it out<\/button>/);
  });

  test('step 4, proving it: the four steps with their own times, the command beside install and tests, the latest line, what else is under way, and that the owner can leave', () => {
    const one = view({ stage: 'proving', addedAt: NOW - 64 * S, brought: 1 });
    const line = baseline({
      doing: { step: 'test', since: NOW - 64 * S },
      steps: [
        { step: 'copy', state: 'done', since: null, ms: 1 * S, line: null },
        { step: 'give', state: 'done', since: null, ms: 0, line: null },
        { step: 'install', state: 'done', since: null, ms: 11 * S, line: 'added 312 packages in 10s' },
        { step: 'test', state: 'now', since: NOW - 52 * S, ms: null, line: 'backend/tests/unit/test_schedule_and_cursors.py ........................ [ 93%]' },
      ],
    });
    assert.match(bar(one, line), /<h1 class="k-page-title">Checking tiktok can be built<\/h1><span class="k-line"><span class="k-spin" aria-hidden="true"><\/span><span class="run-clock">1:04<\/span><span class="rl-muted">gives up after 30 min<\/span><\/span>/);
    const html = draw(one, line);
    assert.match(html, /<p class="run-intro">Checking it can be built: <b>running its tests, 1 min so far<\/b>\. Nothing is built in tiktok until its tests pass\.<\/p><ol class="run-steps" aria-label="The check, step by step">/);
    assert.match(html, /<span class="run-step-name">Make a fresh copy of main<\/span><span class="run-step-time">1 s<\/span><div class="run-step-sub">at 49ec3f0 · outside the project folder, which is not touched<\/div>/);
    assert.match(html, /<span class="run-step-name">Give it what it needs<\/span><span class="run-step-time">0 s<\/span><div class="run-step-sub"><code class="k-code">\.env<\/code> copied with the copy’s own ports · <code class="k-code">\.venv<\/code> linked<\/div>/);
    assert.match(html, /<span class="run-step-name">Install<code class="k-code">npm --prefix frontend ci<\/code><\/span><span class="run-step-time">11 s<\/span><div class="run-step-sub"><span class="run-line" title="added 312 packages in 10s">added 312 packages in 10s<\/span><\/div>/);
    assert.match(html, /<li class="run-step run-step-now"><span class="run-ico"><span class="k-spin" aria-hidden="true"><\/span><\/span><span class="run-step-name">Run its tests<code class="k-code">make test<\/code><\/span><span class="run-step-time">0:52<\/span><div class="run-step-sub"><span class="run-line" title="[^"]+">backend\/tests\/unit\/test_schedule_and_cursors\.py [.]+ \[ 93%\]<\/span><\/div><div class="run-step-sub"><span class="run-wait"><span class="k-spin" aria-hidden="true"><\/span>its tests are running<\/span><\/div><\/li>/);
    assert.match(html, /<div class="add-also"><div class="k-label"><span>Also under way<\/span><\/div><div class="k-line"><span class="k-spin" aria-hidden="true"><\/span><span>Knowledge: 0 of 2 topics so far<\/span><\/div><div class="k-line"><span class="run-ico run-ico-done"><span class="codicon codicon-check" aria-hidden="true"><\/span><\/span><span>Plan brought in: 1 milestone<\/span><\/div><\/div><p class="rl-muted">You can leave this page\./);
  });

  test('step 6, its tests fail: what Lead found, the output folded, three buttons that name what they do, and the steps with the one that failed', () => {
    const one = view({ stage: 'failed', addedAt: NOW - 79 * S, lead: 'One test expects FAVOURITE_SOURCE_UNAVAILABLE and gets PINNED_ACCOUNT_UNAVAILABLE.' });
    const line = baseline({
      state: 'failed',
      running: false,
      tookMs: 79 * S,
      tail: '1 failed, 1566 passed',
      missing: ['Its tests do not pass in a fresh copy: `make test` ended with exit code 2 on the project as it is, before any slice.'],
      steps: [
        { step: 'copy', state: 'done', since: null, ms: 1 * S, line: null },
        { step: 'give', state: 'done', since: null, ms: 0, line: null },
        { step: 'install', state: 'done', since: null, ms: 11 * S, line: null },
        { step: 'test', state: 'bad', since: null, ms: 67 * S, line: '1 failed, 1566 passed' },
      ],
    });
    assert.match(bar(one, line), /<h1 class="k-page-title">Can’t be built yet<\/h1><span class="rl-muted">after 1:19<\/span>/);
    const html = draw(one, line);
    assert.match(html, /^<section class="k-box k-box-bad rl-failure"><div class="k-line"><span class="k-chip k-chip-accent k-chip-bad">Failed<\/span><span class="k-hint">at step 4 of 4: its tests<\/span><\/div><h3>Its tests do not pass in a fresh copy: <code class="k-code">make test<\/code> ended with exit code 2 on the project as it is, before any slice\.<\/h3><div class="rl-tried"><div class="k-label"><span>What Lead found<\/span><\/div><div class="rl-tried-row"><b>Lead<\/b><p>One test expects FAVOURITE_SOURCE_UNAVAILABLE and gets PINNED_ACCOUNT_UNAVAILABLE\.<\/p><\/div><\/div><details class="k-fold"><summary><b>The output<\/b><span class="rl-muted">the last lines of <code class="k-code">make test<\/code><\/span><\/summary><pre class="rl-out">1 failed, 1566 passed<\/pre><\/details>/);
    assert.match(html, /<div class="k-line"><button type="button" class="k-btn k-btn-primary" title="Lead plans one slice that fixes the test or the code; it is the only slice built until the tests pass">Let Lead fix it as a first slice<\/button><button type="button" class="k-btn" title="Runs the check again from scratch">Check again<\/button><button type="button" class="k-btn" title="Builds are merged with no tests run, until you give it a test command">Add it anyway, without tests<\/button><button type="button" class="k-btn k-btn-quiet">Open the output<\/button><\/div><p class="rl-muted">Nothing is built in tiktok until its tests pass, except the slice that fixes them\.<\/p><\/section>/);
    assert.match(html, /<li class="run-step run-step-bad"><span class="run-ico run-ico-bad"><span class="codicon codicon-close" aria-hidden="true"><\/span><\/span><span class="run-step-name">Run its tests<code class="k-code">make test<\/code><\/span><span class="run-step-time">1:07<\/span><div class="run-step-sub"><span class="run-line" title="1 failed, 1566 passed">1 failed, 1566 passed<\/span><\/div><\/li>/);
    // While Lead is still reading the failure: spinner and Cancel button are shown
    const reading = view({ stage: 'failed', addedAt: NOW - 79 * S, lead: null });
    assert.match(bar(reading, line), /<button type="button" class="k-btn k-btn-quiet"[^>]*>Cancel<\/button>/);
    assert.match(draw(reading, line), /<span class="k-spin" aria-hidden="true"><\/span>Lead is reading the failure…/);
  });

  test('step 5, done: the note "What Relay did", a tick for each thing done and a spinner for what is still under way, and the one next step', () => {
    const html = renderToStaticMarkup(
      <DidNote
        head="What Relay did"
        when="just now"
        lines={[
          { text: 'Added tiktok. Nothing was written in its folder.', working: false },
          { text: 'Knowledge is being built in the background: 2 of 7 topics.', working: true },
          { text: 'Plan brought in from `IMPLEMENTATION_PLAN.md`: 9 milestones, none started.', working: false },
        ]}
        action={{ id: 'planLead', label: 'Plan with Lead' }}
        hint="Lead plans M1 Safety fixes into slices you can build."
        onAct={noop}
      />,
    );
    assert.equal(
      html,
      '<section class="add-did" aria-label="What Relay did"><div class="add-did-head"><b>What Relay did</b><span>just now</span></div><ul>' +
        '<li><span class="run-ico run-ico-done"><span class="codicon codicon-check" aria-hidden="true"></span></span><span>Added tiktok. Nothing was written in its folder.</span></li>' +
        '<li><span class="run-ico"><span class="k-spin" aria-hidden="true"></span></span><span>Knowledge is being built in the background: 2 of 7 topics.</span></li>' +
        '<li><span class="run-ico run-ico-done"><span class="codicon codicon-check" aria-hidden="true"></span></span><span>Plan brought in from <code class="k-code">IMPLEMENTATION_PLAN.md</code>: 9 milestones, none started.</span></li></ul>' +
        '<div class="add-did-do"><button type="button" class="k-btn k-btn-primary k-btn-sm" title="Lead plans M1 Safety fixes into slices you can build.">Plan with Lead</button><span class="rl-muted">Lead plans M1 Safety fixes into slices you can build.</span></div></section>',
    );
    // (pressed: what was chosen, in place of the button)
    assert.match(renderToStaticMarkup(<DidNote head="What Relay did" when="just now" lines={[]} chose="Plan with Lead" />), /<div class="k-ev k-ev-done"><i aria-hidden="true"><\/i><span>You chose <b>Plan with Lead<\/b>\.<\/span><\/div><\/section>$/);
  });
});
