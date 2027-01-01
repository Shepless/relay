import { BlobStore, openProjectDatabase } from '@relay-v3/storage';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { CAPTURED, mockRunner } from '../acp/fixture';
import { sessionRuntimeRoot } from '../acp/runtime-dir';
import * as dialects from '../dialects/registry';
import { knownWindow } from '../pipeline/assembled.fixture';
import { testProject } from '../pipeline/fixture';
import { host, OPUS, subscription } from '../routing/fixture';
import { reviewChunks, windowOf } from './reviewer';

type Options = Parameters<typeof reviewChunks<string>>[0];
type Journal = Options['journal'];
type Checkpoint = ReturnType<Journal['read']>;
type Range = Extract<Awaited<ReturnType<Journal['next']>>, { prompt: string }>;
const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

// Same adapter capture as the isolated session rehearsal. Production has no approved dialect yet.
const agentInfo = { name: '@agentclientprotocol/claude-agent-acp', title: 'Claude Agent', version: '0.113.0' };
function setup(count = 1, split = false) {
  const projectDir = mkdtempSync(join(tmpdir(), 'reviewer-'));
  const path = join(projectDir, 'project.db');
  const conn = testProject(path);
  let db = conn.db;
  cleanups.push(() => { db.close(); rmSync(projectDir, { recursive: true, force: true }); });
  const ranges = Array.from({ length: count }, (_, i) => ({
    areaId: String(split ? 0 : i), rangeId: String(i), prompt: 'check ' + i, evidenceDigest: 'rules-v1',
  }));
  db.exec('CREATE TABLE checkpoint (value TEXT); CREATE TABLE verified (digest TEXT PRIMARY KEY, result TEXT)');
  const initial: Checkpoint = {
    checkedAreas: 0, totalAreas: split ? 1 : count, remainingChunks: count, paused: null, interval: null, attempt: null,
  };
  db.prepare('INSERT INTO checkpoint VALUES (?)').run(JSON.stringify(initial));
  const read = (): Checkpoint => JSON.parse((db.prepare('SELECT value FROM checkpoint').get() as { value: string }).value);
  const save = (patch: Partial<Checkpoint>) => db.prepare('UPDATE checkpoint SET value = ?').run(JSON.stringify({ ...read(), ...patch }));
  const journal: Journal = {
    read,
    begin: interval => save({ interval }),
    next: () => ranges[count - read().remainingChunks] ?? null,
    blocked: digest => {
      const { attempt } = read();
      return attempt?.digest === digest ? attempt : null;
    },
    verified: (_, digest) => (db.prepare('SELECT result FROM verified WHERE digest = ?').get(digest) as { result: string } | undefined)?.result ?? null,
    reserve: (attempt, interval) => save({ attempt, interval }),
    accept: (_, digest, result, interval) => {
      db.prepare('INSERT OR IGNORE INTO verified VALUES (?, ?)').run(digest, result);
      const remainingChunks = read().remainingChunks - 1;
      save({ remainingChunks, checkedAreas: split ? Number(!remainingChunks) : count - remainingChunks, interval, attempt: null });
    },
    pause: paused => save({ paused }),
  };
  const availability = host([OPUS]);
  const subscriptions = availability.subscriptions.map(s => ({ ...s, launch: { ...s.launch, command: 'claude-agent-acp' } }));
  const snapshots = { workflows: availability, quota: { subscriptions }, config: { settings: { leadDefault: OPUS, architectureModel: OPUS } } };
  const approve = () => {
    vi.spyOn(dialects, 'dialectFor').mockReturnValue({
      ...dialects.dialectFor('claude'),
      isolatedNoTools: {
        command: 'claude-agent-acp', agentName: agentInfo.name, version: agentInfo.version, authKeys: [],
        meta: { disableBuiltInTools: true },
      },
    });
    knownWindow(conn);
  };
  const stop = new AbortController();
  const pause = new AbortController();
  const directories = new Set<string>();
  const attempts: Checkpoint['attempt'][] = [];
  let launches = 0;
  let leases = 0;
  let time = 10;
  const traffic = { reply: (text: string) => text, kind: 'success', onPrompt: () => {}, heartbeat: () => {} };
  const options: Options = {
    projectDir, conn, blobs: new BlobStore(join(projectDir, 'blobs')), journal, snapshots: () => snapshots,
    now: () => time, pause: pause.signal, stop: stop.signal,
    verify: (range: Range, answer) => answer.trim() === range.prompt ? answer : null,
    strictLease: async work => {
      leases++;
      try { return await work({ leaseId: 'local', waitMs: 0, budget: undefined, lost: new AbortController().signal }); }
      finally { leases--; }
    },
    spawn: (_command, _args, cwd, _env, _budget, _containment, isolation) => {
      launches++;
      directories.add(cwd);
      const runner = mockRunner(12345, {
        notification: () => undefined,
        request(method, params) {
          if (method === 'initialize') return { agentInfo };
          if (method === 'session/new') return { sessionId: 'private-thread', configOptions: [{ id: 'model', category: 'model' }] };
          if (method !== 'session/prompt') return {};
          attempts.push(read().attempt);
          traffic.heartbeat = () => runner.peer.notify('session/update', { sessionId: 'private-thread', update: CAPTURED.claude.usageUpdate });
          traffic.onPrompt();
          if (traffic.kind === 'hang') return new Promise<never>(() => {});
          if (traffic.kind === 'stderr') isolation!.stderrBytes(2 ** 21);
          const prompt = (params as { prompt: [{ text: string }] }).prompt[0].text;
          const text = traffic.kind === 'answer' ? 'é'.repeat(16385) : traffic.kind === 'frame' ? 'x'.repeat(262144)
            : traffic.kind === 'invalid' ? '' : traffic.reply(prompt);
          runner.peer.notify('session/update', {
            sessionId: 'private-thread', update: {
              sessionUpdate: traffic.kind === 'tool' ? 'tool_call' : 'agent_message_chunk', content: { type: 'text', text },
            },
          });
          return CAPTURED.claude.promptResult;
        },
      });
      return runner.child;
    },
  };
  const restart = () => {
    db.close();
    const reopened = openProjectDatabase(path, options.now);
    db = reopened.db;
    return { ...options, conn: reopened, stop: new AbortController().signal };
  };
  const drained = () => {
    expect(leases).toBe(0);
    expect(readdirSync(sessionRuntimeRoot(projectDir))).toEqual([]);
    expect(db.prepare("SELECT id FROM sessions WHERE state != 'closed'").all()).toEqual([]);
    expect(db.prepare('SELECT * FROM active_processes').all()).toEqual([]);
  };
  return { options, initial, read, save, approve, stop, pause, snapshots, ranges, traffic, attempts, directories, drained, restart,
    launches: () => launches,
    advance: (ms: number) => { time += ms; } };
}

test('only the most recent non-null report for this exact route among the last 2,000 turns counts', () => {
  const { options: { conn } } = setup();
  knownWindow(conn);
  knownWindow(conn, 'claude', 'opus', 300000);
  knownWindow(conn, 'other');
  knownWindow(conn, 'claude', 'sonnet');
  conn.db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1997)
    INSERT INTO turns (session_id, ordinal, source, state, runner_kind, model_id, created_at)
    SELECT 'window-seed', i+4, 'system', 'done', 'claude', 'opus', 1 FROM n`);
  expect(windowOf(conn, OPUS)).toBe(300000);
  knownWindow(conn, 'other');
  expect(windowOf(conn, OPUS)).toBeNull();
});

test('pause settles area 19, Resume drains the rest in fresh sessions and verified replay spends nothing', async () => {
  const h = setup(37);
  h.approve();
  h.traffic.onPrompt = () => { if (h.attempts.length === 19) h.pause.abort(); };
  expect(await reviewChunks(h.options)).toMatchObject({ canResume: true, message: 'Checked 19 of 37 areas.' });
  expect(h.read().remainingChunks).toBe(18);
  expect(await reviewChunks(h.options)).toEqual(h.read().paused);
  h.save({ paused: null, interval: null });
  h.options.pause = new AbortController().signal;
  expect((await reviewChunks(h.options)).canResume).toBe(false);
  expect(new Set(h.attempts.map(a => a!.sessionId)).size).toBe(37);
  expect(h.directories.size).toBe(37);
  expect(h.launches()).toBe(37);
  expect(h.read().interval?.outputRemaining).toBe(262144 - h.ranges.slice(19).reduce((n, r) => n + r.prompt.length, 0));
  h.save(h.initial);
  expect((await reviewChunks(h.options)).canResume).toBe(false);
  expect(h.launches()).toBe(37);
  h.save(h.initial);
  h.ranges[2]!.evidenceDigest = 'rules-v2';
  expect((await reviewChunks(h.options)).canResume).toBe(false);
  expect(h.launches()).toBe(38);
  h.drained();
});

test('verified ranges survive exhausted quota and the first changed range pauses before launch', async () => {
  const h = setup(2);
  h.approve();
  expect((await reviewChunks(h.options)).canResume).toBe(false);
  expect(h.launches()).toBe(2);
  h.snapshots.quota.subscriptions[0]!.quotaWindows = subscription('claude', 100).quotaWindows;
  h.save(h.initial);
  expect((await reviewChunks(h.options)).canResume).toBe(false);
  expect(h.launches()).toBe(2);
  h.save(h.initial);
  h.ranges[1]!.evidenceDigest = 'rules-v2';
  expect(await reviewChunks(h.options)).toMatchObject({ reason: 'model_unavailable', canResume: true, mayHaveSpent: false });
  expect(h.read()).toMatchObject({ checkedAreas: 1, remainingChunks: 1, attempt: null });
  expect(h.launches()).toBe(2);
  h.drained();
});

test('missing settings pause before launch and a known unset pick uses Lead on Resume', async () => {
  const h = setup();
  h.approve();
  h.options.snapshots = () => ({ ...h.snapshots, config: null });
  expect(await reviewChunks(h.options)).toMatchObject({ reason: 'model_unavailable', canResume: true, mayHaveSpent: false });
  expect(h.launches()).toBe(0);
  h.save({ paused: null });
  h.options.snapshots = () => ({ ...h.snapshots, config: { settings: { architectureModel: null, leadDefault: OPUS } } });
  expect((await reviewChunks(h.options)).canResume).toBe(false);
  expect(h.launches()).toBe(1);
  h.drained();
});

test('Stop inside a split leaves the parent pending and the spend fence survives restart until confirmed', async () => {
  const h = setup(3, true);
  h.approve();
  h.traffic.onPrompt = () => { if (h.attempts.length === 2) h.stop.abort(); };
  expect(await reviewChunks(h.options)).toMatchObject({ reason: 'stopped', mayHaveSpent: true });
  expect(h.read()).toMatchObject({ checkedAreas: 0, remainingChunks: 2, attempt: { rangeId: '1', mayHaveSpent: true } });
  h.options = h.restart();
  h.save({ paused: null });
  expect((await reviewChunks(h.options)).reason).toBe('interrupted');
  expect(h.attempts).toHaveLength(2);
  h.save({ paused: null });
  h.options.confirmedAttempt = h.read().attempt!.nonce;
  expect((await reviewChunks(h.options)).canResume).toBe(false);
  expect(h.attempts.map(a => a?.rangeId)).toEqual(['0', '1', '1', '2']);
  expect(h.read()).toMatchObject({ checkedAreas: 1, attempt: null });
  h.drained();
});

test.each([
  ['tool', 'tool_attempt'], ['frame', 'frame_limit'], ['answer', 'answer_limit'], ['stderr', 'aggregate_limit'], ['invalid', 'invalid_reply'],
])('%s aborts without repair or partial credit', async (kind, reason) => {
  const h = setup(2);
  h.approve();
  h.traffic.kind = kind;
  expect(await reviewChunks(h.options)).toMatchObject({ reason, canResume: true, mayHaveSpent: true });
  expect(h.read().checkedAreas).toBe(0);
  expect(h.attempts).toHaveLength(1);
  h.drained();
});

test('idle timeout aborts the child and releases the lease', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const h = setup();
  h.approve();
  h.traffic.kind = 'hang';
  const run = reviewChunks(h.options);
  await vi.advanceTimersByTimeAsync(45_000);
  expect(await run).toMatchObject({ reason: 'timeout', mayHaveSpent: true });
  h.drained();
});

test('missing explicit model, unsupported dialect, missing report and oversized escaped input never launch', async () => {
  const h = setup();
  h.snapshots.config.settings.architectureModel = { ...OPUS, model: 'gone' };
  expect((await reviewChunks(h.options)).reason).toBe('model_unavailable');
  h.save(h.initial);
  h.snapshots.config.settings.architectureModel = OPUS;
  expect((await reviewChunks(h.options)).reason).toBe('isolation_unavailable');
  expect(h.read().paused).toMatchObject({ model: 'Opus · High effort (Claude)' });
  h.approve();
  h.options.conn.db.exec('DELETE FROM turns');
  h.save(h.initial);
  expect((await reviewChunks(h.options)).reason).toBe('context_unknown');
  knownWindow(h.options.conn);
  h.save(h.initial);
  h.ranges[0]!.prompt = '"'.repeat(75000);
  expect((await reviewChunks(h.options)).reason).toBe('context_too_small');
  expect(h.directories.size).toBe(0);
});

test('a restart cannot renew an expired interval', async () => {
  const h = setup();
  h.approve();
  h.save({ interval: { deadline: 10, inputRemaining: 1048576, outputRemaining: 262144 } });
  expect((await reviewChunks(h.options)).reason).toBe('timeout');
  expect(h.directories.size).toBe(0);
});

test('activity resets idle but cannot extend the three-minute turn', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const h = setup();
  h.approve();
  h.traffic.kind = 'hang';
  const run = reviewChunks(h.options);
  for (let i = 0; i < 4; i++) {
    await vi.advanceTimersByTimeAsync(40_000);
    h.advance(40_000);
    h.traffic.heartbeat();
  }
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await run).toMatchObject({ reason: 'timeout', mayHaveSpent: true });
  expect(vi.getTimerCount()).toBe(0);
  h.drained();
});

test('lease wait ends after one minute with the original interval saved and no spend', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const h = setup();
  h.approve();
  h.options.strictLease = (_, signal) => new Promise((_, reject) => {
    signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
  });
  const run = reviewChunks(h.options);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await run).toMatchObject({ reason: 'timeout', mayHaveSpent: false });
  expect(h.read().interval).toEqual({ deadline: 300010, inputRemaining: 1048576, outputRemaining: 262144 });
  expect(h.directories.size).toBe(0);
});

test('a failed commit rolls back verification and leaves the full reservation fenced', async () => {
  const h = setup();
  h.approve();
  const accept = h.options.journal.accept;
  h.options.journal.accept = (...args) => {
    accept(...args);
    throw new Error('write failed');
  };
  expect(await reviewChunks(h.options)).toMatchObject({ reason: 'storage_error', mayHaveSpent: true });
  expect(h.read()).toMatchObject({ checkedAreas: 0, interval: { outputRemaining: 262144 - 32768 }, attempt: h.attempts[0] });
  expect(h.options.conn.db.prepare('SELECT * FROM verified').all()).toEqual([]);
  h.save({ paused: null });
  expect((await reviewChunks(h.options)).reason).toBe('interrupted');
  expect(h.directories.size).toBe(1);
  h.drained();
});

test.each(['prompt', 'reply'])('admits only whole turns within the cumulative %s allowance', async budget => {
  const h = setup(10);
  h.approve();
  if (budget === 'prompt') {
    knownWindow(h.options.conn, 'claude', 'opus', 1_000_000);
    for (const range of h.ranges) range.prompt = range.prompt.padEnd(220_000);
    h.traffic.reply = prompt => prompt.trimEnd();
    h.options.verify = (range, reply) => range.prompt.trimEnd() === reply ? reply : null;
  } else {
    h.traffic.reply = prompt => prompt.padEnd(32 * 1024);
  }
  expect(await reviewChunks(h.options)).toMatchObject({ reason: 'budget', mayHaveSpent: false });
  const checked = budget === 'prompt' ? 4 : 8;
  expect(h.read().checkedAreas).toBe(checked);
  expect(h.directories.size).toBe(checked);
  h.drained();
});

test('a remote or non-strict grant never starts a reviewer', async () => {
  const h = setup();
  h.approve();
  for (const grant of [{ workerId: 'remote', lost: new AbortController().signal }, {}]) {
    h.save(h.initial);
    h.options.strictLease = work => work({ leaseId: 'slot', waitMs: 0, budget: undefined, ...grant });
    expect((await reviewChunks(h.options)).reason).toBe('lease_unavailable');
  }
  expect(h.directories.size).toBe(0);
});

test('model_unavailable pause names the selected model and omits "— Resume" from status text', async () => {
  const h = setup();
  h.approve();
  h.snapshots.quota.subscriptions[0]!.quotaWindows = subscription('claude', 100).quotaWindows;
  const status = await reviewChunks(h.options);
  expect(status).toMatchObject({ reason: 'model_unavailable', canResume: true });
  expect(h.read().paused).toMatchObject({ model: 'Opus · High effort (Claude)' });
  expect(status.message).toContain('Opus · High effort (Claude)');
  expect(status.message).not.toContain('— Resume');
  expect(h.launches()).toBe(0);
});
