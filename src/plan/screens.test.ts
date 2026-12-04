// test-seconds: 3
import * as assert from 'assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { useRecordsRoot } from '../runtime/records';
import { Runtime } from '../runtime/Runtime';
import { readSettings } from '../shared/settings';
import { useWorkspace } from '../utils/Workspace';
import { healthHost } from './health';
import type { HostEnv } from './hostEnv';
import { knowledgeHost } from './knowledge';
import { createPlan } from './PlanService';
import { screenRequests, syncOwns } from './screenRequests';
import { subscriptionsHost } from './subscriptions';
import { teamHost } from './team';
import { ADDED_NOTE, addingRequests } from './adding';
import { planRequests } from './planRequests';
import { windowRequests } from '../app/engine/windowRequests';
import { slowPress, slowRequest } from './health';
import { hostRequests } from '../shared/contracts/webviewProtocol';

suite('The screens’ parts, wherever Relay runs', () => {
  let tmp: string;
  let runtime: Runtime;
  const stops: (() => void)[] = [];
  const told: string[] = [];
  let saved: Record<string, unknown> = {};

  setup(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-screens-')));
    execFileSync('git', ['init', '-q', '-b', 'main', path.join(tmp, 'project')]);
    runtime = new Runtime({ storePath: path.join(tmp, 'relay.db') });
    saved = {};
    told.length = 0;
  });
  teardown(async () => {
    stops.splice(0).forEach((stop) => stop());
    useRecordsRoot((project) => path.join(project, '.relay'));
    useWorkspace(undefined);
    await runtime.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  /** The app's way of running: records outside the project, settings from Relay's own, every question "not now". */
  function inTheApp() {
    const root = path.join(tmp, 'project');
    const records = path.join(tmp, 'records');
    useRecordsRoot((project) => (project === root ? records : path.join(project, '.relay')));
    useWorkspace({ folders: () => [root], setting: (key) => saved[key], onSettingsChange: () => () => undefined, onFoldersChange: () => () => undefined });
    const state = new Map<string, unknown>();
    const env: HostEnv = {
      root: () => root,
      folders: () => [root],
      installRoot: path.resolve(__dirname, '..', '..'),
      version: '1.0.0',
      runningIn: 'the Relay app',
      storageDir: path.join(tmp, 'storage'),
      watchRecords: () => () => undefined,
      state: { get: (key) => state.get(key) as never, set: (key, value) => void state.set(key, value) },
      settings: readSettings(() => undefined),
      leadAgent: () => 'Lead',
      openChat: () => undefined,
      openToRead: async () => undefined,
      openToEdit: async () => undefined,
      ask: async () => undefined,
      confirm: async () => false,
      pick: async () => undefined,
      withProgress: (_title, work) => work(),
      notify: () => undefined,
      copy: async () => undefined,
      trash: async () => undefined,
      openExternal: async () => undefined,
      showText: async () => undefined,
      showDiff: async () => undefined,
      openSettings: async () => undefined,
      showGit: async () => undefined,
      runInTerminal: () => undefined,
      writeAgents: async (agents) => void (saved.agents = agents),
      onDispose: (stop) => void stops.push(stop),
    };
    const plan = createPlan(env, runtime, () => undefined);
    const subs = subscriptionsHost(env, runtime, () => undefined);
    const team = teamHost(env, runtime, subs.catalogs, () => undefined);
    const knowledge = knowledgeHost(env, runtime, () => undefined);
    const health = healthHost(env, runtime, () => undefined);
    return { root, records, env, plan, knowledge, screens: screenRequests({ env, runtime, plan, knowledge, team, subs, health, tell: (topic) => told.push(topic) }) };
  }
  const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');

  test('knowledge upkeep waiting is made again from its cause on every check: a topic filled in no longer waits for deep research', async () => {
    saved['knowledge.checkSources'] = false;
    saved['knowledge.deepPerDay'] = 0;
    const { root, records, knowledge } = inTheApp();
    const { createArea } = await import('../team/Knowledge');
    const area = createArea(path.join(records, 'knowledge'), 'Payments', 'how card payments work', 'project', root);
    await knowledge.check();
    const upkeep = () => knowledge.get().topics.find((topic) => topic.name === area.name)?.upkeep;
    assert.strictEqual(upkeep()?.state, 'waiting', 'nearly empty: it waits for deep research');
    assert.strictEqual(upkeep()?.kind, 'deep');
    // Filled in by hand: its plan has gone, and so has its place in the queue
    fs.writeFileSync(path.join(area.dir, 'overview.md'), `# Overview\n\n${words(80)}\n`);
    await knowledge.check();
    assert.strictEqual(upkeep()?.state, 'none');
  });

  test('with no deep research a day, a topic that needs it says "Deep research is off", not that it waits', async () => {
    saved['knowledge.checkSources'] = false;
    saved['knowledge.deepPerDay'] = 0;
    const { root, records, knowledge } = inTheApp();
    const { createArea } = await import('../team/Knowledge');
    const area = createArea(path.join(records, 'knowledge'), 'Payments', 'how card payments work', 'project', root);
    await knowledge.check();
    const upkeep = knowledge.get().topics.find((topic) => topic.name === area.name)?.upkeep;
    assert.strictEqual(upkeep?.off, true);
    assert.match(upkeep?.why ?? '', /^Deep research is off/);
    // (with one a day it waits, as before)
    saved['knowledge.deepPerDay'] = 1;
    assert.strictEqual(knowledge.get().topics.find((topic) => topic.name === area.name)?.upkeep.off, undefined);
  });

  test('a topic\'s health is checked again when its files change: "file is gone" goes once the file is back, and a host name is never taken for a file', async () => {
    saved['knowledge.checkSources'] = false;
    saved['knowledge.deepPerDay'] = 0;
    const { root, records, knowledge } = inTheApp();
    const { createArea } = await import('../team/Knowledge');
    const area = createArea(path.join(records, 'knowledge'), 'Payments', 'how card payments work', 'project', root);
    const toCheck = () => knowledge.get().topics.find((topic) => topic.name === area.name)?.toCheck.map((issue) => issue.text) ?? [];
    // (written after the host was made: only a change to its files has it checked again. What the folder watch calls
    // is called here and awaited: the watch itself is the operating system's, and may see a change late or, just
    // after it was set up, not at all, so it is not what this waits on)
    fs.writeFileSync(path.join(area.dir, 'current-state.md'), `# Current state\n\nThe API runs at \`host.docker.internal:8080\` and is in \`src/pay.ts\`. ${words(80)}\n`);
    await knowledge.touched();
    assert.ok(toCheck().some((text) => /src\/pay\.ts/.test(text)), toCheck().join(' | '));
    assert.strictEqual(toCheck().some((text) => /host\.docker\.internal/.test(text)), false, toCheck().join(' | '));
    // The file is put back, and the topic touched: the flag goes without waiting a day
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'pay.ts'), 'export {};\n');
    fs.appendFileSync(path.join(area.dir, 'current-state.md'), '\nChecked.\n');
    await knowledge.touched();
    assert.strictEqual(toCheck().some((text) => /src\/pay\.ts.*no longer exists/.test(text)), false, toCheck().join(' | '));
    // (a change while a full check is under way is re-checked after that check, never dropped)
    fs.rmSync(path.join(root, 'src', 'pay.ts'));
    const full = knowledge.check();
    await knowledge.touched();
    await full;
    assert.ok(toCheck().some((text) => /src\/pay\.ts/.test(text)), toCheck().join(' | '));
  });

  test('every part answers in the app: knowledge, team, AI tools, health, git, setup, folders', async () => {
    const { root, screens } = inTheApp();
    const h = screens.handlers;
    assert.deepStrictEqual(((await h['host.knowledge.get']()) as { topics: unknown[] }).topics, []);
    assert.ok(Array.isArray(((await h['host.team.get']()) as { agents: unknown[] }).agents));
    assert.ok(Array.isArray(await h['host.subs.get']()));
    assert.deepStrictEqual(((await h['host.health.get']()) as { now: unknown[] }).now, []);
    assert.strictEqual(((await h['host.git.get']()) as { branch: string | null }).branch, 'main');
    assert.strictEqual(((await h['host.setup.get']()) as { root: string }).root, root);
    assert.deepStrictEqual(await h['host.folders'](), { folders: [{ name: 'project', path: root }] });
  });

  test('what the owner sends is remembered for Up and Down, once per message, in the project’s own state', async () => {
    const { screens } = inTheApp();
    const h = screens.handlers;
    await h['host.said.add']({ text: 'fix the export button' });
    await h['host.said.add']({ text: 'fix the export button' });
    await h['host.said.add']({ text: 'and the camera' });
    assert.deepStrictEqual(await h['host.said.get'](), { messages: ['fix the export button', 'and the camera'] });
  });

  test('a knowledge topic made by the owner is kept in the records outside the project', async () => {
    const { root, records, screens } = inTheApp();
    // (no dialogs yet in the app: the topic is made the way the extension's create makes it, then read back)
    const { createArea } = await import('../team/Knowledge');
    createArea(path.join(records, 'knowledge'), 'Payments', 'how card payments work', 'project', root);
    const topics = ((await screens.handlers['host.knowledge.get']()) as { topics: { name: string; title: string }[] }).topics;
    assert.deepStrictEqual(topics.map((topic) => topic.title), ['Payments']);
    assert.strictEqual(fs.existsSync(path.join(root, '.relay')), false, 'nothing written into the project');
  });

  test('a quick check of a topic kept in the records outside the project is not refused as "not one of this project\'s own"', async () => {
    const { root, records, screens } = inTheApp();
    const { createArea } = await import('../team/Knowledge');
    createArea(path.join(records, 'knowledge'), 'Payments', 'how card payments work', 'project', root);
    const answer = (await screens.handlers['host.knowledge.refresh']({ name: 'payments', kind: 'quick' })) as { problem: string | null };
    assert.notStrictEqual(answer.problem, "That topic is not one of this project's own.");
  });

  test('a project whose roadmap is in the records outside it is not offered one, whatever plan document it keeps', async () => {
    const { root, records } = inTheApp();
    fs.writeFileSync(path.join(root, 'IMPLEMENTATION_PLAN.md'), '# The plan\n');
    const { inspectProject } = await import('../host/projectSetup');
    const before = (await inspectProject(root, { agentErrors: [], buildAtOnce: 2 })).find((item) => item.id === 'roadmap');
    assert.deepStrictEqual(before?.actions.map((action) => action.id), ['roadmapFrom'], 'with no roadmap, the plan document is offered');
    fs.mkdirSync(records, { recursive: true });
    fs.writeFileSync(path.join(records, 'roadmap.md'), '# Roadmap\n\n## m1: First\n\n- status: active\n');
    const after = (await inspectProject(root, { agentErrors: [], buildAtOnce: 2 })).find((item) => item.id === 'roadmap');
    assert.strictEqual(after?.state, 'ok');
    assert.deepStrictEqual(after?.actions, []);
    // (and a `.relay/roadmap.md` left in the project itself says nothing in the app)
    fs.rmSync(path.join(records, 'roadmap.md'));
    fs.mkdirSync(path.join(root, '.relay'), { recursive: true });
    fs.writeFileSync(path.join(root, '.relay', 'roadmap.md'), '# Old\n');
    assert.strictEqual((await inspectProject(root, { agentErrors: [], buildAtOnce: 2 })).find((item) => item.id === 'roadmap')?.state, 'todo');
  });

  test('what a build\'s copy needs is read from, and written to, the records outside the project', async () => {
    const { root, records } = inTheApp();
    const { fixCopies, inspectProject } = await import('../host/projectSetup');
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root });
    fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\n.env\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    fs.mkdirSync(path.join(root, 'node_modules', 'left-pad'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'left-pad', 'index.js'), '');
    fs.writeFileSync(path.join(root, '.env'), 'KEY=1\n');
    const copies = async () => (await inspectProject(root, { agentErrors: [], buildAtOnce: 2 })).find((item) => item.id === 'copies');
    assert.strictEqual((await copies())?.state, 'todo');
    // (what the records already say is kept, and read: the folder is not asked for twice)
    fs.mkdirSync(records, { recursive: true });
    fs.writeFileSync(path.join(records, 'worktrees.json'), JSON.stringify({ link: ['node_modules'], setup: ['npm ci'] }));
    assert.match((await copies())?.detail ?? '', /missing \.env\./);
    await fixCopies(root);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(records, 'worktrees.json'), 'utf8')), { link: ['node_modules'], setup: ['npm ci'], copy: ['.env'] });
    assert.strictEqual(fs.existsSync(path.join(root, '.relay')), false, 'nothing written into the project');
    assert.strictEqual((await copies())?.state, 'ok');
  });

  test('opening the setup card tells the screens', () => {
    const { screens } = inTheApp();
    screens.openSetup();
    assert.deepStrictEqual(told, ['setup']);
  });

  /** What the app's window requests sent to the windows and the main process. */
  function windowOut() {
    const sent: { windows: unknown[]; main: unknown[] } = { windows: [], main: [] };
    return { sent, out: { toWindows: (message: unknown) => void sent.windows.push(message), toMain: (message: unknown) => void sent.main.push(message), pickFiles: async () => [] as string[], log: { info: () => undefined } } };
  }

  test('the app answers every request the screens make', () => {
    const { env, plan, screens } = inTheApp();
    const answered = new Set([
      ...Object.keys(screens.handlers),
      ...Object.keys(planRequests(plan, { runtime, root: () => env.root(), changed: () => undefined, writeSetting: async () => undefined, topicTitles: () => new Map() })),
      ...Object.keys(windowRequests(env, runtime, windowOut().out, tmp)),
      ...Object.keys(addingRequests({ get: () => null, act: async () => ({ problem: null }) })),
    ]);
    assert.deepStrictEqual(Object.keys(hostRequests).filter((name) => !answered.has(name)).sort(), []);
  });

  test('removing a project: the drawer is told what it would do; deleting Relay\'s data needs the project\'s name typed; done, the main process is told with the line that says what was done', async () => {
    const { env } = inTheApp();
    const window = windowOut();
    const h = windowRequests(env, runtime, window.out, path.join(tmp, 'home'));
    const view = await h['host.project.removal']();
    assert.deepStrictEqual([view?.name, view?.folder, view?.branch, view?.unfinished], ['project', path.join(tmp, 'project'), 'main', []]);
    assert.deepStrictEqual(await h['host.project.remove']({ work: 'later', data: 'delete', name: 'projekt' }), { problem: 'Type project to delete Relay’s data for it.', said: null });
    assert.deepStrictEqual(window.sent.main, [], 'not typed: nothing happens');
    const done = await h['host.project.remove']({ work: 'later', data: 'keep' });
    assert.strictEqual(done.problem, null);
    assert.match(done.said ?? '', /^project was removed from Relay\. Nothing in its folder’s files changed\. Relay kept its data \(\d+ KB\) in .+home and removed its build copies \(0 KB\)\. The project menu can add it again\.$/);
    assert.deepStrictEqual(window.sent.main, [{ type: 'removeProject', deleteData: false, said: done.said }]);
  });

  test('turning Relay\'s new core on or off says what will happen in one plain sentence first, in the app\'s own dialog; cancelled, nothing changes', async () => {
    const { root, env } = inTheApp();
    await runtime.shutdown();
    runtime = new Runtime({ storePath: path.join(tmp, 'core.db'), worktreesHome: path.join(tmp, 'copies'), commands: { run: async () => ({ code: 0, timedOut: false, tail: '' }) } });
    const asked: { message: string; detail?: string; action: string }[] = [];
    let answer = false;
    // (told each time it was really turned on or off: turned on, the project's plan is moved into Relay's store)
    const set: boolean[] = [];
    const h = windowRequests({ ...env, confirm: async (question) => (asked.push(question), answer) }, runtime, windowOut().out, tmp, undefined, undefined, (turned) => void set.push(turned));
    const on = async () => ((await h['host.app.get']()) as { newCore?: boolean }).newCore;
    await h['host.app.set']({ newCore: true });
    assert.deepStrictEqual(asked, [{ message: 'Turn on Relay’s new core for this project?', detail: 'Relay checks this project can be installed and tested in a fresh copy, then builds and merges every slice in copies of its own. You can turn it off again.', action: 'Turn it on' }]);
    assert.strictEqual(await on(), false, 'not agreed: it stays off');
    answer = true;
    await h['host.app.set']({ newCore: true });
    assert.strictEqual(await on(), true);
    assert.strictEqual(runtime.newCore.on(root), true);
    // (set to what it already is: nothing to agree to. Another setting changed: nothing is asked about the core)
    await h['host.app.set']({ newCore: true });
    await h['host.app.set']({ notify: false });
    assert.strictEqual(asked.length, 2);
    answer = false;
    await h['host.app.set']({ newCore: false });
    assert.deepStrictEqual(asked[2], { message: 'Turn off Relay’s new core for this project?', detail: 'Relay builds and merges this project as it did before, in the project folder’s own branches. Slices being built now finish the way they started. You can turn it on again.', action: 'Turn it off' });
    assert.strictEqual(await on(), true, 'not agreed: it stays on');
    answer = true;
    await h['host.app.set']({ newCore: false });
    assert.strictEqual(await on(), false);
    assert.deepStrictEqual(set, [true, false], 'said only when it was agreed to');
    await runtime.newCore.settled();
  });

  suite('the new core on the screens: what Relay says of a project that cannot be built, and of what it did in the folder', () => {
    const SPEC = '.relay/milestones/m1/01-a.md';
    const MISSING = 'Its tests do not pass in a fresh copy: `npm test` ended with exit code 1 on the project as it is, before any slice.';
    let passes = false;
    /** A project in git with a test command and a one-slice roadmap, on the new core, its first check done. */
    const onTheCore = async () => {
      await runtime.shutdown();
      passes = false;
      runtime = new Runtime({ storePath: path.join(tmp, 'core.db'), worktreesHome: path.join(tmp, 'copies'), commands: { run: async () => ({ code: passes ? 0 : 1, timedOut: false, tail: passes ? '' : '1 failing\n' }) } });
      const made = inTheApp();
      const { root, records } = made;
      const file = (name: string, text: string) => (fs.mkdirSync(path.dirname(path.join(records, name)), { recursive: true }), fs.writeFileSync(path.join(records, name), text));
      file('roadmap.md', '# Roadmap\n\n## m1: First\n- Status: active\n- Purpose: try it\n');
      file('milestones/m1/roadmap.md', '---\ntitle: First\nmilestone: m1\n---\n\n- [ ] 01-a.md — Add numbers\n');
      file('milestones/m1/01-a.md', '---\ntitle: Add numbers\nmilestone: m1\nslice: 1\n---\n\n## Outcome\nIt adds.\n\n## Acceptance\n- [ ] 2 + 3 shows 5 (proof: tests)\n\n## Tasks\n- [ ] Add it\n');
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'scratch', scripts: { test: 'node --test' } }));
      execFileSync('git', ['add', '.'], { cwd: root });
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'one'], { cwd: root });
      await runtime.newCore.set(root, true);
      await runtime.newCore.settled();
      return made;
    };
    const ours = (root: string, prefix: string) => runtime.projectChats.notes(root).filter((note) => note.id.startsWith(prefix));
    const lineOf = (plan: ReturnType<typeof inTheApp>['plan']) => plan.get().milestones.flatMap((milestone) => milestone.slices).find((slice) => slice.specPath === SPEC)?.line;

    test('it cannot be built: said once, as a note with "Ask Lead to fix it" and "Check again", never a card; a slice asked for waits and says so on its own line; the note closes by itself when it can be built', async () => {
      const { root, plan, screens } = await onTheCore();
      await screens.syncNotes();
      const [note] = ours(root, 'baseline:');
      assert.deepStrictEqual([note.text, note.state, note.actions.map((action) => action.label)], [`Relay cannot build in this project yet. ${MISSING} Nothing is built until that is put right; slices you start wait, and start by themselves once it is.`, 'open', ['Ask Lead to fix it', 'Check again']]);
      const { needsOf } = await import('../shared/needs');
      assert.deepStrictEqual(needsOf(plan.get(), undefined), [], 'nothing is asked of the owner: it is not in "Needs you"');
      // A slice asked for does not fail and is not refused: it waits, and its own line says for what
      assert.deepStrictEqual(await plan.buildWhenReady(SPEC), { problem: null, queued: true });
      assert.strictEqual(lineOf(plan), 'Plan · waiting until the project can be built: see Relay’s note');
      assert.strictEqual(runtime.sliceRecords.get(root, SPEC), undefined, 'it was never started, so it did not fail');
      // Looked at again, and checked again while the same thing is missing: still the one note, still waiting
      await screens.syncNotes();
      assert.deepStrictEqual(await screens.handlers['host.note.act']({ id: note.id, action: 'baselineRun' }), { problem: null });
      await runtime.newCore.settled();
      await screens.syncNotes();
      assert.deepStrictEqual(ours(root, 'baseline:').map((left) => [left.id, left.state]), [[note.id, 'open']]);
      // It is put right: checked again, the note closes by itself and says how things stand; the slice no longer waits for it
      passes = true;
      assert.deepStrictEqual(await screens.handlers['host.note.act']({ id: note.id, action: 'baselineRun' }), { problem: null });
      await runtime.newCore.settled();
      await screens.syncNotes();
      const [closed] = ours(root, 'baseline:');
      assert.strictEqual(closed.state, 'gone');
      assert.match(closed.did ?? '', /^Ready to build · checked just now · installs and its tests pass in \d+ s\.$/);
      await plan.drain();
      assert.doesNotMatch(lineOf(plan) ?? '', /waiting until/);
    });

    test('"Ask Lead to fix it": the slice that puts it right is added to Side Requests once, and the note says so; "Not now" puts the note away', async () => {
      const { root, plan, screens } = await onTheCore();
      await screens.syncNotes();
      const [note] = ours(root, 'baseline:');
      assert.deepStrictEqual(await screens.handlers['host.note.act']({ id: note.id, action: 'baselineFix' }), { problem: null });
      const [done] = ours(root, 'baseline:');
      assert.deepStrictEqual([done.state, done.chose, done.did], ['done', 'Ask Lead to fix it', 'Relay added "Make the project install and pass its tests in a fresh copy" to Side Requests, and it is built first: it is the one slice that may build until the project can be.']);
      const fixes = () => plan.get().milestones.flatMap((milestone) => milestone.slices).filter((slice) => slice.title === 'Make the project install and pass its tests in a fresh copy');
      assert.strictEqual(fixes().length, 1);
      assert.strictEqual(runtime.newCore.holds(root, fixes()[0].specPath), undefined, 'it is the one slice let through');
      // (asked for again, from Settings: the same slice, not a second one)
      assert.strictEqual(await plan.baseline('fix'), null);
      assert.strictEqual(fixes().length, 1);
      // A note at rest is not left again while the same thing is missing
      await screens.syncNotes();
      assert.strictEqual(ours(root, 'baseline:').length, 1);
    });

    test('what Relay did in the folder by itself is said afterwards, once each, as notes with no buttons: what was changed outside Relay and committed, and the folder put right', async () => {
      const { root, screens } = await onTheCore();
      runtime.git.record({ repoRoot: root, place: 'checkout', kind: 'folder_put_right', outcome: 'note', text: 'Gave up a merge that was left half way in the folder. Returned the folder from the branch x to main; x is kept', detail: 'The files as they were found are kept as refs/relay/kept/1-abc1234' });
      runtime.git.record({ repoRoot: root, place: 'checkout', kind: 'outside_changes', outcome: 'note', text: '2 files were changed outside Relay; they were committed as b194f10', detail: 'backend/app/x.py\nbackend/app/y.py', ref: 'b194f10' });
      await screens.syncNotes();
      await screens.syncNotes();
      assert.deepStrictEqual(ours(root, 'outside:').map((note) => [note.id, note.text, note.state, note.actions, note.chose]), [['outside:b194f10', '2 files were changed outside Relay and committed as b194f10: backend/app/x.py, y.py.', 'done', [], undefined]]);
      assert.deepStrictEqual(ours(root, 'putright:').map((note) => [note.text, note.state, note.actions]), [['Relay put the project folder right before merging. Gave up a merge that was left half way in the folder. Returned the folder from the branch x to main; x is kept. The files as they were found are kept as refs/relay/kept/1-abc1234.', 'done', []]]);
    });
  });

  test('the app shows a file in its own viewer, and says where it looked for one that is nowhere', async () => {
    const { root, env } = inTheApp();
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs', 'chart.png'), 'png');
    const h = windowRequests(env, runtime, windowOut().out, tmp);
    const found = (await h['host.viewer.inRelay']({ path: 'docs/chart.png' })) as { file: string; src: string; pdfWorker: string };
    assert.strictEqual(found.file, path.join(root, 'docs', 'chart.png'));
    assert.strictEqual(found.src, `relay-file://local${path.join(root, 'docs', 'chart.png')}`);
    assert.match(found.pdfWorker, /^relay-file:\/\/local\/.*pdf\.worker\.min\.mjs$/);
    // (found by the end of its path too)
    assert.strictEqual(((await h['host.viewer.inRelay']({ path: 'chart.png' })) as { file: string }).file, path.join(root, 'docs', 'chart.png'));
    const missing = (await h['host.viewer.inRelay']({ path: 'nowhere.md' })) as { file: string };
    const said = (await h['host.viewer.read']({ file: missing.file })) as { looked?: string[] };
    assert.deepStrictEqual(said.looked, [root]);
  });

  test('the viewer\'s buttons: edit opens VS Code at the line, the rest go to the computer', async () => {
    const { env } = inTheApp();
    const { sent, out } = windowOut();
    const h = windowRequests(env, runtime, out, tmp);
    const file = path.join(tmp, 'page.html');
    await h['host.viewer.act']({ file, action: 'edit', line: 12 });
    await h['host.viewer.act']({ file, action: 'reveal' });
    await h['host.viewer.act']({ file, action: 'browser' });
    await h['host.viewer.act']({ file, action: 'open' });
    assert.deepStrictEqual(sent.main, [
      { type: 'editor', path: file, line: 12 },
      { type: 'reveal', path: file },
      { type: 'browser', path: file },
      { type: 'openPath', path: file },
    ]);
  });

  test('what a chat changed in a file is shown against the file as it was when the chat began', async () => {
    const { root, env } = inTheApp();
    fs.mkdirSync(root, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: root });
    fs.writeFileSync(path.join(root, 'a.txt'), 'before\n');
    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'one'], { cwd: root });
    // (a chat in the project, with the project as it was when it began)
    const chat = runtime.journal.createSession({ agentName: 'Coder', runnerKind: 'fake', cwd: root });
    runtime.journal.setBaseTree(chat.id, (await runtime.changes.snapshot(root)) as string);
    fs.writeFileSync(path.join(root, 'a.txt'), 'after\n');
    const compared: string[][] = [];
    const h = windowRequests({ ...env, showDiff: async (left, right, title) => void compared.push([fs.readFileSync(left, 'utf8'), right, title]) }, runtime, windowOut().out, tmp);
    assert.deepStrictEqual(await h['host.openDiff']({ sessionId: chat.id, path: path.join(root, 'a.txt') }), {});
    assert.deepStrictEqual(compared, [['before\n', path.join(root, 'a.txt'), "a.txt (Coder's changes)"]]);
    // (a file outside the chat's folder has no changes of the chat's to show)
    assert.strictEqual(await h['host.openDiff']({ sessionId: chat.id, path: path.join(tmp, 'elsewhere.txt') }), undefined);
  });
  suite('Relay’s notes in the project’s chat', () => {
    /** A project in git that keeps a check script, and has packages and settings git does not keep. */
    const withThingsToSetUp = () => {
      const made = inTheApp();
      const { root } = made;
      fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(root, 'scripts', 'check.sh'), '#!/bin/sh\nexit 0\n');
      fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\n.env\n');
      fs.mkdirSync(path.join(root, 'node_modules', 'x'), { recursive: true });
      fs.writeFileSync(path.join(root, 'node_modules', 'x', 'index.js'), '');
      fs.writeFileSync(path.join(root, '.env'), 'A=1\n');
      execFileSync('git', ['add', '.'], { cwd: root });
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'one'], { cwd: root });
      return made;
    };
    const notes = (root: string) => runtime.projectChats.notes(root).map((note) => [note.id, note.state, note.actions.map((action) => action.label)]);

    test('what is left to set up is left as notes, once each, with their buttons; nothing is sent to the agent', async () => {
      const { root, screens } = withThingsToSetUp();
      await screens.syncNotes();
      assert.deepStrictEqual(notes(root), [
        ['check', 'open', ['Use scripts/check.sh', 'Something else…']],
        ['copies', 'open', ['Give copies what they need']],
      ]);
      const [check, copies] = runtime.projectChats.notes(root);
      assert.strictEqual(check.text, 'Relay does not know how to test this project\'s builds. It looks like `scripts/check.sh` does.');
      assert.strictEqual(copies.text, 'Each build works in its own copy of the project, made from git, so it would be missing node_modules and .env. Without them its tests cannot run.');
      const chat = runtime.projectChats.of(root);
      assert.strictEqual(chat?.agentName, 'Lead');
      assert.strictEqual(runtime.journal.listTurns(chat?.id as string).length, 0);
      await screens.syncNotes();
      assert.strictEqual(runtime.projectChats.notes(root).length, 2, 'looked at again: the same two notes');
    });

    test('a note it does not own is never settled by it: the "What Relay did" note of adding a project keeps its button; one of its own that is no longer wanted goes', async () => {
      const { root, screens } = withThingsToSetUp();
      runtime.projectChats.post(root, { id: ADDED_NOTE, text: '', head: 'What Relay did', lines: [], actions: [{ id: 'planLead', label: 'Plan with Lead' }] }, 'Lead');
      runtime.projectChats.post(root, { id: 'branch', text: 'no longer so', actions: [{ id: 'x', label: 'X' }] }, 'Lead');
      await screens.syncNotes();
      await screens.syncNotes();
      const added = runtime.projectChats.notes(root).find((note) => note.id === ADDED_NOTE);
      assert.deepStrictEqual([added?.state, added?.actions.map((action) => action.label)], ['open', ['Plan with Lead']]);
      assert.strictEqual(runtime.projectChats.notes(root).find((note) => note.id === 'branch')?.state, 'gone');
      assert.strictEqual(syncOwns(ADDED_NOTE), false);
    });

    test('a button pressed: it is done, and the note says what was chosen and how things stand now', async () => {
      const { root, records, screens } = withThingsToSetUp();
      await screens.syncNotes();
      assert.deepStrictEqual(await screens.handlers['host.note.act']({ id: 'copies', action: 'writeCopies' }), { problem: null });
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(records, 'worktrees.json'), 'utf8')), { link: ['node_modules'], copy: ['.env'] });
      const copies = runtime.projectChats.notes(root).find((note) => note.id === 'copies');
      assert.deepStrictEqual([copies?.state, copies?.chose, copies?.did], ['done', 'Give copies what they need', 'A build\'s own copy gets node_modules and .env.']);
      assert.deepStrictEqual(await screens.handlers['host.note.act']({ id: 'check', action: 'useCheck' }), { problem: null });
      const check = runtime.projectChats.notes(root).find((note) => note.id === 'check');
      assert.deepStrictEqual([check?.state, check?.chose, check?.did], ['done', 'Use scripts/check.sh', 'Relay tests each build with `scripts/check.sh` (from this project\'s rules).']);
      // (a note at rest takes no more buttons, and is not left again)
      assert.deepStrictEqual(await screens.handlers['host.note.act']({ id: 'check', action: 'useCheck' }), { problem: 'That note is no longer waiting.' });
      await screens.syncNotes();
      assert.strictEqual(runtime.projectChats.notes(root).length, 2);
    });

    test('"Not now" puts a note away for good; a button that asks first and is cancelled leaves it waiting', async () => {
      const { root, screens } = withThingsToSetUp();
      await screens.syncNotes();
      // ("Something else…" asks for the command; here the owner cancels)
      assert.deepStrictEqual(await screens.handlers['host.note.act']({ id: 'check', action: 'setCheck' }), { problem: null });
      assert.strictEqual(runtime.projectChats.notes(root).find((note) => note.id === 'check')?.state, 'open');
      assert.deepStrictEqual(await screens.handlers['host.note.act']({ id: 'check', action: 'not_now' }), { problem: null });
      assert.strictEqual(runtime.projectChats.notes(root).find((note) => note.id === 'check')?.state, 'not_now');
      await screens.syncNotes();
      assert.deepStrictEqual(notes(root).map(([id, state]) => [id, state]), [['check', 'not_now'], ['copies', 'open']], 'not suggested again');
    });

    test('what a waiting note was about went away by itself: the note says so and closes', async () => {
      const { root, records, screens } = withThingsToSetUp();
      await screens.syncNotes();
      // (set from Settings, by hand, or by an agent: not from the note)
      fs.mkdirSync(records, { recursive: true });
      fs.writeFileSync(path.join(records, 'worktrees.json'), JSON.stringify({ link: ['node_modules'], copy: ['.env'] }));
      await screens.handlers['host.setup.fix']({ id: 'done' });
      await screens.syncNotes();
      const copies = runtime.projectChats.notes(root).find((note) => note.id === 'copies');
      assert.deepStrictEqual([copies?.state, copies?.did], ['gone', 'A build\'s own copy gets node_modules and .env.']);
    });

    test('how the project is released is asked once a milestone is finished and nobody has said: what Relay found, "Something else…", or "not released"; the choice is saved with a dry run, and nothing is published', async () => {
      const { root, records, screens } = withThingsToSetUp();
      const file = (name: string, text: string) => (fs.mkdirSync(path.dirname(path.join(records, name)), { recursive: true }), fs.writeFileSync(path.join(records, name), text));
      file('roadmap.md', '# Roadmap\n\n## m1: First\n- Status: active\n- Purpose: try it\n');
      file('milestones/m1/roadmap.md', '---\ntitle: First\nmilestone: m1\n---\n\n- [ ] 01-a.md — Add numbers\n');
      file('milestones/m1/01-a.md', '---\ntitle: Add numbers\nmilestone: m1\nslice: 1\n---\n\n## Outcome\nIt adds.\n\n## Acceptance\n- [ ] 2 + 3 shows 5 (proof: tests)\n\n## Tasks\n- [ ] Add it\n');
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { release: 'node release.js' } }));
      await screens.syncNotes();
      assert.strictEqual(runtime.projectChats.notes(root).some((note) => note.id === 'release'), false, 'no milestone is finished yet: it is not asked');
      // Its one slice is merged: the milestone is finished, and how it is released is asked, with what Relay found
      file('milestones/m1/roadmap.md', '---\ntitle: First\nmilestone: m1\n---\n\n- [x] 01-a.md — Add numbers\n');
      await screens.syncNotes();
      const asked = runtime.projectChats.notes(root).find((note) => note.id === 'release');
      assert.deepStrictEqual([asked?.text, asked?.state, asked?.actions.map((action) => action.label)], ['How is project released? Relay looked: its package.json has a script called release.', 'open', ['Use `npm run release`', 'Something else…', 'This project is not released']]);
      // "Something else…" asks for the command; cancelled, nothing is saved and the note waits
      assert.deepStrictEqual(await screens.handlers['host.note.act']({ id: 'release', action: 'releaseOther' }), { problem: null });
      assert.deepStrictEqual([runtime.projectChats.notes(root).find((note) => note.id === 'release')?.state, runtime.releases.recipe(root)], ['open', undefined]);
      // What Relay found is chosen: saved once, with its dry run said; nothing was run
      assert.deepStrictEqual(await screens.handlers['host.note.act']({ id: 'release', action: 'releaseFound' }), { problem: null });
      const settled = runtime.projectChats.notes(root).find((note) => note.id === 'release');
      assert.deepStrictEqual([settled?.state, settled?.chose], ['done', 'Use npm run release']);
      assert.strictEqual(settled?.did, 'Relay releases it with `npm run release`. Proved without publishing: package.json has the script release. Not proved: What the command does, and whether it publishes, is not known until it runs. The project has no remote to check. Nothing was published.');
      assert.deepStrictEqual([runtime.releases.recipe(root)?.recipe, runtime.releases.recipe(root)?.from], [{ kind: 'command', command: 'npm run release' }, 'its package.json has a script called release']);
      // Settings › Approvals says it, and "not released" there makes the project silent
      assert.deepStrictEqual(((await screens.handlers['host.release.recipe']({ action: 'releaseNone' })) as { problem: string | null }).problem, null);
      assert.deepStrictEqual(runtime.releases.recipe(root)?.recipe, { kind: 'none' });
      await runtime.releases.sync(root);
      assert.deepStrictEqual(runtime.releases.list(root), []);
    });

    test('host.release.recipe action releaseRegistry validates inputs, settles any waiting release note, and host.release.settings returns saved and suggested recipes', async () => {
      const { root, records, screens, plan } = withThingsToSetUp();
      const file = (name: string, text: string) => (fs.mkdirSync(path.dirname(path.join(records, name)), { recursive: true }), fs.writeFileSync(path.join(records, name), text));
      file('roadmap.md', '# Roadmap\n\n## m1: First\n- Status: active\n- Purpose: try it\n');
      file('milestones/m1/roadmap.md', '---\ntitle: First\nmilestone: m1\n---\n\n- [x] 01-a.md — Add numbers\n');
      file('milestones/m1/01-a.md', '---\ntitle: Add numbers\nmilestone: m1\nslice: 1\n---\n\n## Outcome\nIt adds.\n\n## Acceptance\n- [ ] 2 + 3 shows 5 (proof: tests)\n\n## Tasks\n- [ ] Add it\n');
      fs.writeFileSync(path.join(root, 'Dockerfile'), 'FROM node:22-slim\n');
      await screens.syncNotes();
      assert.strictEqual(runtime.projectChats.notes(root).find((note) => note.id === 'release')?.state, 'open');

      // Invalid image (:tag) or escaping dockerfile (../) is refused and leaves the waiting note open
      const badImage = (await screens.handlers['host.release.recipe']({ action: 'releaseRegistry', registry: '10.99.0.1:5000', image: 'shepless/app:latest' })) as { problem: string | null; said: string | null };
      assert.match(badImage.problem ?? '', /:tag/);
      assert.strictEqual(badImage.said, null);
      const badDf = (await screens.handlers['host.release.recipe']({ action: 'releaseRegistry', registry: '10.99.0.1:5000', image: 'shepless/app', dockerfile: '../Dockerfile' })) as { problem: string | null; said: string | null };
      assert.match(badDf.problem ?? '', /inside the project/);
      assert.strictEqual(runtime.projectChats.notes(root).find((note) => note.id === 'release')?.state, 'open');

      // Valid releaseRegistry saves the normalized recipe, returns dry-run said, and settles the waiting release note
      const ok = (await screens.handlers['host.release.recipe']({ action: 'releaseRegistry', registry: 'http://10.99.0.1:5000/', image: '/shepless/app/', dockerfile: 'Dockerfile' })) as { problem: string | null; said: string | null };
      assert.strictEqual(ok.problem, null);
      assert.match(ok.said ?? '', /^Relay tags the version and publishes `10\.99\.0\.1:5000\/shepless\/app`\. Proved without publishing: Dockerfile is in the project\./);
      assert.deepStrictEqual(runtime.releases.recipe(root)?.recipe, { kind: 'registry', registry: '10.99.0.1:5000', image: 'shepless/app', dockerfile: 'Dockerfile' });
      assert.strictEqual(runtime.projectChats.notes(root).find((note) => note.id === 'release')?.state, 'gone');

      // host.release.settings returns the formatted recipe + proved + structured saved/suggestion recipes
      const ph = planRequests(plan, { runtime, root: () => root, changed: () => undefined, writeSetting: async () => undefined, topicTitles: () => new Map() });
      const settingsView = (await ph['host.release.settings']()) as { recipe: string | null; saved: unknown; suggestion: unknown };
      assert.strictEqual(settingsView.recipe, 'Publish to 10.99.0.1:5000/shepless/app');
      assert.deepStrictEqual(settingsView.saved, { kind: 'registry', registry: '10.99.0.1:5000', image: 'shepless/app', dockerfile: 'Dockerfile' });
    });

    test('a project with no tests at all is offered, once, to have them set up: a note, never a need', async () => {
      const { root, records, screens, plan } = inTheApp();
      fs.writeFileSync(path.join(root, 'a.txt'), 'a\n');
      execFileSync('git', ['add', '.'], { cwd: root });
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'one'], { cwd: root });
      fs.mkdirSync(records, { recursive: true });
      fs.writeFileSync(path.join(records, 'roadmap.md'), '# Roadmap\n');
      await screens.syncNotes();
      assert.deepStrictEqual(notes(root), [['tests', 'open', ['Set up tests', 'Set the test command']]]);
      assert.deepStrictEqual(await screens.handlers['host.note.act']({ id: 'tests', action: 'not_now' }), { problem: null });
      assert.strictEqual(plan.get().offerTests, false, 'remembered as it always was: never offered again');
      await screens.syncNotes();
      assert.deepStrictEqual(notes(root).map(([id, state]) => [id, state]), [['tests', 'not_now']]);
    });
  });

  test('what is slow is decided in one place: a request that waits on the owner or starts an agent never is', () => {
    assert.strictEqual(slowRequest('host.plan.get', 2000), true);
    assert.strictEqual(slowRequest('host.plan.get', 900), false);
    assert.strictEqual(slowRequest('host.plan.build', 9000), false);
    assert.strictEqual(slowRequest('host.deleteChats', 9000), false);
    assert.strictEqual(slowRequest('host.plan.tick', 2000), true);
    assert.deepStrictEqual(slowPress('cockpit', 240.4), { kind: 'slow_screen', severity: 'warning', what: 'A press on the cockpit screen took 240 ms to show what it did.', count: 1, ids: ['press:cockpit'] });
  });

  test('viewer and open/preview enforce canonicalized root containment, searchFiles runs async subsequence search, and git/tests/cancel guards hold', async () => {
    const { root, records, env, plan, screens } = inTheApp();
    fs.mkdirSync(path.join(root, 'src', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'deep', 'index.ts'), 'export {};\n');
    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init'], { cwd: root });
    const { sent, out } = windowOut();
    const wh = windowRequests(env, runtime, out, path.join(tmp, 'home'));
    // Outside all registered roots: rejected (undefined -> not_found)
    assert.strictEqual(await wh['host.openFile']({ path: '/etc/hosts' }), undefined);
    assert.strictEqual(await wh['host.preview']({ sessionId: 's1', path: '/etc/hosts' }), undefined);
    assert.strictEqual(await wh['host.viewer.read']({ file: '/etc/hosts' }), undefined);
    assert.strictEqual(await wh['host.viewer.inRelay']({ path: '/etc/hosts' }), undefined);
    assert.strictEqual(await wh['host.viewer.act']({ file: '/etc/hosts', action: 'edit' }), undefined);
    assert.deepStrictEqual(sent.windows, []);
    assert.deepStrictEqual(sent.main, []);
    // Inside project: works cleanly
    assert.deepStrictEqual(await wh['host.openFile']({ path: 'src/deep/index.ts' }), {});
    assert.strictEqual(sent.windows.length, 1);
    // Async subsequence file search (no regex / ReDoS)
    const found = (await wh['host.searchFiles']({ query: 'sdidx' })) as { paths: string[] };
    assert.deepStrictEqual(found.paths, ['src/deep/index.ts']);
    // host.git.drop asks confirmation (inTheApp confirms false -> nothing dropped, no error)
    assert.deepStrictEqual(await screens.handlers['host.git.drop']({ stash: 'stash@{0}' }), { problem: null });
    // host.tests.set writes check-command to rules.md and calls setupChanged
    let setupNotified = 0;
    const ph = planRequests(plan, { runtime, root: () => root, changed: () => undefined, setupChanged: () => void setupNotified++, writeSetting: async () => undefined, topicTitles: () => new Map() });
    await ph['host.tests.set']({ command: 'npm run verify' });
    assert.match(fs.readFileSync(path.join(records, 'rules.md'), 'utf8'), /^check-command: npm run verify$/m);
    assert.strictEqual(setupNotified, 1);
    // host.plan.stop returns cancelled: true when confirm is declined
    const stopped = (await ph['host.plan.stop']({ specPath: '.relay/milestones/m1/01-a.md', ask: true })) as { problem: string | null; cancelled?: boolean };
    assert.deepStrictEqual(stopped, { problem: null, cancelled: true });
  });

  test('teamHost signals shared=true on global save, remove, and reset, and ignores legacy project agent files', () => {
    const prevHome = process.env.RELAY_HOME;
    const relayHome = path.join(tmp, 'relay-home');
    process.env.RELAY_HOME = relayHome;
    try {
      const { env, root, records } = inTheApp();
      saved['agents'] = { 'Claude Code': { command: 'echo', args: [] } };
      // Legacy project and records agent directories must be ignored without deletion or mutation
      const legacyProjectFile = path.join(root, '.relay', 'agents', 'LegacyProject.agent.md');
      const legacyRecordsFile = path.join(records, 'agents', 'LegacyRecord.agent.md');
      fs.mkdirSync(path.dirname(legacyProjectFile), { recursive: true });
      fs.mkdirSync(path.dirname(legacyRecordsFile), { recursive: true });
      fs.writeFileSync(legacyProjectFile, '---\nagent: Claude Code\n---\nLegacy project.\n');
      fs.writeFileSync(legacyRecordsFile, '---\nagent: Claude Code\n---\nLegacy record.\n');

      const signals: (boolean | undefined)[] = [];
      const host = teamHost(env, runtime, () => ({}), (shared) => signals.push(shared));

      assert.strictEqual(host.get().agents.some((agent) => agent.name === 'LegacyProject' || agent.name === 'LegacyRecord'), false);

      // Legacy project and project_change scopes are refused and do not signal
      assert.ok(host.save({ name: 'Helper', scope: 'project' as never, values: { agent: 'Claude Code' }, instructions: 'Help.' }).problem);
      assert.ok(host.save({ name: 'Coder', scope: 'project_change' as never, values: { model: 'opus' }, instructions: '' }).problem);
      assert.ok(host.remove('Coder', 'project_change' as never).problem);

      // Global save, remove, and reset signal shared === true
      assert.strictEqual(host.save({ name: 'SharedOne', scope: 'shared', values: { agent: 'Claude Code' }, instructions: 'Shared.', isNew: true }).problem, null);
      assert.strictEqual(host.remove('SharedOne', 'shared').problem, null);
      assert.strictEqual(host.reset('Coder').problem, null);

      assert.deepStrictEqual(signals, [true, true, true]);
      assert.strictEqual(fs.readFileSync(legacyProjectFile, 'utf8'), '---\nagent: Claude Code\n---\nLegacy project.\n');
      assert.strictEqual(fs.readFileSync(legacyRecordsFile, 'utf8'), '---\nagent: Claude Code\n---\nLegacy record.\n');
    } finally {
      if (prevHome === undefined) {
        delete process.env.RELAY_HOME;
      } else {
        process.env.RELAY_HOME = prevHome;
      }
    }
  });
});
