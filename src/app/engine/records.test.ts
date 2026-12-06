import * as assert from 'assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadAgentDefinitions } from '../../team/AgentDefinitions';
import { loadWorkspaceRoadmap, readSliceSpec } from '../../roadmap/Roadmap';
import { projectRelative, recordPath, recordsInProject, recordsRoot, useRecordsRoot } from '../../runtime/records';
import { moveRecordsOutOfProject, RecordsCommitter, removeLeftoverRecords } from './records';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
const IN_PROJECT = (project: string) => path.join(project, '.relay');

function repo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Owner');
  git(dir, 'config', 'user.email', 'owner@example.com');
  git(dir, 'config', 'commit.gpgsign', 'false');
  return dir;
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

suite('The app: records kept outside the project', () => {
  let tmp: string;
  setup(() => (tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-records-')))));
  teardown(() => {
    useRecordsRoot(IN_PROJECT);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('in the extension a project’s records are its own .relay/, exactly as before', () => {
    useRecordsRoot(IN_PROJECT);
    assert.strictEqual(recordsRoot('/p'), '/p/.relay');
    assert.strictEqual(recordPath('/p', '.relay/milestones/m1/01-a.md'), '/p/.relay/milestones/m1/01-a.md');
    assert.strictEqual(recordPath('/p', 'src/a.ts'), '/p/src/a.ts');
    assert.strictEqual(recordsInProject('/p'), true);
  });

  test('in the app .relay/… names a file in the records outside the project, and a file there is named .relay/… again', () => {
    useRecordsRoot(() => '/home/.relay/projects/abc/records');
    assert.strictEqual(recordPath('/p', '.relay/milestones/m1/01-a.md'), '/home/.relay/projects/abc/records/milestones/m1/01-a.md');
    assert.strictEqual(projectRelative('/p', '/home/.relay/projects/abc/records/milestones/m1/01-a.md'), '.relay/milestones/m1/01-a.md');
    assert.strictEqual(projectRelative('/p', '/p/src/a.ts'), 'src/a.ts');
    assert.strictEqual(recordsInProject('/p'), false);
  });

  test('a roadmap kept outside the project is read as before, its slices still named .relay/… as the store names them', () => {
    const project = repo(path.join(tmp, 'project'));
    const records = path.join(tmp, 'records');
    write(path.join(records, 'roadmap.md'), '# Roadmap\n\n## m1: First\n- Status: active\n- Purpose: try it\n');
    write(path.join(records, 'milestones', 'm1', 'roadmap.md'), '---\ntitle: First\nmilestone: m1\n---\n\n- [ ] 01-a.md — Add numbers\n');
    write(path.join(records, 'milestones', 'm1', '01-a.md'), '---\ntitle: Add numbers\nmilestone: m1\nslice: 1\n---\n\n## Outcome\nIt adds.\n\n## Acceptance\n- [ ] 2 + 3 shows 5 (proof: tests)\n\n## Tasks\n- [ ] Add it\n');
    useRecordsRoot((p) => (path.resolve(p) === project ? records : IN_PROJECT(p)));
    const roadmap = loadWorkspaceRoadmap(project);
    const slice = roadmap.milestones.find((m) => m.id === 'm1')?.slices[0];
    assert.strictEqual(slice?.specPath, '.relay/milestones/m1/01-a.md');
    const spec = readSliceSpec(project, '.relay/milestones/m1/01-a.md');
    assert.notStrictEqual(typeof spec, 'string', String(spec));
    assert.strictEqual(fs.existsSync(path.join(project, '.relay')), false, 'nothing of Relay’s is in the project');
  });

  test('a project’s .relay/ moves out once: its files are kept in the records, and the project gets one commit that removes and ignores it, leaving what the owner staged alone', () => {
    const project = repo(path.join(tmp, 'project'));
    write(path.join(project, 'app.txt'), 'the product\n');
    write(path.join(project, '.relay', 'roadmap.md'), '# Roadmap\n');
    git(project, 'add', '-A');
    git(project, 'commit', '-q', '-m', 'start');
    write(path.join(project, '.relay', 'knowledge', 'notes.md'), 'not committed yet\n');
    write(path.join(project, 'app.txt'), 'the product, changed\n');
    git(project, 'add', 'app.txt');
    const records = path.join(tmp, 'records');

    const moved = moveRecordsOutOfProject(project, records);
    assert.deepStrictEqual(moved, { moved: true, files: 2 });
    assert.strictEqual(fs.existsSync(path.join(project, '.relay')), false);
    assert.match(fs.readFileSync(path.join(project, '.gitignore'), 'utf8'), /^\.relay\/$/m);
    assert.strictEqual(git(project, 'log', '-1', '--format=%s %an').trim(), "chore: move Relay's records out of the project Relay");
    assert.deepStrictEqual(git(project, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort(), ['.gitignore', '.relay/roadmap.md']);
    assert.strictEqual(git(project, 'diff', '--cached', '--name-only').trim(), 'app.txt', 'the owner’s staged change is still staged, and not in Relay’s commit');
    assert.strictEqual(fs.readFileSync(path.join(records, 'knowledge', 'notes.md'), 'utf8'), 'not committed yet\n', 'what wasn’t committed came across too');
    assert.match(git(records, 'log', '-1', '--format=%s').trim(), /^Imported from the project at [0-9a-f]+$/);
    assert.deepStrictEqual(moveRecordsOutOfProject(project, records), { moved: false, reason: 'moved already' });
  });

  test('the move commits nothing of the owner’s: their own .gitignore edits, staged or not, stay theirs; and no hook of the project runs', () => {
    const project = repo(path.join(tmp, 'project'));
    write(path.join(project, '.gitignore'), 'node_modules/\n');
    write(path.join(project, '.relay', 'roadmap.md'), '# Roadmap\n');
    git(project, 'add', '-A');
    git(project, 'commit', '-q', '-m', 'start');
    // (a hook that refuses every commit: Relay's is not made through it)
    write(path.join(project, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n');
    fs.chmodSync(path.join(project, '.git', 'hooks', 'pre-commit'), 0o755);
    write(path.join(project, '.gitignore'), 'node_modules/\ndist/\n');
    git(project, 'add', '.gitignore');
    write(path.join(project, '.gitignore'), 'node_modules/\ndist/\n*.log\n');

    assert.deepStrictEqual(moveRecordsOutOfProject(project, path.join(tmp, 'records')), { moved: true, files: 1 });
    assert.strictEqual(git(project, 'show', 'HEAD:.gitignore'), 'node_modules/\n# Relay keeps its records outside the project\n.relay/\n', 'Relay’s commit has only its own line');
    assert.strictEqual(git(project, 'show', ':.gitignore'), 'node_modules/\ndist/\n# Relay keeps its records outside the project\n.relay/\n', 'what the owner staged is still staged');
    assert.strictEqual(fs.readFileSync(path.join(project, '.gitignore'), 'utf8'), 'node_modules/\ndist/\n*.log\n# Relay keeps its records outside the project\n.relay/\n', 'and what they had not staged is still there');
    assert.strictEqual(git(project, 'status', '--porcelain', '--', '.relay').trim(), '', 'nothing of .relay is left staged or showing');
  });

  test('records that were tracked, then changed and staged, then changed again: the move leaves none of them staged (tiktok, 2026-11-29)', () => {
    const project = repo(path.join(tmp, 'project'));
    write(path.join(project, 'app.txt'), 'the product\n');
    write(path.join(project, '.relay', 'rules.md'), 'rules\n');
    write(path.join(project, '.relay', 'knowledge', 'topic.md'), 'topic\n');
    git(project, 'add', '-A');
    git(project, 'commit', '-q', '-m', 'start');
    // (an entry that differs from both the commit and the file: what git refuses to take out of the index without -f,
    // and with it every other entry of the same command)
    write(path.join(project, '.relay', 'rules.md'), 'rules, staged\n');
    git(project, 'add', '-A');
    write(path.join(project, '.relay', 'rules.md'), 'rules, changed again\n');
    write(path.join(project, 'app.txt'), 'the product, staged by the owner\n');
    git(project, 'add', 'app.txt');
    const records = path.join(tmp, 'records');

    assert.deepStrictEqual(moveRecordsOutOfProject(project, records), { moved: true, files: 2 });
    assert.strictEqual(git(project, 'ls-files', '--', '.relay').trim(), '', 'no entry of .relay is left in the index');
    assert.strictEqual(git(project, 'status', '--porcelain').trim(), 'M  app.txt', 'only what the owner staged is staged');
    assert.strictEqual(fs.readFileSync(path.join(records, 'rules.md'), 'utf8'), 'rules, changed again\n', 'the records hold the files as they were on the disk');
    assert.strictEqual(fs.existsSync(path.join(project, '.relay')), false);
  });

  test('a .relay/ folder found in the project after the move goes only when the records hold every file in it, the same or newer', () => {
    const project = repo(path.join(tmp, 'project'));
    write(path.join(project, '.relay', 'rules.md'), 'rules\n');
    write(path.join(project, '.relay', 'knowledge', 'topic.md'), 'topic\n');
    git(project, 'add', '-A');
    git(project, 'commit', '-q', '-m', 'start');
    const records = path.join(tmp, 'records');
    assert.deepStrictEqual(moveRecordsOutOfProject(project, records), { moved: true, files: 2 });

    // Put back by another tool, exactly as the records have it: gone again at the next start
    write(path.join(project, '.relay', 'rules.md'), 'rules\n');
    assert.deepStrictEqual(moveRecordsOutOfProject(project, records), { moved: true, files: 2 });
    assert.strictEqual(fs.existsSync(path.join(project, '.relay')), false);

    // An old copy of a file the records have since moved on from: older, so nothing is lost by removing it
    write(path.join(project, '.relay', 'rules.md'), 'rules, as they were\n');
    fs.utimesSync(path.join(project, '.relay', 'rules.md'), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    write(path.join(records, 'rules.md'), 'rules, kept up by Relay\n');
    assert.deepStrictEqual(removeLeftoverRecords(project, records), { removed: true, kept: [] });
    assert.strictEqual(fs.readFileSync(path.join(records, 'rules.md'), 'utf8'), 'rules, kept up by Relay\n');

    // A file the records do not have, and one written after the records' copy: each is kept safe in the records, apart
    // from the records' own, and named; the folder goes all the same
    write(path.join(project, '.relay', 'notes', 'new.md'), 'only here\n');
    write(path.join(project, '.relay', 'rules.md'), 'rules, written by another tool since\n');
    fs.utimesSync(path.join(project, '.relay', 'rules.md'), new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
    assert.deepStrictEqual(removeLeftoverRecords(project, records), { removed: true, kept: ['notes/new.md', 'rules.md'] });
    assert.strictEqual(fs.existsSync(path.join(project, '.relay')), false);
    assert.strictEqual(fs.readFileSync(path.join(records, 'kept-from-project', 'rules.md'), 'utf8'), 'rules, written by another tool since\n');
    assert.strictEqual(fs.readFileSync(path.join(records, 'kept-from-project', 'notes', 'new.md'), 'utf8'), 'only here\n');
    assert.strictEqual(fs.readFileSync(path.join(records, 'rules.md'), 'utf8'), 'rules, kept up by Relay\n', 'the records\' own copy is not written over');
  });

  test('Relay\'s own settings files are never a reason to keep the folder: tiktok\'s 76 files stayed for one worktrees.json an older Relay wrote there', () => {
    const project = repo(path.join(tmp, 'project'));
    write(path.join(project, '.relay', 'rules.md'), 'rules\n');
    write(path.join(project, '.relay', 'worktrees.json'), '{"link":[]}\n');
    git(project, 'add', '-A');
    git(project, 'commit', '-q', '-m', 'start');
    const records = path.join(tmp, 'records');
    assert.deepStrictEqual(moveRecordsOutOfProject(project, records), { moved: true, files: 2 });
    // An older Relay, still installed, writes its settings in the project after the move; a file manager leaves its own
    write(path.join(project, '.relay', 'rules.md'), 'rules\n');
    write(path.join(project, '.relay', 'worktrees.json'), '{"link":[".venv"]}\n');
    fs.utimesSync(path.join(project, '.relay', 'worktrees.json'), new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
    write(path.join(project, '.relay', 'run.json'), '{"start":"make dev","stop":"make stop"}\n');
    write(path.join(project, '.relay', '.DS_Store'), 'x');
    // The folder goes, with nothing to say: the newer settings are the ones Relay reads from now on
    assert.deepStrictEqual(moveRecordsOutOfProject(project, records), { moved: true, files: 2 });
    assert.strictEqual(fs.existsSync(path.join(project, '.relay')), false);
    assert.strictEqual(fs.readFileSync(path.join(records, 'worktrees.json'), 'utf8'), '{"link":[".venv"]}\n');
    assert.strictEqual(fs.readFileSync(path.join(records, 'run.json'), 'utf8'), '{"start":"make dev","stop":"make stop"}\n');
    assert.strictEqual(fs.existsSync(path.join(records, 'kept-from-project')), false);
    assert.strictEqual(fs.existsSync(path.join(records, '.DS_Store')), false);
  });

  test('with a merge under way in the project, the move waits: Relay uses its own copy, and the project is left exactly as it is until the next start', () => {
    const project = repo(path.join(tmp, 'project'));
    write(path.join(project, 'a.txt'), 'one\n');
    write(path.join(project, '.relay', 'roadmap.md'), '# Roadmap\n');
    git(project, 'add', '-A');
    git(project, 'commit', '-q', '-m', 'start');
    git(project, 'checkout', '-q', '-b', 'side');
    write(path.join(project, 'a.txt'), 'side\n');
    git(project, 'commit', '-q', '-am', 'side');
    git(project, 'checkout', '-q', 'main');
    write(path.join(project, 'a.txt'), 'main\n');
    git(project, 'commit', '-q', '-am', 'main');
    try {
      git(project, 'merge', '-q', 'side');
    } catch {
      // (a clash: the merge is under way)
    }
    const before = git(project, 'rev-parse', 'HEAD');
    const records = path.join(tmp, 'records');
    const waited = moveRecordsOutOfProject(project, records);
    assert.strictEqual(waited.moved, false);
    assert.match((waited as { reason: string }).reason, /merge or rebase is under way/);
    assert.strictEqual(git(project, 'rev-parse', 'HEAD'), before);
    assert.strictEqual(fs.existsSync(path.join(project, '.relay', 'roadmap.md')), true);
    assert.strictEqual(fs.readFileSync(path.join(records, 'roadmap.md'), 'utf8'), '# Roadmap\n', 'Relay’s own copy is made, and used');
    git(project, 'merge', '--abort');
    assert.deepStrictEqual(moveRecordsOutOfProject(project, records), { moved: true, files: 1 }, 'the next start finishes it');
  });

  test('the records keep their own history: a change is committed by Relay a moment later, with the file named', async () => {
    const records = path.join(tmp, 'records');
    const committer = new RecordsCommitter(records, undefined, 10);
    committer.start();
    write(path.join(records, 'roadmap.md'), '# Roadmap\n');
    assert.strictEqual(await committer.commitNow(), true);
    assert.strictEqual(git(records, 'log', '-1', '--format=%s|%an').trim(), 'Relay: updated roadmap.md|Relay');
    assert.strictEqual(await committer.commitNow(), false, 'nothing new, nothing committed');
    await committer.stop();
  });

  test('a last commit that never returns does not hold the engine’s stop, and the next start commits what it left', async () => {
    const records = path.join(tmp, 'records');
    const stopping = new RecordsCommitter(records, undefined, 10);
    stopping.start();
    write(path.join(records, 'roadmap.md'), '# Roadmap\n');
    stopping.commitNow = () => new Promise<boolean>(() => undefined);
    await stopping.stop(1);
    assert.notStrictEqual(git(records, 'status', '--porcelain').trim(), '', 'left uncommitted');

    const next = new RecordsCommitter(records, undefined, 10);
    next.start();
    assert.strictEqual(await next.commitNow(), false, 'start already committed what was left');
    assert.strictEqual(git(records, 'status', '--porcelain').trim(), '');
    assert.match(git(records, 'log', '-1', '--format=%s'), /roadmap\.md/);
    await next.stop();
  });

  test('moving records out preserves custom agents and project overrides, even with .gitignore or symlinks or when records already have a commit', () => {
    const project = repo(path.join(tmp, 'project'));
    const sharedDir = path.join(tmp, 'shared-agents');
    const sharedTeam = path.join(tmp, 'relay-agents');
    write(path.join(sharedTeam, 'Lead.agent.md'), '---\nname: Lead\nagent: Claude Code\nmodel: fable\n---\nShared lead.\n');
    write(path.join(sharedDir, 'Linked.agent.md'), '---\nname: Linked\nagent: Antigravity\n---\nLinked agent.\n');

    // Initial move: .relay/ has custom agent, project override, symlinked agent, and a .relay/.gitignore that would ignore *.agent.md
    write(path.join(project, '.relay', '.gitignore'), 'agents/\n*.agent.md\n');
    write(path.join(project, '.relay', 'roadmap.md'), '# Roadmap\n');
    write(path.join(project, '.relay', 'agents', 'Custom.agent.md'), '---\nname: Custom\nagent: Claude Code\nmodel: opus\n---\nCustom instructions.\n');
    write(path.join(project, '.relay', 'agents', 'Lead.agent.md'), '---\nextends: Lead\neffort: high\n---\nProject lead override.\n');
    fs.symlinkSync(path.join(sharedDir, 'Linked.agent.md'), path.join(project, '.relay', 'agents', 'Linked.agent.md'));
    git(project, 'add', '-A');
    git(project, 'commit', '-q', '-m', 'start');

    const records = path.join(tmp, 'records');
    const moved = moveRecordsOutOfProject(project, records);
    assert.strictEqual(moved.moved, true);
    assert.strictEqual(fs.existsSync(path.join(project, '.relay')), false);
    assert.strictEqual(fs.lstatSync(path.join(records, 'agents', 'Linked.agent.md')).isSymbolicLink(), false, 'symlink was materialized as a real file');

    const loaded = loadAgentDefinitions([sharedTeam, path.join(records, 'agents')]);
    assert.strictEqual(loaded.errors.length, 0, loaded.errors.join('; '));
    assert.ok(loaded.definitions.has('Custom'));
    assert.ok(loaded.definitions.has('Linked'), 'the materialized symlink still loads');
    assert.strictEqual(loaded.definitions.get('Lead')?.effort, 'high');
    assert.match(loaded.definitions.get('Lead')?.instructions ?? '', /Shared lead\.[\s\S]*Project lead override\./);

    // When records already had a commit and .relay/agents/ gains another custom agent, it is restored into records/agents/ (not kept-from-project)
    write(path.join(project, '.relay', 'agents', 'LateExpert.agent.md'), '---\nname: LateExpert\nagent: Antigravity\n---\nAdded later.\n');
    const second = moveRecordsOutOfProject(project, records);
    assert.deepStrictEqual(second, { moved: true, files: 4 });
    assert.strictEqual(fs.existsSync(path.join(records, 'agents', 'LateExpert.agent.md')), true);
    assert.strictEqual(fs.existsSync(path.join(records, 'kept-from-project')), false);

    // If an existing agent in records conflicts with a newer one in .relay/, records' copy stays and the newer one is preserved in kept-from-project
    write(path.join(project, '.relay', 'agents', 'Custom.agent.md'), '---\nname: Custom\nagent: Claude Code\nmodel: sonnet\n---\nNewer external edit.\n');
    fs.utimesSync(path.join(project, '.relay', 'agents', 'Custom.agent.md'), new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
    const conflict = removeLeftoverRecords(project, records);
    assert.deepStrictEqual(conflict, { removed: true, kept: ['agents/Custom.agent.md'] });
    assert.match(fs.readFileSync(path.join(records, 'agents', 'Custom.agent.md'), 'utf8'), /model: opus/);
    assert.match(fs.readFileSync(path.join(records, 'kept-from-project', 'agents', 'Custom.agent.md'), 'utf8'), /model: sonnet/);
  });
});
