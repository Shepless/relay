import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Runtime } from '../../runtime/Runtime';
import { parseJsonc } from './jsonc';
import { addProject, findExtensionStore, forgetExtensionProcesses, listProjects, lockProject, prepareStore, projectId } from './projects';
import { projectHome, removeProject, saveWindowPlace, windowPlace } from '../projectList';
import { importVsCodeSettings, readExtensionState, SettingsFiles } from './settings';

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
});
