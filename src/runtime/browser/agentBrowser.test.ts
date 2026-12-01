import * as assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Session } from '../../shared/contracts/journal';
import { StoreCore } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';
import { NodeProcessInspector, NodeProcessSpawner, type SpawnSpec } from '../processes/ProcessSpawner';
import { headsUpSaid, installedAppOf } from '../sessions/appHeadsUp';
import { commandOf } from '../acp/requests/PermissionRequests';
import { browsersIn, cwdsIn, inside, orphanBrowsersIn, PROFILES_VAR, profileEnv, profileRootOf } from './agentBrowser';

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

  test('ending a chat ends the browsers started from its agent, by its profile root (in its profile or its environment) or, left to launchd, by running in its copy; one without any is left alone, and one left running is said in Relay\'s health', async function () {
    // (macOS only: where a process runs is read with lsof, and the release build's tests run on the Linux home server)
    if (process.platform !== 'darwin') {
      this.skip();
    }
    this.timeout(20_000);
    const world = new TestWorld();
    const fakes: ChildProcess[] = [];
    const orphans: number[] = [];
    try {
      const home = path.join(world.dir, 'relay-home', 'agent-profiles');
      world.profilesHome = home;
      const copies = path.join(world.dir, 'worktrees');
      const copy = path.join(copies, 'notes-97077aa1', 'slice-03-pin-notes-f709b6');
      const left = path.join(copies, 'notes-97077aa1', 'slice-02-edit-in-place-daad20');
      fs.mkdirSync(copy, { recursive: true });
      fs.mkdirSync(left, { recursive: true });
      const runtime = world.open();
      const open = async (cwd = world.dir) => ((await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd })) as { ok: true; value: Session }).value;
      const ending = await open(copy);
      const staying = await open();
      // Fake browsers: plain Node, named as a browser is (never a real Chrome), each waiting until it is ended
      const fake = (argv0: string, args: string[], env: Record<string, string> = {}) => {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', ...args], { argv0, env: { ...process.env, ...env }, stdio: 'ignore', detached: true });
        fakes.push(child);
        return child.pid as number;
      };
      // (one whose script has ended: its parent is gone, so it is launchd's, and it runs where it was started)
      const orphan = (argv0: string, args: string[], cwd: string) => {
        const pid = Number(execFileSync(process.execPath, ['-e', `const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', ...${JSON.stringify(args)}], { argv0: ${JSON.stringify(argv0)}, cwd: ${JSON.stringify(cwd)}, detached: true, stdio: 'ignore' }); c.unref(); process.stdout.write(String(c.pid));`], { encoding: 'utf8' }));
        orphans.push(pid);
        return pid;
      };
      const alive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
      const byDir = fake(chrome, ['--headless', `--user-data-dir=${path.join(profileRootOf(home, ending.id), 'shots')}`]);
      // (Playwright's headless shell, its profile elsewhere, started in the project folder and not a copy: known by the
      // profile root its environment carries, which macOS shows for a browser that is not hardened, 2026-12-01)
      const byEnv = fake('/Users/me/Library/Caches/ms-playwright/chromium_headless_shell-1254/chrome-headless-shell-mac-arm64/chrome-headless-shell', ['--headless', '--user-data-dir=/tmp/playwright_chromiumdev_profile-x'], profileEnv(home, ending.id));
      // (Antigravity's: its profile outside Relay's, its script ended; a real Chrome shows no environment to ps -E)
      const byCopy = orphan('/tmp/x/chrome-headless-shell', ['--headless', '--user-data-dir=/tmp/ch-MYOAJh'], copy);
      const others = fake(chrome, ['--headless', `--user-data-dir=${path.join(profileRootOf(home, staying.id), 'p')}`]);
      // (left in another copy of this project, from the last run: ended at the next start)
      const fromBefore = orphan(chrome, ['--headless=new', '--user-data-dir=/tmp/elsewhere'], left);
      // (the owner's own Chrome: no profile root of an agent's, and it runs in /, whatever its parent)
      const owners = fake(chrome, ['--user-data-dir=/tmp/owners-profile']);
      const ownersAlone = orphan(chrome, ['--user-data-dir=/tmp/owners-profile-2'], '/');
      const inspector = new NodeProcessInspector();
      const deadline = Date.now() + 5000;
      while (inspector.browsers(home, copies).length < 5 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.deepEqual(inspector.browsers(home, copies).map((browser) => [browser.pid, browser.sessionId ?? browser.cwd?.replace(/^\/private/, '')]).sort(), [[byDir, ending.id], [byEnv, ending.id], [byCopy, copy.replace(/^\/private/, '')], [others, staying.id], [fromBefore, left.replace(/^\/private/, '')]].sort());
      assert.deepEqual(inspector.browsers(home).map((browser) => browser.pid).sort(), [byDir, byEnv, others].sort(), 'by where it runs only when asked');

      await runtime.sessions.close(ending.id);
      const until = Date.now() + 5000;
      while ((alive(byDir) || alive(byEnv) || alive(byCopy)) && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.ok(!alive(byDir) && !alive(byEnv) && !alive(byCopy), 'its browsers are ended with it');
      assert.ok(alive(others), 'another chat\'s browser is left alone');
      assert.ok(alive(fromBefore), 'and one in another copy');
      assert.ok(alive(owners) && alive(ownersAlone), 'and so are the ones the owner opened');
      const health = runtime.health.check(world.time);
      assert.deepEqual(health.filter((finding) => finding.kind === 'agent_browser').map((finding) => [finding.severity, finding.count]), [['warning', 3]]);

      // At the next start, what an agent of this project left is ended too: by its profile root, or in one of its copies
      const raw = new StoreCore({ path: world.storePath });
      raw.run(`INSERT INTO worktrees (id, repo_root, path, branch, base_commit, state, step, created_at, removed_at) VALUES ('w-2', ?, ?, 'relay/slice-02', 'abc', 'removed', 'removed', 1, 2)`, world.dir, left);
      raw.close();
      fs.rmSync(left, { recursive: true, force: true });
      const next = world.open();
      await next.start();
      const after = Date.now() + 5000;
      while ((alive(others) || alive(fromBefore)) && Date.now() < after) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.ok(!alive(others), 'left from the last run: ended at the start');
      assert.ok(!alive(fromBefore), 'and one left in a copy of this project\'s, removed since');
      assert.ok(alive(owners) && alive(ownersAlone), 'the owner\'s still left alone');
    } finally {
      for (const pid of [...fakes.map((child) => child.pid as number), ...orphans]) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // (ended)
        }
      }
      await world.shutdown();
    }
  });

  test('the browsers in a process listing are found by an agent\'s profile root, the program told apart from its arguments; those left to launchd are looked at by where they run', () => {
    const home = '/Users/me/.relay/agent-profiles';
    const listing = [
      '  101     1 Mon Nov 30 19:25:16 2026     /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless=new --user-data-dir=/var/folders/x/puppeteer_dev_chrome_profile-1',
      `  102   500 Mon Nov 30 19:25:16 2026     /Users/me/Library/Caches/ms-playwright/chromium_headless_shell-1148/chrome-mac/headless_shell --headless --user-data-dir=${home}/s-2/a`,
      `  103   102 Mon Nov 30 19:25:16 2026     /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper (Renderer).app/Contents/MacOS/Google Chrome Helper (Renderer) --type=renderer --user-data-dir=${home}/s-2/a`,
      '  104     1 Mon Nov 30 08:00:00 2026     /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      `  105   500 Mon Nov 30 19:25:16 2026     node vite.js --user-data-dir=${home}/s-1`,
      '  106   500 Mon Nov 30 19:25:16 2026     /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless --user-data-dir=/tmp/x',
      `  107     1 Mon Nov 30 19:25:16 2026     /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless --user-data-dir=${home}/s-3/p`,
      // (with ps -E: Playwright's headless shell shows the environment it inherited from its agent; a Chrome with no
      // arguments and its environment is still a Chrome; a dev server that carries the root is no browser)
      `  108   500 Mon Nov 30 19:25:16 2026     /Users/me/Library/Caches/ms-playwright/chromium_headless_shell-1254/chrome-headless-shell-mac-arm64/chrome-headless-shell --headless --user-data-dir=/var/folders/x/playwright_chromiumdev_profile-1 HOME=/Users/me ${PROFILES_VAR}=${home}/s-4 PATH=/usr/bin`,
      '  109     1 Mon Nov 30 08:00:00 2026     /Applications/Google Chrome.app/Contents/MacOS/Google Chrome HOME=/Users/me',
      `  110   500 Mon Nov 30 19:25:16 2026     node vite.js ${PROFILES_VAR}=${home}/s-1`,
    ].join('\n');
    assert.deepEqual(
      browsersIn(listing, home).map((found) => [found.pid, found.sessionId]),
      [
        [102, 's-2'],
        [107, 's-3'],
        [108, 's-4'],
      ],
      'a helper (103) and a dev server (105, 110) are never taken',
    );
    assert.deepEqual(orphanBrowsersIn(listing, home).map((found) => found.pid), [101, 104, 109], 'launchd\'s, with no profile root: where they run decides (one under a process, 106, is that process\'s)');
    assert.deepEqual([...cwdsIn('p101\nfcwd\nn/Users/me/.relay/worktrees/notes-1/slice-03\np104\nfcwd\nn/\n')], [[101, '/Users/me/.relay/worktrees/notes-1/slice-03'], [104, '/']]);
    assert.deepEqual(
      [inside('/Users/me/.relay/worktrees/notes-1/slice-03/web', '/Users/me/.relay/worktrees'), inside('/', '/Users/me/.relay/worktrees'), inside('/Users/me/.relay/worktrees-old', '/Users/me/.relay/worktrees'), inside('/private/var/folders/a/b', '/var/folders/a')],
      [true, false, false, true],
    );
  });
});
