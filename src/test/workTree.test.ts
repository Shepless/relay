import * as assert from 'assert';
import { EventEmitter } from 'node:events';
import { WorkTree, type WorkNode } from '../team/WorkTree';

/** A WorkTree fed the way TurnRouter (begin / end), TeamHub (hand-off events) and the workflow runner feed it. */
function makeTree() {
  const router = { events: new EventEmitter() };
  const hub = { events: new EventEmitter() };
  const updates = { addListener() { /* none */ }, removeListener() { /* none */ } };
  const sessionManager = { getSession: () => undefined };
  const directory = { entryFor: () => undefined };
  const sources = { chatOf: () => undefined, isSideQuestion: () => false };
  const tree = new WorkTree(sessionManager as any, updates as any, router as any, hub as any, directory as any, sources);
  return { tree, router: router.events, hub: hub.events };
}

const stages = (s1: string, s2: string, s3: string) => ({
  name: 'Design',
  stages: [
    { name: 'Plan', agent: 'Lead', status: s1 as any, rounds: 1 },
    { name: 'Design', agent: 'Lead', status: s2 as any, rounds: 1 },
    { name: 'Review', agent: 'Lead', status: s3 as any, rounds: 1 },
  ],
});

const ids = (n: WorkNode): string[] => [n.sessionId, ...n.children.flatMap(ids)];

suite('Work tree', () => {
  const realNow = Date.now;
  let now = 1_000_000;
  let current: WorkTree | undefined;
  setup(() => { now = 1_000_000; Date.now = () => now; });
  teardown(() => { Date.now = realNow; current?.dispose(); current = undefined; });

  test('a workflow whose first stage ended 30+ minutes ago stays running, with its hand-off', () => {
    const { tree, router, hub } = makeTree();
    current = tree;
    tree.setWorkflow('c1', stages('running', 'todo', 'todo'));
    router.emit('begin', 'c1');
    router.emit('end', 'c1');
    tree.setWorkflow('c1', stages('done', 'done', 'running'));
    now += 60_000;
    router.emit('begin', 'c1');
    hub.emit('handoff-session', { fromSession: 'c1', toSession: 'h1', agent: 'Architect', task: 'Design it', round: 1 });
    now += 31 * 60_000;
    const running = tree.snapshot().running;
    const item = running.find(i => i.root.sessionId === 'c1');
    assert.ok(item, 'c1 is still running');
    assert.deepStrictEqual(ids(item.root), ['c1', 'h1']);
    assert.ok(item.workflow, 'its workflow is still there');
  });

  test('a finished root goes after 30 minutes, with its workflow; not while a child still works', () => {
    const { tree, router, hub } = makeTree();
    current = tree;
    tree.setWorkflow('c2', stages('done', 'done', 'done'));
    router.emit('begin', 'c2');
    hub.emit('handoff-session', { fromSession: 'c2', toSession: 'h2', agent: 'Architect', task: 'x', round: 1 });
    router.emit('end', 'c2');
    now += 31 * 60_000;
    // (h2 never reported back: still working)
    assert.ok(tree.snapshot().running.some(i => i.root.sessionId === 'c2'), 'kept while h2 works');
    hub.emit('handoff-result', { toSession: 'h2', ok: true, status: 'done', files: [] });
    now += 10 * 60_000;
    assert.ok(tree.snapshot().finished.some(i => i.root.sessionId === 'c2'), 'aged from h2\'s end, not c2\'s');
    now += 21 * 60_000;
    const snap = tree.snapshot();
    assert.ok(![...snap.running, ...snap.finished].some(i => i.root.sessionId === 'c2'), 'pruned');
    assert.strictEqual((tree as any).workflows.has('c2'), false, 'its workflow entry went with it');
  });

  test('a workflow whose stages all ran on other agents settles its chat root when it ends', () => {
    const { tree, router } = makeTree();
    current = tree;
    tree.setWorkflow('c3', { ...stages('todo', 'todo', 'todo'), run: 'r1' });
    tree.setWorkflow('c3', { ...stages('running', 'todo', 'todo'), run: 'r1' });
    tree.linkStage('c3', 's1', 'Architect', 'Plan', 1);
    router.emit('begin', 's1');
    router.emit('end', 's1');
    tree.setWorkflow('c3', { ...stages('done', 'done', 'done'), run: 'r1' });
    assert.deepStrictEqual(tree.snapshot().running.map(i => i.root.sessionId), []);
    now += 31 * 60_000;
    const snap = tree.snapshot();
    assert.ok(![...snap.running, ...snap.finished].some(i => i.root.sessionId === 'c3'), 'pruned');
  });

  test('a done root stays running while a later stage waits at a gate', () => {
    const { tree, router } = makeTree();
    current = tree;
    tree.setWorkflow('c4', { ...stages('running', 'todo', 'todo'), run: 'r1' });
    router.emit('begin', 'c4');
    router.emit('end', 'c4');
    tree.setWorkflow('c4', { ...stages('done', 'waiting', 'todo'), run: 'r1' });
    now += 31 * 60_000;
    assert.ok(tree.snapshot().running.some(i => i.root.sessionId === 'c4'));
  });

  test('a new workflow run in a chat drops the earlier turn\'s hand-offs and plan', () => {
    const { tree, router, hub } = makeTree();
    current = tree;
    router.emit('begin', 'c5');
    hub.emit('handoff-session', { fromSession: 'c5', toSession: 'old', agent: 'Coder', task: 'x', round: 1 });
    hub.emit('handoff-result', { toSession: 'old', ok: true, status: 'done', files: [] });
    router.emit('end', 'c5');
    now += 60_000;
    tree.setWorkflow('c5', { ...stages('todo', 'todo', 'todo'), run: 'r1' });
    tree.setWorkflow('c5', { ...stages('running', 'todo', 'todo'), run: 'r1' });
    const item = tree.snapshot().running.find(i => i.root.sessionId === 'c5');
    assert.ok(item);
    assert.deepStrictEqual(item.root.children, []);
    assert.strictEqual(item.root.startedAt, now);
    assert.strictEqual(item.root.endedAt, undefined);
    // (a later update of the same run keeps what the run started)
    tree.linkStage('c5', 's5', 'Architect', 'Plan', 1);
    tree.setWorkflow('c5', { ...stages('running', 'todo', 'todo'), run: 'r1' });
    assert.deepStrictEqual(ids(tree.snapshot().running.find(i => i.root.sessionId === 'c5')!.root), ['c5', 's5']);
  });

  test('a hand-off still working stays when a new turn or a new workflow run begins on its chat', () => {
    const { tree, router, hub } = makeTree();
    current = tree;
    router.emit('begin', 'c6');
    hub.emit('handoff-session', { fromSession: 'c6', toSession: 'bg', agent: 'Coder', task: 'x', round: 1 });
    hub.emit('handoff-session', { fromSession: 'c6', toSession: 'old', agent: 'Tester', task: 'y', round: 1 });
    hub.emit('handoff-result', { toSession: 'old', ok: true, status: 'done', files: [] });
    router.emit('end', 'c6');
    router.emit('begin', 'c6');
    const tree6 = () => ids(tree.snapshot().running.find(i => i.root.sessionId === 'c6')!.root);
    assert.deepStrictEqual(tree6(), ['c6', 'bg'], 'a new turn keeps the working hand-off, drops the finished one');
    router.emit('end', 'c6');
    tree.setWorkflow('c6', { ...stages('running', 'todo', 'todo'), run: 'r1' });
    assert.deepStrictEqual(tree6(), ['c6', 'bg'], 'a new workflow run keeps it too');
  });
  test('run meta: thoroughness, knowledge pills and clipboard artifacts merge per chat, and a new workflow run resets them', () => {
    const { tree, router } = makeTree();
    current = tree;
    router.emit('begin', 'c7');
    tree.setRunMeta('c7', { thoroughness: 'thorough', knowledge: [{ name: 'auth', title: 'Authentication', reason: 'matches src/auth' }] });
    tree.setRunMeta('c7', { artifacts: [{ id: 'review-1', kind: 'review', label: 'Review r1', path: '/tmp/runs/r/review-1.md' }] });
    const item = tree.snapshot().running.find(i => i.root.sessionId === 'c7');
    assert.ok(item);
    assert.strictEqual(item.thoroughness, 'thorough', 'kept when a later update leaves it out');
    assert.deepStrictEqual(item.knowledge, [{ name: 'auth', title: 'Authentication', reason: 'matches src/auth' }]);
    assert.deepStrictEqual(item.artifacts?.map(a => a.id), ['review-1']);
    tree.setRunMeta('c7', { thoroughness: 'fast' });
    assert.strictEqual(tree.snapshot().running[0].thoroughness, 'fast');
    tree.setWorkflow('c7', { ...stages('running', 'todo', 'todo'), run: 'r2' });
    const fresh = tree.snapshot().running.find(i => i.root.sessionId === 'c7');
    assert.strictEqual(fresh?.thoroughness, undefined, 'a fresh run starts without the old meta');
    assert.strictEqual(fresh?.artifacts, undefined);
    tree.setRunMeta('c7', { knowledge: [{ name: 'ui', title: 'UI' }] });
    tree.setRunMeta('c7', undefined);
    assert.strictEqual(tree.snapshot().running[0].knowledge, undefined, 'undefined clears it');
  });

  test('a parallel hand-off\'s lane (owns) reaches its node', () => {
    const { tree, router, hub } = makeTree();
    current = tree;
    router.emit('begin', 'c8');
    hub.emit('handoff-session', { fromSession: 'c8', toSession: 'p1', agent: 'Coder', task: 'API', round: 1, owns: ['src/api', 'src/types'] });
    hub.emit('handoff-session', { fromSession: 'c8', toSession: 'p2', agent: 'Coder#2', task: 'UI', round: 1 });
    const root = tree.snapshot().running.find(i => i.root.sessionId === 'c8')!.root;
    assert.deepStrictEqual(root.children.find(c => c.sessionId === 'p1')?.owns, ['src/api', 'src/types']);
    assert.strictEqual(root.children.find(c => c.sessionId === 'p2')?.owns, undefined, 'no lane: none shown');
  });

  test('review-loop generator and critics nest under the caller by parentSession; round 2 reuses the node', () => {
    const { tree, router } = makeTree();
    current = tree;
    const loop = (round: number) => ({ kind: 'review-loop', parentSession: 'lead', round, turn: 1 });
    router.emit('begin', 'lead', { kind: 'chat', turn: 1 });
    router.emit('begin', 'gen', loop(1));
    let snap = tree.snapshot();
    assert.strictEqual(snap.running.length, 1, 'one piece of work, not three');
    assert.strictEqual(snap.running[0].root.status, 'handing-off');
    router.emit('end', 'gen');
    assert.strictEqual(tree.snapshot().running[0].root.status, 'working', 'back to working once the child ended');
    router.emit('begin', 'crit1', loop(1));
    router.emit('begin', 'crit2', loop(1));
    router.emit('end', 'crit1');
    router.emit('end', 'crit2');
    router.emit('begin', 'gen', loop(2));
    snap = tree.snapshot();
    assert.strictEqual(snap.running.length, 1);
    const root = snap.running[0].root;
    assert.deepStrictEqual(ids(root), ['lead', 'gen', 'crit1', 'crit2'], 'round 2 reuses the generator\'s node');
    assert.deepStrictEqual(root.children.map(c => c.kind), ['review-loop', 'review-loop', 'review-loop']);
  });

  test('consult and sign-off turns nest with their kind; depth two reaches the root', () => {
    const { tree, router } = makeTree();
    current = tree;
    router.emit('begin', 'lead', { kind: 'chat', turn: 1 });
    router.emit('begin', 'sign', { kind: 'signoff', parentSession: 'lead', turn: 2 });
    router.emit('begin', 'arch', { kind: 'consult', parentSession: 'sign', turn: 3 });
    const root = tree.snapshot().running[0].root;
    assert.deepStrictEqual(ids(root), ['lead', 'sign', 'arch']);
    assert.strictEqual(root.children[0].kind, 'signoff');
    assert.strictEqual(root.children[0].children[0].kind, 'consult');
    assert.strictEqual(tree.rootOf('arch'), 'lead');
    assert.deepStrictEqual(tree.sessionsUnder('lead'), ['lead', 'sign', 'arch']);
  });

  test('a session reused by a second parent moves (never listed twice)', () => {
    const { tree, router } = makeTree();
    current = tree;
    router.emit('begin', 'a', { kind: 'chat', turn: 1 });
    router.emit('begin', 'b', { kind: 'chat', turn: 2 });
    router.emit('begin', 'x', { kind: 'review-loop', parentSession: 'a', turn: 3 });
    router.emit('end', 'x');
    router.emit('begin', 'x', { kind: 'consult', parentSession: 'b', turn: 4 });
    const roots = tree.snapshot().running;
    const all = roots.flatMap(i => ids(i.root));
    assert.strictEqual(all.filter(id => id === 'x').length, 1);
    assert.deepStrictEqual(ids(roots.find(i => i.root.sessionId === 'b')!.root), ['b', 'x']);
    assert.deepStrictEqual(ids(roots.find(i => i.root.sessionId === 'a')!.root), ['a']);
  });

  test('self links, cycles and unknown parents are refused', () => {
    const { tree, router, hub } = makeTree();
    current = tree;
    router.emit('begin', 'c', { kind: 'chat', turn: 1 });
    router.emit('begin', 'c', { kind: 'workflow', parentSession: 'c', turn: 2 });
    router.emit('begin', 'h', { kind: 'handoff', parentSession: 'c', turn: 3 });
    // (c would go under its own child)
    router.emit('begin', 'c', { kind: 'handoff', parentSession: 'h', turn: 4 });
    hub.emit('handoff-session', { id: 'z', fromSession: 'h', toSession: 'c', agent: 'Lead', task: 't', round: 1 });
    router.emit('begin', 'o', { kind: 'review-loop', parentSession: 'ghost', turn: 5 });
    const running = tree.snapshot().running;
    assert.deepStrictEqual(ids(running.find(i => i.root.sessionId === 'c')!.root), ['c', 'h']);
    assert.ok(running.some(i => i.root.sessionId === 'o'), 'an unknown parent leaves the node where it is');
    assert.strictEqual(tree.rootOf('h'), 'c');
  });

  test('a hand-off\'s task goes when its session begins other work; a stage\'s label stays', () => {
    const { tree, router, hub } = makeTree();
    current = tree;
    router.emit('begin', 'lead', { kind: 'chat', turn: 1 });
    hub.emit('handoff-session', { id: 'h1', fromSession: 'lead', toSession: 'cod', agent: 'Coder', task: 'Build it', round: 1, owns: ['src/a'] });
    router.emit('begin', 'cod', { kind: 'handoff', parentSession: 'lead', handoff: 'h1', turn: 2 });
    const child = () => tree.snapshot().running[0].root.children[0];
    assert.deepStrictEqual([child().task, child().owns], ['Build it', ['src/a']], 'its own hand-off keeps the label');
    router.emit('end', 'cod');
    router.emit('begin', 'cod', { kind: 'review-loop', parentSession: 'lead', turn: 3 });
    assert.deepStrictEqual([child().task, child().owns, child().kind], [undefined, undefined, 'review-loop']);
    tree.linkStage('lead', 'st', 'Architect', 'Design', 1);
    router.emit('begin', 'st', { kind: 'workflow', parentSession: 'lead', turn: 4 });
    assert.strictEqual(tree.snapshot().running[0].root.children.find(c => c.sessionId === 'st')?.task, 'Design');
  });

  test('a parent stays handing-off while a sibling waits on a permission or hands off further', () => {
    const { tree, router } = makeTree();
    current = tree;
    const loop = { kind: 'review-loop', parentSession: 'lead', round: 1, turn: 1 };
    router.emit('begin', 'lead', { kind: 'chat', turn: 1 });
    router.emit('begin', 'c1', loop);
    router.emit('begin', 'c2', loop);
    router.emit('begin', 'c3', loop);
    router.emit('permission', 'c2', 'Edit a.ts');
    router.emit('begin', 'deep', { kind: 'handoff', parentSession: 'c3', turn: 2 });
    router.emit('end', 'c1');
    const root = () => tree.snapshot().running[0].root;
    assert.strictEqual(root().status, 'handing-off', 'c2 waits and c3 hands off: still out');
    router.emit('end', 'deep');
    router.emit('end', 'c3');
    router.emit('permission-done', 'c2');
    router.emit('end', 'c2');
    assert.strictEqual(root().status, 'working', 'back once every child stopped');
  });

  test('a later round shows its number and is timed from its own start', () => {
    const { tree, router, hub } = makeTree();
    current = tree;
    router.emit('begin', 'lead', { kind: 'chat', turn: 1 });
    router.emit('begin', 'gen', { kind: 'review-loop', parentSession: 'lead', round: 1, turn: 2 });
    router.emit('end', 'gen');
    now += 90_000;
    router.emit('begin', 'gen', { kind: 'review-loop', parentSession: 'lead', round: 2, turn: 3 });
    let gen = tree.snapshot().running[0].root.children[0];
    assert.deepStrictEqual([gen.round, gen.startedAt, gen.endedAt], [2, now, undefined]);
    now += 10_000;
    router.emit('end', 'gen');
    router.emit('begin', 'gen', { kind: 'nudge', parentSession: 'lead', round: 2, turn: 4 });
    gen = tree.snapshot().running[0].root.children[0];
    assert.strictEqual(gen.startedAt, now - 10_000, 'a nudge continues the round');
    // (a hand-off's round goes with its label when the session begins other work)
    hub.emit('handoff-session', { id: 'h1', fromSession: 'lead', toSession: 'cod', agent: 'Coder', task: 'x', round: 3 });
    router.emit('begin', 'cod', { kind: 'handoff', parentSession: 'lead', handoff: 'h1', round: 3, turn: 5 });
    router.emit('end', 'cod');
    router.emit('begin', 'cod', { kind: 'consult', parentSession: 'lead', turn: 6 });
    assert.strictEqual(tree.snapshot().running[0].root.children.find(c => c.sessionId === 'cod')?.round, undefined);
  });

  test('begin without a trace changes nothing (no parent link)', () => {
    const { tree, router } = makeTree();
    current = tree;
    router.emit('begin', 'p');
    router.emit('begin', 'q');
    assert.strictEqual(tree.snapshot().running.length, 2);
  });
});
