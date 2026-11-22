import { ownChanges } from './pending';
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { relativeInside } from '../../shared/contracts/changes';
import type { Item } from '../../shared/contracts/journal';
import { NodeGitRunner } from '../git/Git';
import { silentLog } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';
import { Changes } from './Changes';

const script = (...steps: Record<string, unknown>[]) => JSON.stringify({ steps });

suite('Changes from git', function () {
  this.timeout(30000);
  let world: TestWorld;
  let repo: string;
  const changes = new Changes(new NodeGitRunner(), silentLog);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  const write = (file: string, text: string | Buffer) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
  };
  const read = (file: string) => fs.readFileSync(path.join(repo, file), 'utf8');

  setup(() => {
    world = new TestWorld();
    repo = path.join(world.dir, 'ws');
    fs.mkdirSync(repo);
    git('init', '-q');
    git('config', 'user.email', 'test@localhost');
    git('config', 'user.name', 'Test');
    write('.gitignore', 'ignored/\n');
    write('a.txt', 'one\ntwo\n');
    write('sub/b.txt', 'b\n');
    write('gone.txt', 'bye\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
  });
  teardown(() => world.shutdown());

  test('a later snapshot reads only what changed since, and is still right after edits, a commit and a checkout', async () => {
    const ran: string[][] = [];
    const real = new NodeGitRunner();
    const counted = new Changes({ run: (cwd, args, options) => (ran.push(args), real.run(cwd, args, options)) }, silentLog);
    const fresh = () => new Changes(real, silentLog).snapshot(repo);
    const first = await counted.snapshot(repo);
    assert.equal(first, git('rev-parse', 'HEAD^{tree}').trim());
    // (the index is kept: HEAD is read into it once, not before every snapshot)
    ran.length = 0;
    assert.equal(await counted.snapshot(repo), first);
    assert.equal(ran.some((args) => args[0] === 'read-tree'), false);

    write('a.txt', 'one\ntwo\nthree\n');
    write('new.txt', 'new\n');
    fs.rmSync(path.join(repo, 'gone.txt'));
    const edited = await counted.snapshot(repo);
    assert.equal(edited, await fresh());
    assert.deepEqual((await counted.diff(repo, String(first), String(edited))).map((file) => `${file.status} ${file.path}`), ['modified a.txt', 'deleted gone.txt', 'added new.txt']);

    git('add', '-A');
    git('commit', '-q', '-m', 'more');
    assert.equal(await counted.snapshot(repo), edited);
    git('checkout', '-q', 'HEAD~1');
    assert.equal(await counted.snapshot(repo), first);
  });

  test('snapshots asked for together share one look at the folder', async () => {
    const ran: string[][] = [];
    const real = new NodeGitRunner();
    const counted = new Changes({ run: (cwd, args, options) => (ran.push(args), real.run(cwd, args, options)) }, silentLog);
    const trees = await Promise.all([counted.snapshot(repo), counted.snapshot(repo), counted.snapshot(repo), counted.snapshot(repo)]);
    assert.equal(new Set(trees).size, 1);
    assert.match(String(trees[0]), /^[0-9a-f]{40}$/);
    // (the first begins at once; the three that came while it had not begun share the next)
    assert.equal(ran.filter((args) => args[0] === 'add').length, 1);
    write('late.txt', 'late\n');
    assert.notEqual(await counted.snapshot(repo), trees[0]);
  });

  test('a folder that is not in git gets the same snapshots, from a record Relay keeps outside the folder', async () => {
    const plain = path.join(world.dir, 'plain');
    const home = path.join(world.dir, 'records');
    const file = (name: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(plain, name)), { recursive: true });
      fs.writeFileSync(path.join(plain, name), text);
    };
    file('a.txt', 'one\n');
    file('node_modules/dep/index.js', 'x\n');
    // Without a place for its record, a folder outside git has no snapshots
    assert.equal(await changes.snapshot(plain), undefined);
    assert.equal(await changes.untracked(plain), 'no_record');

    const recorded = new Changes(new NodeGitRunner(), silentLog, home);
    const before = await recorded.snapshot(plain);
    assert.match(String(before), /^[0-9a-f]{40}$/);
    assert.equal(await recorded.untracked(plain), undefined);
    file('a.txt', 'one\ntwo\n');
    file('new/b.txt', 'b\n');
    file('node_modules/dep/other.js', 'y\n');
    const after = (await recorded.snapshot(plain)) as string;
    // What is fetched or generated is left out, as it would be by a .gitignore
    assert.deepEqual(await recorded.diff(plain, before as string, after), [
      { path: 'a.txt', status: 'modified', added: 1, removed: 0 },
      { path: 'new/b.txt', status: 'added', added: 1, removed: 0 },
    ]);
    assert.equal(await recorded.fileAt(plain, before as string, 'a.txt'), 'one\n');
    // Undo works the same, and a pinned snapshot survives
    assert.equal(await recorded.restoreFile(plain, before as string, 'a.txt'), true);
    assert.equal(fs.readFileSync(path.join(plain, 'a.txt'), 'utf8'), 'one\n');
    await recorded.pin(plain, 'sessions/s1', before as string);
    // Nothing of Relay's is added to the folder itself
    assert.deepEqual(fs.readdirSync(plain).sort(), ['a.txt', 'new', 'node_modules']);
    assert.equal(fs.readdirSync(home).length, 1);
    // A second look uses the same record
    assert.equal(await new Changes(new NodeGitRunner(), silentLog, home).snapshot(plain), await recorded.snapshot(plain));
    // A folder with more files than Relay will copy is left alone, and says why
    const small = new Changes(new NodeGitRunner(), silentLog, path.join(world.dir, 'records2'), 1);
    assert.equal(await small.snapshot(plain), undefined);
    assert.equal(await small.untracked(plain), 'too_large');
    // A folder that is in git is untouched by all this: its own repository is used
    assert.match(String(await recorded.snapshot(repo)), /^[0-9a-f]{40}$/);
    assert.equal(fs.readdirSync(home).length, 1);
  });

  test('two snapshots give the changed files with counts, untracked included; the user\'s index and files are untouched', async () => {
    write('dirty-before.txt', 'was already here\n'); // not committed, and not this "run's" doing
    git('add', 'dirty-before.txt');
    const statusBefore = git('status', '--porcelain');
    const before = await changes.snapshot(repo);
    assert.match(before as string, /^[0-9a-f]{40}$/);
    assert.equal(await changes.snapshot(repo), before);

    write('a.txt', 'one\nTWO\nthree\n');
    write('new/untracked.txt', 'x\ny\n');
    write('ignored/secret.txt', 'never seen\n');
    write('pic.bin', Buffer.from([0, 1, 2, 0, 255]));
    fs.rmSync(path.join(repo, 'gone.txt'));
    const statusChanged = git('status', '--porcelain');
    const after = await changes.snapshot(repo);

    assert.deepEqual(await changes.diff(repo, before as string, after as string), [
      { path: 'a.txt', status: 'modified', added: 2, removed: 1 },
      { path: 'gone.txt', status: 'deleted', added: 0, removed: 1 },
      { path: 'new/untracked.txt', status: 'added', added: 2, removed: 0 },
      { path: 'pic.bin', status: 'added', added: null, removed: null },
    ]);
    assert.deepEqual(await changes.diff(repo, after as string, after as string), []);
    // Taking snapshots staged nothing and changed nothing
    assert.equal(git('status', '--porcelain'), statusChanged);
    assert.notEqual(statusChanged, statusBefore);
    assert.equal(git('diff', '--cached', '--name-only').trim(), 'dirty-before.txt');
  });

  test('undo puts one file back from a snapshot or removes it; keep moves the snapshot for one file only', async () => {
    const base = (await changes.snapshot(repo)) as string;
    write('a.txt', 'changed\n');
    write('sub/b.txt', 'changed too\n');
    write('added.txt', 'new\n');

    assert.equal(await changes.fileAt(repo, base, 'a.txt'), 'one\ntwo\n');
    assert.equal(await changes.fileAt(repo, base, 'added.txt'), undefined);
    assert.equal(await changes.restoreFile(repo, base, 'a.txt'), true);
    assert.equal(read('a.txt'), 'one\ntwo\n');
    assert.equal(await changes.restoreFile(repo, base, path.join(repo, 'added.txt')), true);
    assert.equal(fs.existsSync(path.join(repo, 'added.txt')), false);
    assert.equal(read('sub/b.txt'), 'changed too\n');
    assert.equal(git('diff', '--cached', '--name-only'), '');

    const kept = (await changes.keepFile(repo, base, 'sub/b.txt')) as string;
    write('a.txt', 'changed again\n');
    const now = (await changes.snapshot(repo)) as string;
    assert.deepEqual((await changes.diff(repo, base, now)).map((change) => change.path), ['a.txt', 'sub/b.txt']);
    assert.deepEqual((await changes.diff(repo, kept, now)).map((change) => change.path), ['a.txt']);
  });

  test('a path outside the folder is never restored, kept or read', async () => {
    const outside = path.join(world.dir, 'outside.txt');
    fs.writeFileSync(outside, 'mine\n');
    const base = (await changes.snapshot(repo)) as string;
    assert.equal(await changes.restoreFile(repo, base, outside), false);
    assert.equal(await changes.restoreFile(repo, base, '../outside.txt'), false);
    assert.equal(await changes.keepFile(repo, base, outside), undefined);
    assert.equal(await changes.fileAt(repo, base, outside), undefined);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'mine\n');
    assert.deepEqual(
      [relativeInside('/w/p', '/w/p/a/b.ts'), relativeInside('/w/p', '/w/p2/a.ts'), relativeInside('/w/p', '/w/p/../x'), relativeInside('/w/p', 'a/../b.ts'), relativeInside('/w/p', '/etc/hosts')],
      ['a/b.ts', undefined, undefined, 'b.ts', undefined],
    );
  });

  test('a folder inside a repository is snapshotted by itself; a folder outside git has no snapshot', async () => {
    const sub = path.join(repo, 'sub');
    const before = (await changes.snapshot(sub)) as string;
    write('sub/b.txt', 'b\nmore\n');
    write('a.txt', 'outside the folder\n');
    const after = (await changes.snapshot(sub)) as string;
    assert.deepEqual(await changes.diff(sub, before, after), [{ path: 'b.txt', status: 'modified', added: 1, removed: 0 }]);
    assert.equal(await changes.restoreFile(sub, before, 'b.txt'), true);
    assert.equal(read('sub/b.txt'), 'b\n');
    assert.equal(read('a.txt'), 'outside the folder\n');
    assert.equal(await changes.snapshot(world.dir), undefined);
  });

  test('a turn records the files it changed; a file changed outside the folder is not among them', async () => {
    world.permissions = 'auto';
    const runtime = world.open();
    const outside = path.join(world.dir, 'elsewhere', 'notes.txt');
    const opened = await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: repo });
    assert.equal(opened.ok, true);
    const session = runtime.journal.listSessions()[0];
    assert.match(session.baseTree as string, /^[0-9a-f]{40}$/);
    assert.match(git('for-each-ref', '--format=%(refname)', 'refs/relay'), new RegExp(`^refs/relay/sessions/${session.id}\\n$`));

    runtime.sessions.send(session.id, {
      source: 'user',
      text: script(
        { tool: { id: 'w1', title: 'Write', kind: 'edit' } },
        { write: { path: 'a.txt', text: 'one\ntwo\nthree\n' } },
        { write: { path: 'made.txt', text: 'hello\n' } },
        { write: { path: outside, text: 'not in the workspace\n' } },
        { toolUpdate: { id: 'w1', status: 'completed', locations: [{ path: path.join(repo, 'a.txt') }, { path: outside }] } },
        { say: 'done' },
      ),
    });
    runtime.sessions.send(session.id, { source: 'user', text: 'no edits this time' });
    await runtime.sessions.settled(session.id);

    const [first, second] = runtime.journal.listTurns(session.id);
    const edits = runtime.journal.listItems(session.id).filter((item) => item.kind === 'edits') as Item[];
    assert.deepEqual(
      edits.map((item) => [item.turnId, item.payload.files]),
      [
        [
          first.id,
          [
            { path: 'a.txt', status: 'modified', added: 1, removed: 0 },
            { path: 'made.txt', status: 'added', added: 1, removed: 0 },
          ],
        ],
      ],
    );
    assert.notEqual(first.treeBefore, first.treeAfter);
    assert.equal(second.treeBefore, second.treeAfter);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'not in the workspace\n');
    // The edits row is written before the turn ends, so the chat has it when the turn settles
    const ordinals = runtime.journal.listTurnItems(first.id).map((item) => item.kind);
    assert.equal(ordinals.at(-1), 'edits');
  });

  test('through the API: a chat is opened, pending files are listed, one is undone, one kept, and the draft is saved', async () => {
    // (the order of keeping and changing is told from their times)
    world.ticking = true;
    const runtime = world.open();
    const value = async <T>(response: Promise<{ ok: true; value: T } | { ok: false; error: unknown }>): Promise<T> => {
      const answered = await response;
      assert.equal(answered.ok, true, JSON.stringify(answered));
      return (answered as { ok: true; value: T }).value;
    };
    const session = await value(runtime.request('session.open', { agentName: 'Coder', cwd: repo }));
    await value(runtime.request('session.send', { sessionId: session.id, text: script({ write: { path: 'a.txt', text: 'edited\n' } }, { write: { path: 'new.txt', text: 'n\n' } }, { remove: 'gone.txt' }) }));
    await runtime.sessions.settled(session.id);

    const paths = (files: { path: string }[]) => files.map((file) => file.path);
    const listed = await value(runtime.request('session.changes', { sessionId: session.id }));
    assert.deepEqual([listed.tracked, paths(listed.files)], [true, ['a.txt', 'gone.txt', 'new.txt']]);
    assert.deepEqual(await value(runtime.request('session.fileAtBase', { sessionId: session.id, path: 'a.txt' })), { text: 'one\ntwo\n' });

    assert.deepEqual(paths((await value(runtime.request('session.undo', { sessionId: session.id, path: 'gone.txt' }))).files), ['a.txt', 'new.txt']);
    assert.equal(read('gone.txt'), 'bye\n');
    assert.deepEqual(paths((await value(runtime.request('session.keep', { sessionId: session.id, path: 'a.txt' }))).files), ['new.txt']);
    assert.equal(read('a.txt'), 'edited\n');
    // Not pending, or not in the folder: nothing to undo, and nothing is touched
    for (const target of ['a.txt', 'sub/b.txt', '../ws/new.txt/../../outside.txt', path.join(world.dir, 'relay.db')]) {
      const refused = await runtime.request('session.undo', { sessionId: session.id, path: target });
      assert.deepEqual(refused, { ok: false, error: { code: 'refused', issues: ['that file has no pending change in this session'] } }, target);
    }
    assert.deepEqual(paths((await value(runtime.request('session.keep', { sessionId: session.id }))).files), []);
    assert.deepEqual((await value(runtime.request('session.changes', { sessionId: session.id }))).files, []);

    // A second chat in the same folder: what the first chat changed and kept is not this one's to keep again,
    // and nor is a file Relay or the user wrote there. Only what its own agent changed is.
    const other = await value(runtime.request('session.open', { agentName: 'Coder', cwd: repo }));
    fs.writeFileSync(path.join(repo, 'report.md'), 'written by Relay, not by an agent\n');
    assert.deepEqual((await value(runtime.request('session.changes', { sessionId: other.id }))).files, []);
    assert.deepEqual((await value(runtime.request('session.changes', { sessionId: session.id }))).files, []);
    await value(runtime.request('session.send', { sessionId: other.id, text: script({ write: { path: 'theirs.txt', text: 't\n' } }) }));
    await runtime.sessions.settled(other.id);
    assert.deepEqual(paths((await value(runtime.request('session.changes', { sessionId: other.id }))).files), ['theirs.txt']);
    // ...and the first chat, whose changes were all kept, is not handed the second chat's work
    assert.deepEqual((await value(runtime.request('session.changes', { sessionId: session.id }))).files, []);
    // The first chat's agent changes a file it had kept: that one is its to keep again; the other chat's is still not
    await value(runtime.request('session.send', { sessionId: session.id, text: script({ write: { path: 'a.txt', text: 'edited again\n' } }) }));
    await runtime.sessions.settled(session.id);
    assert.deepEqual(paths((await value(runtime.request('session.changes', { sessionId: session.id }))).files), ['a.txt']);
    assert.deepEqual(paths((await value(runtime.request('session.changes', { sessionId: other.id }))).files), ['theirs.txt']);
    assert.deepEqual(paths((await value(runtime.request('session.keep', { sessionId: other.id }))).files), []);
    assert.deepEqual(paths((await value(runtime.request('session.changes', { sessionId: session.id }))).files), ['a.txt']);
    // The rule itself: differing files, who changed what and when, and when things were last kept
    const file = (name: string) => ({ path: name, status: 'modified' as const, added: 1, removed: 0 });
    assert.deepEqual(ownChanges([file('a'), file('b'), file('c')], [{ path: 'a', at: 5 }, { path: 'b', at: 5 }], {}).map((entry) => entry.path), ['a', 'b']);
    assert.deepEqual(ownChanges([file('a'), file('b')], [{ path: 'a', at: 5 }, { path: 'b', at: 9 }], { all: 7 }).map((entry) => entry.path), ['b']);
    assert.deepEqual(ownChanges([file('a'), file('b')], [{ path: 'a', at: 5 }, { path: 'b', at: 5 }], { files: { a: 6 } }).map((entry) => entry.path), ['b']);

    await value(runtime.request('session.setDraft', { sessionId: session.id, text: 'half a thought' }));
    assert.equal((await value(runtime.request('session.transcript', { sessionId: session.id }))).draft, 'half a thought');
    await value(runtime.request('session.setDraft', { sessionId: session.id, text: '' }));
    assert.equal((await value(runtime.request('session.transcript', { sessionId: session.id }))).draft, '');
    assert.deepEqual(await runtime.request('session.send', { sessionId: 'nope', text: 'x' }), { ok: false, error: { code: 'refused', issues: ['session nope is not running; resume it first'] } });
  });
});
