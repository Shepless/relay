import { seedPrimaryLead } from '../_helpers/views';
import type { SessionId } from '@relay-v3/contract';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { addOrigin, colleaguePush, sh, tempRepo, testWorktrees } from '../_helpers/git';
import { PipelineCoordinator, type CoordinatorOptions } from '../../src/pipeline/coordinator';
import { idleMergeQueue, testProject, workflow } from '../_helpers/pipeline';
import type { Snapshots } from '../../src/views/session';
import { BlobStore } from '@relay-v3/storage';
import { ChatQueue } from '../../src/views/chat-queue';
import { ChatWrites } from '../../src/views/chat-writes';
import { ExternalLinksStore, insertWorkLink, RoadmapStore, writeSetup } from '@relay-v3/storage';
import { conversationListener } from '../../src/pipeline/mail';
import { externalLinkId } from '../../src/external/link-id';
import { WorkStarter } from '../../src/sources/start';
import { worktreeHandlers, worktreesSource } from '../../src/worktree-sessions/handlers';
import { WorktreeSessionService } from '../../src/worktree-sessions/service';

let repo: ReturnType<typeof tempRepo>;
beforeEach(() => (repo = tempRepo()));
afterEach(() => repo.cleanup());

const SESSION = 'a0000000-0000-4000-8000-000000000001' as SessionId;

async function setup(localFiles?: string[], stopped: unknown[] = [], workflows = [workflow('quick'), workflow('feature')]) {
  const conn = testProject();
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, title, state, created_at, updated_at) VALUES ('${SESSION}', 'Pair', 'claude', 'Fix the header', 'open', 1, 1)`);
  if (localFiles) conn.transaction(() => writeSetup(conn, { localFiles }));
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  // Quota with no subscription: a pump holds what it starts (no model can run), which shows the pump ran.
  const pipeline = new PipelineCoordinator({
    conn, worktrees, now: () => 5, mergeQueue: idleMergeQueue(),
    snapshots: () => ({ workflows: { workflows, catalog: [] }, quota: { subscriptions: [] } }) as unknown as Snapshots,
  } as unknown as CoordinatorOptions);
  const ran: string[] = [];
  const woken: string[] = [];
  const blobs = new BlobStore(join(repo.root, 'blobs'));
  const writes = new ChatWrites(conn, new ChatQueue(conn, blobs, () => 5), () => 5);
  const service = new WorktreeSessionService(conn, worktrees, pipeline, async (command) => void stopped.push(command), { writes, run: (id) => void ran.push(id), wake: (id) => void woken.push(id) });
  const worktree = await service.start(SESSION);
  return { conn, service, worktree, worktrees, ran, woken, writes, edit: (name = 'work.txt') => writeFileSync(join(worktree.path, name), 'x') };
}

const turn = (conn: ReturnType<typeof testProject>, state: string): void =>
  void conn.db.exec(`INSERT INTO turns (session_id, ordinal, source, state, created_at) VALUES ('${SESSION}', 1, 'owner', '${state}', 1)`);

test('hand-off refuses a running reply, an open question, nothing changed, the wrong branch and a copied secret, loose, staged or committed', async () => {
  const { conn, service, worktree, edit } = await setup(['.env']);
  await expect(service.handOff(SESSION)).rejects.toThrow(/Nothing has changed/);
  edit();
  for (const state of ['running', 'queued']) {
    turn(conn, state);
    await expect(service.handOff(SESSION)).rejects.toThrow(/reply is running or waiting/);
    conn.db.exec('DELETE FROM turns');
  }
  conn.db.exec(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at) VALUES ('${SESSION}', 'q1', 1, 'question', '{"state":"open"}', 1, 1)`);
  await expect(service.handOff(SESSION)).rejects.toThrow(/question .* waiting/);
  conn.db.exec('DELETE FROM items');
  writeFileSync(join(worktree.path, '.env'), 'SECRET=1');
  await expect(service.handOff(SESSION)).rejects.toThrow(/\.env was copied .* commit it/);
  sh(worktree.path, 'add', '.env');
  await expect(service.handOff(SESSION)).rejects.toThrow(/\.env was copied .* commit it/);
  sh(worktree.path, 'commit', '--quiet', '-m', 'oops');
  await expect(service.handOff(SESSION)).rejects.toThrow(/\.env was copied .* commit it/);
  sh(worktree.path, 'reset', '--quiet', '--hard', 'HEAD~1');
  edit();
  sh(worktree.path, 'checkout', '--quiet', '--detach');
  await expect(service.handOff(SESSION)).rejects.toThrow(/detached/);
  sh(worktree.path, 'checkout', '--quiet', '-b', 'other');
  await expect(service.handOff(SESSION)).rejects.toThrow(/on branch other/);
  expect(conn.prepare('SELECT count(*) AS n FROM slices WHERE milestone_id IS NULL').get()).toEqual({ n: 0 });
});

test.each([
  ['by default, a reviewed', undefined, 'feature'],
  ['in quick mode, a quick', 'quick' as const, 'quick'],
])('handing off a standalone workspace queues %s task', async (_, mode, slug) => {
  const { conn, service, edit } = await setup();
  edit();
  const { sliceId } = await service.handOff(SESSION, mode === undefined ? {} : { mode });
  expect(conn.prepare('SELECT workflow_slug AS slug FROM slices WHERE id = ?').get(sliceId)).toEqual({ slug });
});

test('a standalone hand-off is refused, with nothing queued, when its workflow cannot merge', async () => {
  const { conn, service, edit } = await setup(undefined, [], [workflow('feature', {}, { merge: { enabled: false } })]);
  edit();
  await expect(service.handOff(SESSION)).rejects.toThrow('The "feature" workflow cannot merge this work');
  expect(conn.prepare('SELECT count(*) AS n FROM slices').get()).toEqual({ n: 0 });
});

test('handing off a workspace started from a planned slice keeps that slice\'s own workflow, whatever the mode', async () => {
  const { conn, service } = await setup();
  const roadmap = new RoadmapStore(conn, () => 5);
  roadmap.createQuickTask({ id: 'planned', title: 'Planned', intent: 'Planned work', workflow: 'docs' });
  const other = 'a0000000-0000-4000-8000-000000000002' as SessionId;
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, title, state, created_at, updated_at) VALUES ('${other}', 'Pair', 'claude', 'Planned', 'open', 1, 1)`);
  writeFileSync(join((await service.start(other, { sliceId: 'planned' })).path, 'work.txt'), 'x');
  await expect(service.handOff(other, { mode: 'quick' })).resolves.toMatchObject({ sliceId: 'planned' });
  expect(conn.prepare('SELECT workflow_slug AS slug, state FROM slices WHERE id = ?').get('planned')).toEqual({ slug: 'docs', state: 'queued' });
});

test('hand-off refuses an unfinished merge', async () => {
  const { service, worktree, edit } = await setup();
  edit();
  const head = sh(worktree.path, 'rev-parse', 'HEAD');
  writeFileSync(resolve(worktree.path, sh(worktree.path, 'rev-parse', '--git-path', 'MERGE_HEAD')), `${head}\n`);
  await expect(service.handOff(SESSION)).rejects.toThrow(/unfinished merge/);
});

test('hand-off commits, queues and locks in one step, and a repeat after a lost answer reports the same slice', async () => {
  const stopped: unknown[] = [];
  const { conn, service, worktree, edit } = await setup(['.env'], stopped);
  writeFileSync(join(worktree.path, '.gitignore'), '.env\n');
  writeFileSync(join(worktree.path, '.env'), 'SECRET=1');
  edit();
  const made = await service.handOff(SESSION);
  expect(made.alreadyHandedOff).toBe(false);
  expect(stopped).toEqual([{ action: 'stop', sessionId: SESSION }]);
  expect(sh(worktree.path, 'status', '--porcelain')).toBe('');
  expect(sh(worktree.path, 'ls-files')).not.toContain('.env');
  // Pumped straight away: with no model to run it, the start holds it rather than leaving it waiting unseen.
  expect(conn.prepare('SELECT state, queued_seq AS seq, hold_code IS NOT NULL AS held FROM slices WHERE id = ?').get(made.sliceId)).toEqual({ state: 'queued', seq: 1, held: 1 });
  expect(conn.prepare('SELECT slice_id AS sliceId, handed_off_at AS at FROM worktree_sessions').get()).toEqual({ sliceId: made.sliceId, at: 5 });
  await expect(service.handOff(SESSION)).resolves.toEqual({ sliceId: made.sliceId, alreadyHandedOff: true });
  await expect(service.discard(SESSION)).rejects.toThrow(/handed off/);
  conn.prepare('DELETE FROM slices WHERE id = ?').run(made.sliceId);
  await expect(service.handOff(SESSION)).rejects.toThrow(/slice has since been deleted/);
});

test('a discard that lands while the commit runs wins, and no slice is queued', async () => {
  const { conn, service, worktrees, edit } = await setup();
  edit();
  const commit = worktrees.commitPending.bind(worktrees);
  worktrees.commitPending = async (...args) => {
    await commit(...args);
    conn.db.exec('UPDATE worktree_sessions SET discarded_at = 9');
  };
  await expect(service.handOff(SESSION)).rejects.toThrow(/discarded/);
  expect(conn.prepare('SELECT count(*) AS n FROM slices WHERE milestone_id IS NULL').get()).toEqual({ n: 0 });
});

test('a crash after the commit but before the queueing is finished by a retry without a second commit', async () => {
  const { conn, service, worktree, edit } = await setup();
  edit();
  sh(worktree.path, 'add', '-A');
  sh(worktree.path, 'commit', '--quiet', '-m', 'work');
  const tip = sh(worktree.path, 'rev-parse', 'HEAD');
  const made = await service.handOff(SESSION);
  expect(sh(worktree.path, 'rev-parse', 'HEAD')).toBe(tip);
  expect(conn.prepare('SELECT state FROM slices WHERE id = ?').get(made.sliceId)).toEqual({ state: 'queued' });
});

test('a new pairing workspace is named for its milestone or readable title, is listed under that branch, and hands off from it; a legacy pair/<id> one still does', async () => {
  const { conn, service, worktrees } = await setup();
  const roadmap = new RoadmapStore(conn, () => 5);
  roadmap.addMilestonePlan({ id: 'm-1', title: 'Billing overhaul', ...roadmap.nextMilestone() }, []);
  const code = (conn.prepare("SELECT code FROM milestones WHERE id = 'm-1'").get() as { code: string }).code;
  const add = (id: string, title: string): string => (conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, title, state, created_at, updated_at) VALUES ('${id}', 'Pair', 'claude', '${title}', 'open', 1, 1)`), id);
  const linked = await service.start(add('a0000000-0000-4000-8000-000000000002', 'Tidy invoices'), { milestoneId: 'm-1' });
  expect(linked.branch).toMatch(new RegExp(`^${code.toLowerCase()}/.*tidy-invoices`, 'i'));
  // A ticket link is written in the registration's transaction (as `WorkStarter.startPair` does), yet still names the branch.
  const ticketId = add('a0000000-0000-4000-8000-000000000004', 'Fix login');
  const ticket = await service.start(ticketId, {}, () => insertWorkLink(conn, { source: 'jira', namespace: 'ENG', remoteId: 'ENG-142', id: 'wl-142', requestId: 'r-142', requestDigest: 'd', kind: 'pair', owner: { sessionId: ticketId } }, 5));
  expect(ticket.branch).toMatch(/^ENG-142\/.*fix-login/i);
  const legacyId = add('a0000000-0000-4000-8000-000000000003', 'Old style') as SessionId;
  const legacy = await worktrees.createPair(legacyId);
  expect(legacy.branch).toBe(`pair/${legacyId}`);
  writeFileSync(join(legacy.path, 'a.txt'), 'x');
  await expect(service.handOff(legacyId)).resolves.toMatchObject({ alreadyHandedOff: false });
  writeFileSync(join(ticket.path, 'c.txt'), 'x');
  await expect(service.handOff(ticketId as SessionId)).resolves.toMatchObject({ alreadyHandedOff: false });
  writeFileSync(join(linked.path, 'b.txt'), 'x');
  sh(linked.path, 'checkout', '--quiet', '-b', 'elsewhere');
  await expect(service.handOff('a0000000-0000-4000-8000-000000000002' as SessionId)).rejects.toThrow(`not its own branch ${linked.branch}`);
  const { workspaces } = worktreesSource(conn).load();
  expect(workspaces.map((w) => [w.sessionId, w.branch]).sort()).toEqual([[legacyId, `pair/${legacyId}`], [SESSION, 'pair/fix-the-header'], ['a0000000-0000-4000-8000-000000000002', linked.branch], [ticketId, ticket.branch]].sort());
});

test('discard refuses during a reply, removes the workspace, and can be repeated', async () => {
  const stopped: unknown[] = [];
  const { conn, service } = await setup(undefined, stopped);
  turn(conn, 'running');
  await expect(service.discard(SESSION)).rejects.toThrow(/reply is still running/);
  expect(stopped).toEqual([]);
  conn.db.exec('DELETE FROM turns');
  await service.discard(SESSION);
  expect(stopped).toEqual([{ action: 'stop', sessionId: SESSION }]);
  await service.discard(SESSION);
  expect(conn.prepare('SELECT discarded_at AS at FROM worktree_sessions').get()).toEqual({ at: 1 });
  expect(() => sh(repo.repo, 'rev-parse', '--verify', 'refs/heads/pair/fix-the-header')).toThrow();
  await expect(service.handOff(SESSION)).rejects.toThrow(/discarded/);
});

test('the one workspace procedure and its view list, diff live, start, hand off and discard, and each write announces the row the view re-reads', async ({ onTestFinished }) => {
  const LEAD = 'a0000000-0000-4000-8000-000000000003';
  const { conn, service, worktrees, edit } = await setup();
  onTestFinished(() => conn.db.close());
  seedPrimaryLead(conn, LEAD, { title: 'Plan', state: 'open' });
  const { 'git.workspace': act } = worktreeHandlers(conn, service, { conn, repoDir: repo.repo, worktrees, signal: new AbortController().signal });
  const view = worktreesSource(conn);
  const working = { sessionId: SESSION, title: 'Fix the header', state: 'working', branch: 'pair/fix-the-header', milestoneId: null, sliceId: null, createdAt: expect.any(Number), handedOffAt: null, lockedForLeadAt: null, discardedAt: null, unread: false };
  let current = view.load();
  expect(current).toEqual({ workspaces: [working] });
  // A change to a conversation the view does not list leaves it alone.
  expect(view.update(current, new Map([['sessions', new Set(['b0000000-0000-4000-8000-00000000000b'])]]))).toBe(current);
  // A recorded reply reads unread, and reading it clears that.
  for (const [column, unread] of [['last_notify_ordinal', true], ['last_read_ordinal', false]] as const) {
    conn.db.exec(`UPDATE sessions SET ${column} = 2 WHERE id = '${SESSION}'`);
    current = view.update(current, new Map([['sessions', new Set([SESSION])]]));
    expect(current).toEqual({ workspaces: [{ ...working, unread }] });
  }
  const announced: [string, string | number][] = [];
  conn.onChange(({ table, entityId }) => void announced.push([table, entityId]));
  // Each write announces its row, and feeding the view only what was announced shows the new state.
  const refresh = async (input: Parameters<typeof act>[0], sessionId: string, state: string) => {
    announced.length = 0;
    const answer = await act(input);
    const rows = new Set(announced.filter(([table]) => table === 'worktree_sessions').map(([, id]) => id));
    expect(rows.has(sessionId)).toBe(true);
    const changes = new Map<string, Set<string | number>>();
    for (const [table, id] of announced) changes.set(table, (changes.get(table) ?? new Set()).add(id));
    current = view.update(current, changes);
    expect(current.workspaces.find((each) => each.sessionId === sessionId)?.state).toBe(state);
    return answer;
  };
  const OTHER = 'a0000000-0000-4000-8000-000000000002';
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, title, state, created_at, updated_at) VALUES ('${OTHER}', 'Pair', 'claude', 'Try a layout', 'open', 1, 1)`);
  await refresh({ op: 'start', sessionId: OTHER as SessionId }, OTHER, 'working');
  // Lead's own chat is never made a pairing conversation (it would change its tool scope for good).
  await expect(act({ op: 'start', sessionId: LEAD as SessionId })).rejects.toThrow(/Lead chat/);
  expect(conn.prepare('SELECT count(*) AS n FROM worktree_sessions WHERE session_id = ?').get(LEAD)).toEqual({ n: 0 });
  // a loose, untracked file is in the live diff before anything is committed
  edit('new.txt');
  const diff = await act({ op: 'diff', sessionId: SESSION });
  expect(diff).toMatchObject({ op: 'diff', diff: { source: 'worktree', files: [{ path: 'new.txt', status: 'added' }] } });
  const handed = await refresh({ op: 'handOff', sessionId: SESSION, title: 'Header fix' }, SESSION, 'handed_off');
  expect(handed).toMatchObject({ op: 'handOff', alreadyHandedOff: false });
  expect(await act({ op: 'list' })).toMatchObject({ workspaces: [{ sessionId: OTHER, state: 'working' }, { sessionId: SESSION, state: 'handed_off', sliceId: (handed as { sliceId: string }).sliceId }] });
  await refresh({ op: 'discard', sessionId: OTHER as SessionId }, OTHER, 'discarded');
  await expect(act({ op: 'discard', sessionId: SESSION })).rejects.toThrow(/handed off/);
});

test('a backlog start reserves its link before git, a restart finishes it once on its base commit, and both links move to the slice at hand-off and outlive the chat', async () => {
  const { conn, service, worktrees } = await setup();
  const other = 'a0000000-0000-4000-8000-000000000002';
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, title, state, created_at, updated_at) VALUES ('${other}', 'Pair', 'claude', 'From a ticket', 'open', 1, 1)`);
  const starter = new WorkStarter(conn, {} as never, () => null, () => 5, service);
  // A pull request's fix: paired on the PR's head (a commit off main), its GitHub link written with the reservation.
  const baseCommit = sh(repo.repo, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'pr head');
  // A teammate's commit on origin's main never replaces an explicit base, but is where a plain pairing starts.
  const theirs = colleaguePush(repo.root, repo.repo, addOrigin(repo.root, repo.repo), 'main', false);
  const roadmap = new RoadmapStore(conn, () => 5);
  roadmap.addMilestonePlan({ id: 'm-pr', title: 'Milestone PR', ...roadmap.nextMilestone() }, []);
  conn.db.exec("UPDATE milestones SET pr_number = 7 WHERE id = 'm-pr'");
  const githubLink = externalLinkId('p1');
  const alsoInTx = (): void => new ExternalLinksStore(conn, () => 5).insertInTx({
    id: githubLink, provider: 'github', scopeId: 'o/r', kind: 'pr_fix', remoteId: 'pr:7:github_ci', externalKey: '#7', url: '', titleCache: 'PR', recordPath: 'reports/external_x.md', prNumber: 7, prBranch: 'fix', prHeadSha: baseCommit,
  });
  const request = { key: { source: 'relay-local', namespace: '', remoteId: 'item-1' }, requestId: 'p1', sessionId: other, baseCommit, alsoInTx };
  const links = (): unknown[] => conn.prepare('SELECT slice_id AS sliceId, session_id AS sessionId FROM work_links').all();

  vi.spyOn(worktrees as unknown as { makeBuild: () => Promise<never> }, 'makeBuild').mockRejectedValueOnce(new Error('git down'));
  await expect(starter.startPair(request)).rejects.toThrow('git down');
  expect(links()).toEqual([{ sliceId: null, sessionId: other }]);
  await expect(starter.startPair({ ...request, requestId: 'p2' })).rejects.toThrow('already linked');

  const resumed = await starter.startPair(request);
  expect(resumed.repeated).toBe(true);
  expect(sh(service.liveWorkspace(other).path, 'rev-parse', 'HEAD')).toBe(baseCommit);
  const plain = 'a0000000-0000-4000-8000-000000000004' as SessionId;
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, title, state, created_at, updated_at) VALUES ('${plain}', 'Pair', 'claude', 'Plain', 'open', 1, 1)`);
  expect(sh((await service.start(plain)).path, 'rev-parse', 'HEAD')).toBe(theirs);
  expect(sh(repo.repo, 'rev-parse', 'main')).toBe(theirs);
  const view = worktreesSource(conn);
  const ticketOf = (listing: ReturnType<typeof view.load>) => listing.workspaces.find((each) => each.sessionId === other)?.ticket;
  const listed = view.load();
  expect(ticketOf(listed)).toEqual(request.key);
  expect(listed.workspaces.find((each) => each.sessionId === SESSION)).not.toHaveProperty('ticket');
  expect((await starter.startPair(request)).link.id).toBe(resumed.link.id);
  await expect(starter.startPair({ ...request, requestId: 'p3' })).rejects.toThrow('already has a pairing workspace');
  expect(links()).toHaveLength(1);
  await expect(starter.startPair({ ...request, key: { ...request.key, remoteId: 'item-2' } })).rejects.toThrow('already used for different work');

  writeFileSync(join(service.liveWorkspace(other).path, 'work.txt'), 'x');
  const { sliceId } = await service.handOff(other);
  expect(links()).toEqual([{ sliceId, sessionId: null }]);
  expect(new ExternalLinksStore(conn, () => 5).get(githubLink)).toMatchObject({ sliceId, milestoneId: 'm-pr' });
  expect(conn.prepare('SELECT path FROM record_attachments WHERE slice_id = ?').all(sliceId)).toEqual([{ path: 'reports/external_x.md' }]);
  // handed off, the workspace keeps the item through its slice's link
  expect(ticketOf(view.update(listed, new Map([['work_links', new Set([resumed.link.id])]])))).toEqual(request.key);
  await expect(starter.startPair(request)).rejects.toThrow('already handed off');
  conn.prepare('DELETE FROM sessions WHERE id = ?').run(other);
  expect(links()).toEqual([{ sliceId, sessionId: null }]);
});

const queued = (conn: ReturnType<typeof testProject>, sessionId: string): string[] =>
  conn.prepare("SELECT i.payload_json ->> 'text' AS text FROM turns AS t JOIN items AS i ON i.turn_id = t.id WHERE t.session_id = ? AND t.state = 'queued' ORDER BY t.ordinal")
    .all(sessionId).map((row) => String(row.text));

test('starting with no conversation makes a titled prototype chat on its own branch with its prompt queued, or nothing at all', async () => {
  const { conn, service, worktrees, ran } = await setup();
  const { 'git.workspace': act } = worktreeHandlers(conn, service, { conn, repoDir: repo.repo, worktrees, signal: new AbortController().signal });
  const made = await act({ op: 'start', title: 'Map view', prompt: 'Draw the map' });
  if (made.op !== 'start') throw new Error('not started');
  expect(made.branch).toBe('pair/map-view');
  expect(sh(made.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('pair/map-view');
  expect(conn.prepare('SELECT agent_name AS agent, title FROM sessions WHERE id = ?').get(made.sessionId)).toEqual({ agent: 'Coder', title: 'Map view' });
  expect(queued(conn, made.sessionId)).toEqual(['Draw the map']);
  expect(ran).toEqual([made.sessionId]);
  const untitled = await act({ op: 'start', prompt: '\nFix the footer\nand the header' });
  expect(untitled).toMatchObject({ branch: 'pair/fix-the-footer' });

  await expect(act({ op: 'start', sessionId: SESSION, title: 'Again' })).rejects.toThrow(/starts a new prototype/);
  const count = () => conn.prepare('SELECT (SELECT count(*) FROM sessions) AS chats, (SELECT count(*) FROM worktree_sessions) AS spaces').get();
  const before = count();
  vi.spyOn(worktrees as unknown as { makeBuild: () => Promise<never> }, 'makeBuild').mockRejectedValueOnce(new Error('git down'));
  await expect(act({ op: 'start', title: 'Doomed', prompt: 'x' })).rejects.toThrow('git down');
  expect(count()).toEqual(before);
});

test('handing a prototype to Lead locks it and tells Lead once, until it is unlocked', async () => {
  const LEAD = 'a0000000-0000-4000-8000-000000000003';
  const { conn, service, writes, worktrees, ran, woken, edit } = await setup();
  seedPrimaryLead(conn, LEAD, { title: 'Lead', state: 'open' });
  edit('new.txt');
  turn(conn, 'running');
  await expect(service.handToLead(SESSION)).rejects.toThrow(/reply is running/);
  conn.db.exec('DELETE FROM turns');
  const { lockedAt } = await service.handToLead(SESSION, 'Check the spacing');
  await expect(service.handToLead(SESSION)).resolves.toEqual({ lockedAt });
  const [told, ...more] = queued(conn, LEAD);
  expect(more).toEqual([]);
  for (const part of ['"Fix the header"', 'Branch: pair/fix-the-header', 'Changed files: 1 (new.txt)', 'Note: Check the spacing', `Session: ${SESSION}`]) expect(told).toContain(part);
  expect(ran).toEqual([LEAD]);
  expect(worktreesSource(conn).load().workspaces).toMatchObject([{ state: 'handed_to_lead', lockedForLeadAt: lockedAt }]);
  const send = () => writes.send({ kind: 'message', sessionId: SESSION, text: 'more' });
  expect(send).toThrow(/Unlock/);
  // A reminder or workflow outcome that lands meanwhile is kept for the chat, which the unlock wakes.
  expect(conversationListener(conn).revision(SESSION)).not.toBeNull();
  expect(woken).toEqual([]);

  service.unlock(SESSION);
  expect(woken).toEqual([SESSION]);
  service.unlock(SESSION);
  expect(send).not.toThrow();
  expect(worktreesSource(conn).load().workspaces).toMatchObject([{ state: 'working', lockedForLeadAt: null }]);

  // Lead acts on a locked one: hand-off works, and a finished prototype can be neither unlocked nor handed over again.
  conn.db.exec('DELETE FROM turns WHERE state = \'queued\'');
  await service.handToLead(SESSION);
  await expect(service.handOff(SESSION)).resolves.toMatchObject({ alreadyHandedOff: false });
  expect(() => service.unlock(SESSION)).toThrow(/handed off/);
  await expect(service.handToLead(SESSION)).rejects.toThrow(/handed off/);
  const other = await service.startPrototype({ title: 'Throwaway' });
  await service.handToLead(other.sessionId);
  await service.discard(other.sessionId);
  expect(() => service.unlock(other.sessionId)).toThrow(/discarded/);
  expect(worktrees.live('build', 'ready').some((each) => each.id === `pair-${other.sessionId}`)).toBe(false);
});
