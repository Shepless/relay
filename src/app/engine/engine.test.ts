import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Runtime } from '../../runtime/Runtime';
import { parseJsonc } from './jsonc';
import { addProject, findExtensionStore, forgetExtensionProcesses, listProjects, lockProject, prepareStore, projectId } from './projects';
import { projectHome, removeProject, saveWindowPlace, windowPlace } from '../projectList';
import { importVsCodeSettings, readExtensionState, readNotificationPrefs, SettingsFiles } from './settings';
import { tierRequests, windowRequests } from './windowRequests';
import { hostRequests, type ModelTiersChange } from '../../shared/contracts/webviewProtocol';
import { DEFAULT_NOTIFICATION_PREFS, type NotificationEventPrefs } from '../../shared/notifications';

/** A throwaway Relay home for one test, set as RELAY_HOME while it runs. */
function freshHome(): { dir: string; done(): void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-app-'));
  const before = process.env.RELAY_HOME;
  process.env.RELAY_HOME = path.join(dir, 'home');
  return {
    dir,
    done() {
      if (before === undefined) {
        delete process.env.RELAY_HOME;
      } else {
        process.env.RELAY_HOME = before;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

suite('The app engine', () => {
  test('several projects are kept apart: same-named folders get their own ids, and the window opens where it was left', () => {
    const home = freshHome();
    try {
      const a = addProject(path.join(home.dir, 'one', 'app'), 1);
      const b = addProject(path.join(home.dir, 'two', 'app'), 2);
      assert.notStrictEqual(a.id, b.id, 'two folders called "app" are two projects');
      assert.strictEqual(addProject(path.join(home.dir, 'one', 'app')).id, a.id, 'added again: the same project');
      assert.deepStrictEqual(listProjects().map((entry) => entry.id), [a.id, b.id]);
      // Nothing saved: the first project. Then where it was left, all projects too; a project since removed falls back
      assert.deepStrictEqual(windowPlace(listProjects()), { shown: a.id, project: a.id });
      saveWindowPlace({ shown: 'all', project: b.id });
      assert.deepStrictEqual(windowPlace(listProjects()), { shown: 'all', project: b.id });
      saveWindowPlace({ shown: 'gone', project: 'gone' });
      assert.deepStrictEqual(windowPlace(listProjects()), { shown: a.id, project: a.id });
      // (All projects needs more than one)
      saveWindowPlace({ shown: 'all', project: a.id });
      assert.deepStrictEqual(windowPlace([listProjects()[0]]), { shown: a.id, project: a.id });
    } finally {
      home.done();
    }
  });

  test('a project taken out of Relay leaves the list only: the other projects, its folder and its records are untouched', () => {
    const home = freshHome();
    try {
      const a = addProject(path.join(home.dir, 'one', 'app'), 1);
      const b = addProject(path.join(home.dir, 'two', 'app'), 2);
      fs.mkdirSync(a.root, { recursive: true });
      fs.writeFileSync(path.join(a.root, 'index.js'), 'kept');
      fs.mkdirSync(projectHome(a.id), { recursive: true });
      fs.writeFileSync(path.join(projectHome(a.id), 'relay.db'), 'kept');
      assert.strictEqual(removeProject(a.id)?.id, a.id);
      assert.deepStrictEqual(listProjects().map((entry) => entry.id), [b.id]);
      assert.strictEqual(fs.readFileSync(path.join(a.root, 'index.js'), 'utf8'), 'kept', 'its folder is not touched');
      assert.strictEqual(fs.existsSync(path.join(projectHome(a.id), 'relay.db')), true, 'its records are kept');
      assert.strictEqual(removeProject('not-a-project'), undefined);
      // Added again, it is the same project, with its records
      assert.strictEqual(addProject(a.root).id, a.id);
      // (the window was on it: it opens on a project still there)
      saveWindowPlace({ shown: b.id, project: b.id });
      removeProject(b.id);
      assert.deepStrictEqual(windowPlace(listProjects()), { shown: a.id, project: a.id });
    } finally {
      home.done();
    }
  });

  test('VS Code’s settings file is read with its comments and trailing commas, and a "//" inside a value is kept', () => {
    const value = parseJsonc('{\n  // a comment\n  "relay.permissions": "ask", /* another */\n  "url": "http://localhost:5174",\n  "list": [1, 2,],\n}\n') as Record<string, unknown>;
    assert.deepStrictEqual(value, { 'relay.permissions': 'ask', url: 'http://localhost:5174', list: [1, 2] });
  });

  test('the owner’s Relay settings are taken from VS Code once, without their prefix, and VS Code’s file is left as it was', () => {
    const home = freshHome();
    try {
      const source = path.join(home.dir, 'vscode-settings.json');
      const original = '{ "editor.fontSize": 14, "relay.permissions": "ask", "relay.plan.buildAtOnce": 2 }';
      fs.writeFileSync(source, original);
      assert.deepStrictEqual(importVsCodeSettings(source), ['permissions', 'plan.buildAtOnce']);
      assert.strictEqual(importVsCodeSettings(source), undefined, 'a second start takes nothing: Relay’s own file is the one used from now on');
      assert.strictEqual(fs.readFileSync(source, 'utf8'), original);
      const files = new SettingsFiles(path.join(home.dir, 'records', 'settings.json'));
      assert.strictEqual(files.read.permissions(), 'ask');
      assert.strictEqual(files.read.buildAtOnce(), 2);
      assert.strictEqual(files.read.fullRunBudget(), 3, 'what wasn’t set has its default');
    } finally {
      home.done();
    }
  });

  test('a project’s own settings win over the global ones, but only for the settings that belong to a project', () => {
    const home = freshHome();
    try {
      const global = path.join(process.env.RELAY_HOME as string, 'settings.json');
      fs.mkdirSync(path.dirname(global), { recursive: true });
      fs.writeFileSync(global, JSON.stringify({ 'plan.buildAtOnce': 2, permissions: 'auto' }));
      const projectFile = path.join(home.dir, 'records', 'settings.json');
      fs.mkdirSync(path.dirname(projectFile), { recursive: true });
      fs.writeFileSync(projectFile, JSON.stringify({ 'plan.buildAtOnce': 6, permissions: 'ask' }));
      const files = new SettingsFiles(projectFile);
      assert.strictEqual(files.read.buildAtOnce(), 6);
      assert.strictEqual(files.read.permissions(), 'auto', 'permissions are the owner’s, never a project’s');
    } finally {
      home.done();
    }
  });

  test('a project keeps small things between runs in its own store, and saying so is a change like any other', () => {
    const home = freshHome();
    try {
      const runtime = new Runtime({ storePath: path.join(home.dir, 'relay.db') });
      const seen: string[] = [];
      runtime.onChange((event) => seen.push(`${event.table}:${event.id}`));
      runtime.projectState.set('relay.said', ['fix the export button']);
      assert.deepStrictEqual(runtime.projectState.get('relay.said'), ['fix the export button']);
      runtime.projectState.set('relay.said', undefined);
      assert.strictEqual(runtime.projectState.get('relay.said'), undefined);
      assert.deepStrictEqual(seen, ['project_state:relay.said', 'project_state:relay.said']);
      void runtime.shutdown();
    } finally {
      home.done();
    }
  });

  test('a folder the extension knew has its store copied whole once, and its remembered state read, without either original being written', () => {
    const home = freshHome();
    try {
      const project = path.join(home.dir, 'my project');
      fs.mkdirSync(project);
      const storage = path.join(home.dir, 'workspaceStorage');
      const folder = path.join(storage, 'abc123');
      fs.mkdirSync(path.join(folder, 'shepless.relay'), { recursive: true });
      fs.writeFileSync(path.join(folder, 'workspace.json'), JSON.stringify({ folder: new URL(`file://${project}`).href }));
      const original = path.join(folder, 'shepless.relay', 'relay.db');
      new Runtime({ storePath: original }).projectState.set('relay.said', ['hello']);
      const state = new DatabaseSync(path.join(folder, 'state.vscdb'));
      state.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB); INSERT INTO ItemTable VALUES ('shepless.relay', '{\"relay.said\":[\"hi\"],\"relay.reviewInbox\":[]}')");
      state.close();
      const before = fs.statSync(original).mtimeMs;

      assert.strictEqual(findExtensionStore(project, storage), original);
      const entry = { id: projectId(project), root: project, name: 'my project', addedAt: 0 };
      // (prepareStore looks in VS Code's own folder; the copy itself is what is checked here)
      const copied = path.join(home.dir, 'copy.db');
      const db = new DatabaseSync(original, { readOnly: true });
      db.exec(`VACUUM INTO '${copied}'`);
      db.close();
      assert.deepStrictEqual(new Runtime({ storePath: copied }).projectState.get('relay.said'), ['hello']);
      assert.strictEqual(fs.statSync(original).mtimeMs, before, 'the extension’s store is never written');
      assert.deepStrictEqual(readExtensionState(original), { 'relay.said': ['hi'] }, 'only the keys the app still uses');
      assert.ok(prepareStore(entry).path.endsWith(path.join(entry.id, 'relay.db')));
    } finally {
      home.done();
    }
  });

  test('only one engine may open a project: a second is told who holds it, and a lock left by a gone process is taken over', () => {
    const home = freshHome();
    try {
      const first = lockProject('p1', process.pid);
      assert.ok(first.ok);
      const second = lockProject('p1', process.pid + 1);
      assert.deepStrictEqual(second, { ok: false, heldBy: process.pid });
      if (first.ok) {
        first.release();
      }
      const lockFile = path.join(process.env.RELAY_HOME as string, 'projects', 'p2', 'lock');
      fs.mkdirSync(path.dirname(lockFile), { recursive: true });
      fs.writeFileSync(lockFile, '999999');
      const taken = lockProject('p2', process.pid);
      assert.ok(taken.ok, 'a process that is gone holds nothing');
      // Release must not unlink a lock now held by another pid
      fs.writeFileSync(lockFile, String(process.pid + 12345));
      if (taken.ok) {
        taken.release();
      }
      assert.strictEqual(fs.existsSync(lockFile), true, 'release leaves another holder\'s lock intact');
    } finally {
      home.done();
    }
  });

  test('a copied store forgets the extension’s processes, so the app never stops agents the extension is running', () => {
    const home = freshHome();
    try {
      const store = path.join(home.dir, 'copy.db');
      void new Runtime({ storePath: store }).shutdown();
      const db = new DatabaseSync(store);
      const columns = (db.prepare('PRAGMA table_info(processes)').all() as { name: string; notnull: number; dflt_value: unknown }[]).filter((c) => c.notnull && c.dflt_value === null);
      db.prepare(`INSERT INTO processes (${columns.map((c) => c.name).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...columns.map((c) => (c.name === 'pid' ? 4242 : c.name.endsWith('_at') || c.name === 'started' ? 1 : `x-${c.name}`)));
      assert.strictEqual((db.prepare('SELECT count(*) AS n FROM processes').get() as { n: number }).n, 1);
      db.close();
      forgetExtensionProcesses(store);
      const after = new DatabaseSync(store, { readOnly: true });
      assert.strictEqual((after.prepare('SELECT count(*) AS n FROM processes').get() as { n: number }).n, 0);
      after.close();
    } finally {
      home.done();
    }
  });

  test('two folders with the same name are two projects', () => {
    assert.notStrictEqual(projectId('/a/argus'), projectId('/b/argus'));
    assert.strictEqual(projectId('/a/argus'), projectId('/a/argus/'));
  });
});

suite("Saving a setting keeps the rest of Relay's settings file", () => {
  test('one setting changes; the others, the comments and the layout stay; a file with a mistake is never written over', async () => {
    const { withSetting } = await import('./settings');
    const text = '{\n  // my theme\n  "theme": "original",\n  "agents": { "Claude Code": { "command": "npx" } },\n}\n';
    const saved = withSetting(text, 'theme', 'graphite');
    assert.match(saved, /\/\/ my theme\n {2}"theme": "graphite",/);
    assert.match(saved, /"agents": \{ "Claude Code": \{ "command": "npx" \} \}/);
    assert.match(withSetting('', 'notify', false), /"notify": false/);
    assert.throws(() => withSetting('{\n  "theme": "original"\n  "notify": true\n}', 'theme', 'carbon'), /mistake on line 3, so it was not changed/);
  });

  test('notifyEvents reads defaults, merges partial/corrupt global configs, preserves comments/overrides across instances, and ignores project overrides', () => {
    const home = freshHome();
    try {
      const globalFile = path.join(process.env.RELAY_HOME as string, 'settings.json');
      const projectFile = path.join(home.dir, 'records', 'settings.json');
      fs.mkdirSync(path.dirname(globalFile), { recursive: true });
      fs.mkdirSync(path.dirname(projectFile), { recursive: true });

      // Missing global settings -> defaults
      const initial = new SettingsFiles(projectFile);
      assert.deepStrictEqual(initial.notifyEvents(), DEFAULT_NOTIFICATION_PREFS);
      assert.deepStrictEqual(initial.notificationPrefs(), { notify: true, notifyEvents: DEFAULT_NOTIFICATION_PREFS });

      // Corrupt/partial global notifyEvents + project override (project override must be ignored)
      fs.writeFileSync(
        globalFile,
        '// owner notification prefs\n{\n  "notify": false,\n  "notifyEvents": { "questions": false, "sliceCompleted": "bad", "extra": true }\n}\n',
      );
      fs.writeFileSync(projectFile, JSON.stringify({ notifyEvents: { sliceCompleted: true, questions: true } }));

      const s1 = new SettingsFiles(projectFile);
      const s2 = new SettingsFiles(projectFile);
      assert.deepStrictEqual(s1.notificationPrefs(), {
        notify: false,
        notifyEvents: { ...DEFAULT_NOTIFICATION_PREFS, questions: false },
      });
      assert.deepStrictEqual(
        readNotificationPrefs({ notify: true, notifyEvents: { leadReplied: true } }),
        { notify: true, notifyEvents: { ...DEFAULT_NOTIFICATION_PREFS, leadReplied: true } },
      );

      // s1 writes a partial update -> preserves JSONC comment, notify: false, and questions: false
      s1.write('notifyEvents', { sliceCompleted: true });
      assert.match(fs.readFileSync(globalFile, 'utf8'), /\/\/ owner notification prefs/);
      assert.deepStrictEqual(s1.notifyEvents(), {
        ...DEFAULT_NOTIFICATION_PREFS,
        questions: false,
        sliceCompleted: true,
      });

      // s2 writes a second partial update BEFORE calling reload() (simulating watcher debounce lag):
      // disk-first merge in SettingsFiles.write must keep s1's sliceCompleted: true!
      s2.write('notifyEvents', { leadReplied: true });
      assert.deepStrictEqual(s2.notifyEvents(), {
        ...DEFAULT_NOTIFICATION_PREFS,
        questions: false,
        sliceCompleted: true,
        leadReplied: true,
      });

      // Cross-instance reload picks up s2's write immediately, and project file stayed untouched
      s1.reload();
      assert.deepStrictEqual(s1.notifyEvents(), s2.notifyEvents());
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(projectFile, 'utf8')), {
        notifyEvents: { sliceCompleted: true, questions: true },
      });
    } finally {
      home.done();
    }
  });

  test('windowRequests host.app.get / host.app.set round-trips notifyEvents through SettingsFiles without stale overwrites', async () => {
    const home = freshHome();
    try {
      const globalFile = path.join(process.env.RELAY_HOME as string, 'settings.json');
      const projectFile = path.join(home.dir, 'records', 'settings.json');
      fs.mkdirSync(path.dirname(globalFile), { recursive: true });
      fs.mkdirSync(path.dirname(projectFile), { recursive: true });

      const s1 = new SettingsFiles(projectFile);
      const s2 = new SettingsFiles(projectFile);
      const stubEnv = {
        root: () => home.dir,
        folders: () => [home.dir],
        installRoot: home.dir,
        storageDir: home.dir,
        onDispose: () => undefined,
      };
      const stubRuntime = { newCore: { on: () => false } };
      const stubOut = { toWindows: () => undefined, toMain: () => undefined, pickFiles: async () => [], log: { info: () => undefined } };
      const makeHandler = (store: SettingsFiles) =>
        windowRequests(
          stubEnv as never,
          stubRuntime as never,
          stubOut as never,
          home.dir,
          undefined,
          {
            get: () => ({
              startAtLogin: store.value('startAtLogin') !== false,
              notify: store.value('notify') !== false,
              notifyEvents: store.notifyEvents(),
            }),
            set: (key, value) => store.write(key, value),
          },
        );

      const h1 = makeHandler(s1);
      const h2 = makeHandler(s2);

      // Defaults on initial get
      assert.deepStrictEqual(await h1['host.app.get'](), {
        startAtLogin: true,
        notify: true,
        notifyEvents: DEFAULT_NOTIFICATION_PREFS,
        newCore: false,
      });

      // h1 sets sliceCompleted: true; h2 (without reloading first) sets updateAvailable: true
      await h1['host.app.set']({ notifyEvents: { sliceCompleted: true } as NotificationEventPrefs });
      await h2['host.app.set']({ notifyEvents: { updateAvailable: true } as NotificationEventPrefs });
      s1.reload();

      assert.deepStrictEqual(await h1['host.app.get'](), {
        startAtLogin: true,
        notify: true,
        notifyEvents: {
          ...DEFAULT_NOTIFICATION_PREFS,
          sliceCompleted: true,
          updateAvailable: true,
        },
        newCore: false,
      });

      // Default in-memory prefs adapter also round-trips partial notifyEvents cleanly
      const hDefault = windowRequests(stubEnv as never, stubRuntime as never, stubOut as never, home.dir);
      await hDefault['host.app.set']({ notifyEvents: { previewFailed: true } as NotificationEventPrefs });
      assert.deepStrictEqual(await hDefault['host.app.get'](), {
        startAtLogin: true,
        notify: true,
        notifyEvents: { ...DEFAULT_NOTIFICATION_PREFS, previewFailed: true },
        newCore: false,
      });
    } finally {
      home.done();
    }
  });
  test('host.tiers.get / host.tiers.set: the contract, order, routing, clearing and refused input', async () => {
    const home = freshHome();
    try {
      const projectFile = path.join(home.dir, 'records', 'settings.json');
      const globalFile = path.join(process.env.RELAY_HOME as string, 'settings.json');
      const settings = new SettingsFiles(projectFile);
      const stubEnv = { root: () => home.dir, folders: () => [home.dir], installRoot: home.dir, storageDir: home.dir, onDispose: () => undefined, settings: settings.read };
      const stubOut = { toWindows: () => undefined, toMain: () => undefined, pickFiles: async () => [], log: { info: () => undefined } };
      const store = { write: (key: Parameters<SettingsFiles['write']>[0], value: string) => settings.write(key, value), runners: () => ['Claude Code', 'Antigravity'] };
      const h = windowRequests(stubEnv as never, { newCore: { on: () => false } } as never, stubOut as never, home.dir, undefined, undefined, undefined, undefined, store);
      const get = h['host.tiers.get'];
      const set = (change: unknown) => h['host.tiers.set'](change as ModelTiersChange);

      // (nothing set: the shipped pools and the default efforts, as the contract says)
      const fresh = await get();
      assert.deepStrictEqual(fresh, { fast: ['Claude Code/haiku', 'Antigravity/gemini-4-hydrogen'], standard: ['Claude Code/opus', 'Antigravity/gemini-4-argon'], deep: ['Claude Code/fable', 'Antigravity/gemini-4-carbon'], effort: { fast: 'low', standard: 'medium', deep: 'high' } });
      hostRequests['host.tiers.get'].result.parse(fresh);
      assert.strictEqual(hostRequests['host.tiers.set'].params.safeParse({ effort: { deep: 'max' } }).success, false);
      assert.strictEqual(hostRequests['host.tiers.set'].params.safeParse({ deep: ['Claude Code/opus'] }).success, true);

      // (saved in order, read back in order, and what routing sees)
      assert.deepStrictEqual(await set({ standard: ['Claude Code/sonnet', 'Antigravity/gemini-4-argon'], effort: { standard: 'high' } }), { problem: null });
      const saved = await get();
      assert.deepStrictEqual(saved.standard, ['Claude Code/sonnet', 'Antigravity/gemini-4-argon']);
      assert.deepStrictEqual(settings.read.modelTiers(), { fast: ['Claude Code/haiku', 'Antigravity/gemini-4-hydrogen'], standard: ['Claude Code/sonnet', 'Antigravity/gemini-4-argon'], deep: ['Claude Code/fable', 'Antigravity/gemini-4-carbon'], effort: { fast: 'low', standard: 'high', deep: 'high' } });
      assert.match(fs.readFileSync(globalFile, 'utf8'), /"modelTiers\.standard": "Claude Code\/sonnet, Antigravity\/gemini-4-argon"/);
      assert.strictEqual(fs.existsSync(projectFile), false, 'the tiers are global, not the project\'s');

      // (refused: a malformed entry, an AI tool not set up, an unknown effort; nothing is written, not even the good part)
      const before = fs.readFileSync(globalFile, 'utf8');
      assert.match(String((await set({ deep: ['opus'] })).problem), /each of modelTiers\.deep is an AI tool and a model/);
      assert.match(String((await set({ deep: ['Nope/model'] })).problem), /"Nope\/model" is not an AI tool and a model this computer has set up/);
      assert.match(String((await set({ fast: ['Claude Code/haiku'], effort: { fast: 'max' } })).problem), /modelTiers\.fastEffort is one of low, medium, high, not "max"/);
      assert.strictEqual(fs.readFileSync(globalFile, 'utf8'), before);

      // (an empty pool clears its tier, and stays empty rather than taking the shipped pool back; none left: routing has no tiers)
      assert.deepStrictEqual(await set({ standard: [] }), { problem: null });
      assert.deepStrictEqual((await get()).standard, []);
      assert.deepStrictEqual(await set({ fast: [], deep: [] }), { problem: null });
      assert.strictEqual(settings.read.modelTiers(), undefined);
      assert.deepStrictEqual((await get()).effort, { fast: 'low', standard: 'high', deep: 'high' });

      // (with nowhere to save them, the tiers are only read)
      const readOnly = tierRequests(() => undefined, undefined);
      assert.match(String((await readOnly['host.tiers.set']({ fast: [] })).problem), /\S/);
      settings.close();
    } finally {
      home.done();
    }
  });
});
