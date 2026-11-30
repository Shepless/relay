import * as assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Session } from '../../shared/contracts/journal';
import { TestWorld } from '../testing/harness';
import { NodeProcessInspector, NodeProcessSpawner, type SpawnSpec } from '../processes/ProcessSpawner';
import { headsUpSaid, installedAppOf } from '../sessions/appHeadsUp';
import { commandOf } from '../acp/requests/PermissionRequests';
import { browsersIn, PROFILES_VAR, profileEnv, profileRootOf } from './agentBrowser';

const script = (...steps: Record<string, unknown>[]) => JSON.stringify({ steps });

suite('Installed apps and agents\' browsers', () => {
  test('a heads-up is due for each way an agent starts an installed app, named from its bundle; never for a plain command', () => {
    const run = (command: string) => installedAppOf({ toolKind: 'execute', title: command })?.app;
    assert.deepEqual(
      [
        'open -a "Google Chrome" http://127.0.0.1:5179',
        'open -a Safari',
        'open -b com.google.Chrome http://127.0.0.1:5179',
        'open "/Applications/Visual Studio Code.app"',
        'open http://127.0.0.1:5179',
        '"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --screenshot=a.png http://127.0.0.1:5179',
        'cd frontend && VITE_API_URL=x nohup /Applications/Google\\ Chrome.app/Contents/MacOS/Google\\ Chrome --headless &',
        `osascript -e 'tell application "Finder" to get name of every window'`,
        `bash -lc 'open -a Preview shots/a.png'`,
        `node -e "const { chromium } = require('playwright'); chromium.launch({ channel: 'chrome' })"`,
        `node -e "require('puppeteer').launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })"`,
      ].map(run),
      ['Google Chrome', 'Safari', 'Google Chrome', 'Visual Studio Code', 'your web browser', 'Google Chrome', 'Google Chrome', 'Finder', 'Preview', 'Google Chrome', 'Google Chrome'],
    );
    // A script the agent writes or runs, from the step's input (Antigravity's CommandLine is read as the command)
    assert.equal(installedAppOf({ toolKind: 'edit', title: 'File scratch/audit.mjs', input: { Path: '/x/audit.mjs', CodeContent: "const browser = await puppeteer.launch({ headless: 'new', executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });\nawait page.screenshot({ path: 'shots/a.png' });" } })?.app, 'Google Chrome');
    assert.equal(installedAppOf({ toolKind: 'edit', title: 'Edit e2e/config.ts', input: { content: "use: { channel: 'msedge' }" } })?.app, 'Microsoft Edge');
    assert.equal(installedAppOf({ toolKind: 'execute', title: 'Run shell command', command: commandOf({ CommandLine: 'open -a "Google Chrome"' }) })?.app, 'Google Chrome');
    assert.equal(installedAppOf({ toolKind: 'execute', title: 'Shell', command: commandOf({ command: ['bash', '-lc', 'open -a Firefox'] }) })?.app, 'Firefox');

    // Plain commands: nothing
    for (const command of [
      'ls -d "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" 2>/dev/null',
      'find /Applications -maxdepth 1 -name "*.app"',
      'cp "/Applications/Foo.app/Contents/Info.plist" /tmp/info.plist',
      'npx vite --host 127.0.0.1 --port 5179',
      'git status --short',
      'open shots/a.png',
      'grep -rn "openFile" src',
      'npx playwright test',
    ]) {
      assert.equal(installedAppOf({ toolKind: 'execute', title: command }), undefined, command);
    }
    // (a read or an edit titled with such a path is not a command)
    assert.equal(installedAppOf({ toolKind: 'read', title: 'open -a Safari' }), undefined);

    assert.equal(headsUpSaid('UIDesigner', { app: 'Google Chrome', screenshots: true }), 'UIDesigner is opening Google Chrome to take screenshots. macOS may ask about Relay using it: that is this. Allowing it is safe.');
    assert.equal(headsUpSaid('Lead', { app: 'Finder', screenshots: false }), 'Lead is opening Finder. macOS may ask about Relay using it: that is this. Allowing it is safe.');
  });

  test('in a chat, the heads-up is a card put before the step and a toast, once per app per chat, from a step or a permission request; the agent is never held', async () => {
    const world = new TestWorld();
    try {
      world.permissions = 'auto';
      const runtime = world.open();
      const toasts: string[] = [];
      runtime.onHeadsUp(({ text }) => toasts.push(text));
      const open = async () => ((await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'antigravity', cwd: world.dir })) as { ok: true; value: Session }).value;
      const session = await open();
      const chrome = '"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --screenshot=a.png http://127.0.0.1:5179';
      runtime.sessions.send(session.id, {
        source: 'user',
        text: script(
          { tool: { id: 'shot-1', title: chrome, kind: 'execute', status: 'completed' } },
          { tool: { id: 'shot-2', title: chrome, kind: 'execute', status: 'completed' } },
          { tool: { id: 'look', title: 'git status', kind: 'execute', status: 'completed' } },
          { permission: { id: 'finder', title: 'Run shell command', kind: 'execute', input: { CommandLine: `osascript -e 'tell application "Finder" to activate'` } } },
          { say: ' done' },
        ),
      });
      await runtime.sessions.settled(session.id);
      const items = runtime.journal.listItems(session.id);
      const cards = items.filter((item) => item.kind === 'notice' && item.payload.noticeKind === 'app_heads_up');
      assert.deepEqual(cards.map((card) => card.payload.app), ['Google Chrome', 'Finder'], 'once per app');
      assert.equal(cards[0].payload.text, 'Coder is opening Google Chrome to take screenshots. macOS may ask about Relay using it: that is this. Allowing it is safe.');
      assert.ok(items.indexOf(cards[0]) < items.findIndex((item) => item.itemId.endsWith('shot-1') || item.payload.callId === 'shot-1'), 'said before the step');
      assert.deepEqual(toasts, cards.map((card) => card.payload.text), 'the same words as a toast');
      // Nothing held: the request was allowed as ever and the reply went on
      assert.ok(items.some((item) => String(item.payload.text ?? '').includes('permission: allow')));
      assert.equal(runtime.journal.getSession(session.id)?.state, 'idle');
      // Another chat is told again
      const other = await open();
      runtime.sessions.send(other.id, { source: 'user', text: script({ tool: { id: 'o', title: 'open -a "Google Chrome" http://x', kind: 'execute' } }) });
      await runtime.sessions.settled(other.id);
      assert.equal(toasts.length, 3);
    } finally {
      await world.shutdown();
    }
  });

  test('every agent is started with a profile root of its own under Relay\'s folder, whatever its AI tool', async () => {
    const world = new TestWorld();
    try {
      const home = path.join(world.dir, 'relay-home', 'agent-profiles');
      world.profilesHome = home;
      const real = new NodeProcessSpawner();
      const started: SpawnSpec[] = [];
      world.spawner = { spawn: (spec) => (started.push(spec), real.spawn(spec)) };
      const runtime = world.open();
      const kinds = ['claude', 'codex', 'antigravity', 'generic'];
      const sessions: Session[] = [];
      for (const runnerKind of kinds) {
        const session = ((await runtime.sessions.open({ agentName: 'Coder', runnerKind, cwd: world.dir })) as { ok: true; value: Session }).value;
        sessions.push(session);
        assert.equal(runtime.sessions.send(session.id, { source: 'user', text: script({ say: 'ok' }) }).ok, true);
        await runtime.sessions.settled(session.id);
      }
      const agents = started.filter((spec) => spec.args.some((arg) => arg.endsWith('fakeAcpAgent.js')));
      assert.equal(agents.length, kinds.length);
      for (const [index, spec] of agents.entries()) {
        assert.equal(spec.env?.[PROFILES_VAR], profileRootOf(home, sessions[index].id), kinds[index]);
        assert.ok(fs.existsSync(profileRootOf(home, sessions[index].id)), 'made for it');
      }
      // Closed, its folder goes with it
      await runtime.sessions.close(sessions[0].id);
      assert.equal(fs.existsSync(profileRootOf(home, sessions[0].id)), false);
    } finally {
      await world.shutdown();
    }
  });

  test('ending a chat ends the browsers started from its agent, and leaves alone one without its profile root; one left running is said in Relay\'s health', async function () {
    // (macOS only: a process's environment is read with `ps -E`, which Linux's ps does not have; Relay runs on a Mac,
    // and the release build's tests run on the Linux home server)
    if (process.platform !== 'darwin') {
      this.skip();
    }
    this.timeout(20_000);
    const world = new TestWorld();
    const fakes: ChildProcess[] = [];
    try {
      const home = path.join(world.dir, 'relay-home', 'agent-profiles');
      world.profilesHome = home;
      const runtime = world.open();
      const open = async () => ((await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: world.dir })) as { ok: true; value: Session }).value;
      const ending = await open();
      const staying = await open();
      // Fake browsers: plain Node, named as a browser is (never a real Chrome), each waiting until it is ended
      const fake = (argv0: string, args: string[], env: Record<string, string> = {}) => {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', ...args], { argv0, env: { ...process.env, ...env }, stdio: 'ignore', detached: true });
        fakes.push(child);
        return child;
      };
      const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
      const byDir = fake(chrome, ['--headless', `--user-data-dir=${path.join(profileRootOf(home, ending.id), 'shots')}`]);
      // (one whose script put its profile elsewhere: known by the profile root it inherited from the agent)
      const byEnv = fake('/tmp/x/chrome-headless-shell', ['--headless', '--user-data-dir=/tmp/elsewhere'], profileEnv(home, ending.id));
      const others = fake(chrome, ['--headless', `--user-data-dir=${path.join(profileRootOf(home, staying.id), 'p')}`]);
      // (the owner's own Chrome: no profile root of an agent's)
      const owners = fake(chrome, ['--user-data-dir=/tmp/owners-profile']);
      const inspector = new NodeProcessInspector();
      const deadline = Date.now() + 5000;
      while (inspector.browsers(home).length < 3 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.deepEqual(inspector.browsers(home).map((browser) => [browser.pid, browser.sessionId]).sort(), [[byDir.pid, ending.id], [byEnv.pid, ending.id], [others.pid, staying.id]].sort());

      await runtime.sessions.close(ending.id);
      const gone = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;
      const until = Date.now() + 5000;
      while (!(gone(byDir) && gone(byEnv)) && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.ok(gone(byDir) && gone(byEnv), 'its browsers are ended with it');
      assert.ok(!gone(others), 'another chat\'s browser is left alone');
      assert.ok(!gone(owners), 'and so is one the owner opened');
      const health = runtime.health.check(world.time);
      assert.deepEqual(health.filter((finding) => finding.kind === 'agent_browser').map((finding) => [finding.severity, finding.count]), [['warning', 2]]);

      // At the next start, what an agent of this project left is ended too
      const next = world.open();
      await next.start();
      const after = Date.now() + 5000;
      while (!gone(others) && Date.now() < after) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.ok(gone(others), 'left from the last run: ended at the start');
      assert.ok(!gone(owners), 'the owner\'s still left alone');
    } finally {
      for (const child of fakes) {
        try {
          process.kill(child.pid as number, 'SIGKILL');
        } catch {
          // (ended)
        }
      }
      await world.shutdown();
    }
  });

  test('the browsers in a process listing are found by an agent\'s profile root, the program told apart from its arguments', () => {
    const home = '/Users/me/.relay/agent-profiles';
    const listing = [
      `  101 Mon Nov 30 19:25:16 2026     /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless=new --user-data-dir=/var/folders/x/puppeteer_dev_chrome_profile-1 HOME=/Users/me ${PROFILES_VAR}=${home}/s-1 PATH=/usr/bin`,
      `  102 Mon Nov 30 19:25:16 2026     /Users/me/Library/Caches/ms-playwright/chromium_headless_shell-1148/chrome-mac/headless_shell --headless --user-data-dir=${home}/s-2/a`,
      `  103 Mon Nov 30 19:25:16 2026     /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper (Renderer).app/Contents/MacOS/Google Chrome Helper (Renderer) --type=renderer --user-data-dir=${home}/s-2/a`,
      '  104 Mon Nov 30 08:00:00 2026     /Applications/Google Chrome.app/Contents/MacOS/Google Chrome HOME=/Users/me',
      `  105 Mon Nov 30 19:25:16 2026     node vite.js ${PROFILES_VAR}=${home}/s-1`,
    ].join('\n');
    assert.deepEqual(
      browsersIn(listing, home).map((found) => [found.pid, found.sessionId]),
      [
        [101, 's-1'],
        [102, 's-2'],
      ],
      "the owner's own Chrome (104), a helper (103) and a dev server (105) are never taken",
    );
  });
});
