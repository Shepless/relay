import { expect, test, vi, describe } from 'vitest';
import { cpuListOf, partitionCores } from '../../src/control/governor';
import { testGovernor, addWorker, controlStore } from './fixture';
import { HostPressureMonitor } from '../../src/control/pressure';
import { WorkerPool } from '../../src/control/worker-pool';
import { engineToServer, WORKER_PATHS, type EngineToServer, type RpcInput, type ServerFrame, type WorkerCapabilities, type WorkerJoinAnswer, type WorkerJoinRequest } from '@relay-v3/contract';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { type AddressInfo } from 'node:net';
import { type AuthProvider } from '../../src/auth/provider';
import { createWorkerSignIns } from '../../src/worker/auth';
import { type WorkerChannel } from '../../src/worker/link';
import { router } from '../../src/http/router';
import { guardedHandler } from '../../src/index';
import { answerHostCall, type HostRoutes } from '../../src/control/rpcs';
import { createWorkerControl } from '../../src/control/workers';

describe('governor', () => {
  const cores = (n: number) => Array.from({ length: n }, (_, at) => at);

  test.each([
    // cores, reserved, test slots, agent pool
    [20, ['0', '1'], ['14-19', '8-13'], '2-7'],
  ])('%i cores: headroom, disjoint test slots and a shared agent pool', (n, reserved, slots, pool) => {
    const partition = partitionCores(cores(n));
    expect(partition.reserved.map(String)).toEqual(reserved);
    expect(partition.testSlots.map(cpuListOf)).toEqual(slots);
    expect(cpuListOf(partition.agentPool)).toBe(pool);
    // headroom is never handed to a job, and with cores to spare the test slots never overlap each other or the pool
    const handed = [...partition.testSlots.flat(), ...partition.agentPool];
    if (n > 1) expect(handed.some((cpu) => partition.reserved.includes(cpu))).toBe(false);
    if (n >= 4) expect(new Set(handed).size).toBe(handed.length);
  });

  test('pressure shrinks agent and test caps, keeps one test slot above the floors, and leaves chat alone', () => {
    const { governor, pressure } = testGovernor(64, { RELAY_AGENT_CAP: '12' });
    const caps = () => ({ agent: governor.capFor('agent'), chat: governor.capFor('chat'), test: governor.capFor('test') });
    expect(caps()).toEqual({ agent: 12, chat: 8, test: 5 });
    pressure.reading = { ...pressure.reading, level: 'elevated' };
    expect(caps()).toEqual({ agent: 6, chat: 8, test: 3 });
    pressure.reading = { ...pressure.reading, level: 'saturated' };
    expect(caps()).toEqual({ agent: 3, chat: 8, test: 1 });
    pressure.reading = { ...pressure.reading, level: 'critical' };
    expect(caps()).toEqual({ agent: 0, chat: 8, test: 1 });
    pressure.hardFloor = 'memory';
    expect(caps()).toEqual({ agent: 0, chat: 0, test: 0 });
  });

});

describe('pressure', () => {
  const GB = 1024 ** 3;

  /** A monitor over 4 cores whose readings and timer the test drives: `busy(percent)` advances the CPU times one sample. */
  function monitor() {
    const clock = { now: 0 };
    const host = { idleMs: 0, totalMs: 0, load1m: 0.4, availableBytes: 12 * GB, totalBytes: 16 * GB, diskBytes: 100 * GB, diskReads: 0 };
    const timers: { ms: number; run: () => void; stopped: boolean }[] = [];
    const pressure = new HostPressureMonitor({
      readings: {
        cpuTimes: () => ({ idleMs: host.idleMs, totalMs: host.totalMs }),
        load1m: () => host.load1m,
        memory: () => ({ availableBytes: host.availableBytes, totalBytes: host.totalBytes }),
        diskFreeBytes: () => (host.diskReads += 1, host.diskBytes),
      },
      cpus: [0, 1, 2, 3],
      minFreeMemoryBytes: 1 * GB,
      minFreeDiskBytes: 5 * GB,
      now: () => clock.now,
      every: (ms, run) => {
        const timer = { ms, run, stopped: false };
        timers.push(timer);
        return () => void (timer.stopped = true);
      },
    });
    /** One 2 s sample with the cores `percent` busy, run by the timer. */
    const busy = (percent: number): void => {
      clock.now += 2_000;
      host.totalMs += 8_000;
      host.idleMs += 8_000 * (1 - percent / 100);
      timers.at(-1)!.run();
    };
    return { clock, host, timers, pressure, busy };
  }

  test('critical is a hard floor, entered below it and left only well clear of it; floor() reads memory live', () => {
    const { pressure, busy, host, clock } = monitor();
    pressure.setDemand('engines', true);
    busy(0);
    host.availableBytes = 0.9 * GB;
    expect(pressure.floor()).toBe('memory');
    busy(0);
    expect(pressure.current().level).toBe('critical');
    host.availableBytes = 1.2 * GB;
    expect(pressure.floor()).toBeNull();
    busy(0);
    // above the floor but under 1.5x it: still critical, though floor() no longer holds anyone
    expect(pressure.current().level).toBe('critical');
    host.availableBytes = 8 * GB;
    busy(0);
    expect(pressure.current().level).toBe('normal');

    // free disk is read at most every 5 s
    const reads = host.diskReads;
    host.diskBytes = 1 * GB;
    clock.now += 1_000;
    expect(pressure.floor()).toBeNull();
    clock.now += 5_000;
    expect(pressure.floor()).toBe('disk');
    expect(host.diskReads).toBe(reads + 1);
  });

});

describe('worker-pool', () => {
  const PROJECTS = ['p-a', 'p-b', 'p-c', 'p-d', 'p-e'];

  function pool() {
    const store = controlStore({ now: 1_000 });
    for (const id of PROJECTS.slice(2)) store.projects.add({ id, name: id, path: `/projects/${id}`, position: 9 });
    return { store, pool: new WorkerPool(store.workers) };
  }

  test('scheduler-matches-worker-ai-tool: only a worker with the tool installed and signed in takes its turn', () => {
    const { store, pool: workers } = pool();
    addWorker(store, 'none', { tools: [] });
    addWorker(store, 'missing', { tools: [{ name: 'codex', ready: false }] });
    addWorker(store, 'lapsed', { tools: [{ name: 'codex', ready: true, signedIn: false }] });
    addWorker(store, 'other', { tools: [{ name: 'claude', ready: true, signedIn: true }] });

    expect(workers.survey('agent', 'codex')()).toMatchObject({ qualified: false, worker: undefined, roomy: [] });
    expect(workers.survey('agent', 'claude')().worker?.id).toBe('other');
    addWorker(store, 'older', { tools: [{ name: 'codex', ready: true }] }); // says nothing of sign-in
    expect(workers.survey('agent', 'codex')().worker?.id).toBe('older');
  });

  test('a placement is lost when its worker goes offline or is revoked', () => {
    const { store, pool: workers } = pool();
    const [one, two] = ['one', 'two'].map((name) => addWorker(store, name));
    workers.occupy('l1', one!, 'p-a');
    workers.occupy('l2', two!, 'p-a');
    expect(workers.lost()).toEqual([]);

    store.workers.setStatus(one!, 'offline');
    store.workers.revoke(two!);
    expect(workers.lost()).toEqual(['l1', 'l2']);
    workers.vacate('l1');
    expect(workers.lost()).toEqual(['l2']);
  });

  test('worker-capability-gate: a worker without project setup is never chosen, with or without a machine need, and is reported as outdated', () => {
    const { store, pool: workers } = pool();
    addWorker(store, 'old', { projectSetup: false });
    expect(workers.survey()()).toMatchObject({ qualified: false, worker: undefined, unmet: { cause: 'worker_outdated' } });
    expect(workers.survey('agent', undefined, { os: ['linux'] })().unmet).toEqual({ cause: 'worker_outdated' });
    addWorker(store, 'new');
    expect(workers.survey()().worker?.id).toBe('new');
  });
});

describe('workers', () => {
  const capabilities = (signedIn: boolean): WorkerCapabilities => ({
    os: 'linux', arch: 'x64', cpuCores: 8, memoryMb: 16_384, browser: { ready: false }, webgl: { ready: false },
    tools: [{ name: 'claude', ready: true, signedIn }, { name: 'codex', ready: true, signedIn }, { name: 'agy', ready: false }],
  });

  /** A connected worker's end of the link: what it was asked is kept, and it says only what a test has it say. */
  function fakeWorker() {
    const sent: ServerFrame[] = [];
    const listeners = new Set<Parameters<WorkerChannel['listen']>[0]>();
    const gone = new AbortController();
    const channel: WorkerChannel = {
      signal: gone.signal,
      send: (frame) => void sent.push(frame),
      listen: (hear) => (listeners.add(hear), () => void listeners.delete(hear)),
    };
    const say = (frame: Parameters<Parameters<WorkerChannel['listen']>[0]>[0]) => [...listeners].forEach((hear) => hear(frame));
    /** The id of the latest frame of `type` it was sent, once it has been. */
    const asked = (type: ServerFrame['type'], args?: string) =>
      vi.waitFor(() => {
        const frame = sent.findLast((each) => each.type === type && (args === undefined || (each.type === 'signin.run' && each.args.includes(args))));
        if (!frame || !('signInId' in frame)) throw new Error(`no ${type} yet`);
        return frame.signInId;
      });
    return { sent, listeners, channel, say, asked, disconnect: () => (gone.abort(), undefined) };
  }

  function setup() {
    const clock = { now: 1_000 };
    const store = controlStore(clock);
    const load = new Map<string, number>();
    const changed = { joins: 0 };
    const worker = fakeWorker();
    const signIns = createWorkerSignIns({ link: { channel: () => worker.channel } });
    const control = createWorkerControl({
      workers: store.workers, load: () => load, signIns, now: () => clock.now, schedule: () => () => undefined,
      sleep: async () => undefined,
      // a machine that pairs with the code it is given but never connects
      ssh: async (_args, { input }) => {
        if (input !== undefined) await redeem(input.trim());
        return { code: 0, output: '' };
      },
      onJoinRequests: () => void (changed.joins += 1),
    });
    const manage = (input: RpcInput<'global.workers'>) => control.handlers['global.workers'](input);
    const redeem = (code: string) => control.routes[WORKER_PATHS.pair]({ code });
    const issue = async () => (await manage({ op: 'pair', name: 'box' })).pairing!;
    return { clock, store, load, control, changed, manage, redeem, issue, worker, signIns };
  }

  test('a pairing code works once, for ten minutes, and no answer ever carries the credential', async () => {
    const { clock, store, manage, redeem, issue } = setup();
    const first = await issue();
    expect(first).toMatchObject({ expiresAt: 601_000, command: 'relay worker pair <server-url>' });

    const identity = await redeem(first.code);
    expect(store.workers.authenticate(identity.workerId, identity.credential)).toBe(true);
    await expect(redeem(first.code)).rejects.toMatchObject({ status: 401 });

    const late = await issue();
    clock.now = late.expiresAt;
    await expect(redeem(late.code)).rejects.toMatchObject({ status: 401 });

    const listed = await manage({ op: 'list' });
    expect(listed.workers).toEqual([expect.objectContaining({ id: identity.workerId, name: 'box', status: 'offline' })]);
    expect(listed.pairing).toBeUndefined();
    expect(JSON.stringify(listed)).not.toContain(identity.credential);

    // only so many wait at once: the oldest gives way
    const codes = [];
    for (let n = 0; n < 9; n += 1) codes.push((await issue()).code);
    await expect(redeem(codes[0]!)).rejects.toMatchObject({ status: 401 });
    await expect(redeem(codes[1]!)).resolves.toBeDefined();

    expect((await manage({ op: 'pair', serverUrl: 'https://relay.example.com/settings' })).pairing?.command).toBe('relay worker pair https://relay.example.com');
    for (const serverUrl of ['ftp://relay.example.com', 'http://a;rm', 'not an address']) {
      await expect(manage({ op: 'pair', serverUrl }), serverUrl).rejects.toMatchObject({ code: 'invalid' });
    }
  });

  test('an engine shares the host\'s workers, revoking ends one, and a raw sign-in code is the owner\'s alone', async () => {
    const { store, load, control, manage, redeem, issue } = setup();
    const { workerId } = await redeem((await issue()).code);
    // load is what the arbiter holds; slots come from what the worker reported (none yet, so no room is claimed)
    load.set(workerId, 1);
    expect((await manage({ op: 'list' })).workers[0]).toMatchObject({ running: 1, slots: 0 });
    store.workers.setCapabilities(workerId, { os: 'linux', arch: 'x64', cpuCores: 8, memoryMb: 16_384, tools: [], browser: { ready: false }, webgl: { ready: false } });
    expect((await manage({ op: 'list' })).workers[0]).toMatchObject({ slots: 4 });
    expect((await manage({ op: 'setPaused', workerId, paused: true })).workers[0]).toMatchObject({ paused: true, running: 1 });
    expect((await manage({ op: 'setPaused', workerId, paused: false })).workers[0]).toMatchObject({ paused: false });
    expect((await manage({ op: 'setLabels', workerId, labels: ['gpu'] as never })).workers[0]).toMatchObject({ labels: ['gpu'] });
    await manage({ op: 'setLabels', labels: ['solidworks'] as never });
    expect(store.workers.localLabels()).toEqual(['solidworks']);

    const routes = { handlers: control.handlers } as unknown as HostRoutes;
    const engine = (input: unknown) =>
      answerHostCall(routes, 'p-a', engineToServer.parse({ type: 'host.call', callId: 1, call: { name: 'global.workers', input } }) as Extract<EngineToServer, { type: 'host.call' }>);
    expect(await engine({ op: 'signInCode', workerId, tool: 'claude', code: 'abc' })).toMatchObject({ type: 'host.error', error: { code: 'invalid' } });
    expect(await engine({ op: 'list' })).toMatchObject({ answer: { output: { workers: [{ id: workerId }] } } });
    // Lead's approval card issues a code through the same call
    expect(await engine({ op: 'pair' })).toMatchObject({ answer: { output: { pairing: { command: 'relay worker pair <server-url>' } } } });

    expect(await manage({ op: 'revoke', workerId })).toMatchObject({ workers: [{ status: 'revoked' }] });
    await expect(manage({ op: 'revoke', workerId })).resolves.toBeDefined();
    const unknown = await manage({ op: 'setPaused', workerId: '00000000-0000-4000-8000-000000000000' as never, paused: true }).catch((e: unknown) => e);
    expect(unknown).toMatchObject({ code: 'notFound', message: expect.not.stringMatching(/0000|No worker/) });
    await expect(manage({ op: 'setLabels', workerId, labels: [] })).rejects.toMatchObject({ code: 'conflict' });
  });

  test('cancelling, timing out or losing the worker stops the program there and leaves nothing listening', async ({ onTestFinished }) => {
    const { store, manage, redeem, issue, worker, signIns } = setup();
    const { workerId } = await redeem((await issue()).code);
    store.workers.setCapabilities(workerId, capabilities(false));
    const run = async () => {
      const before = worker.sent.length;
      const answer = manage({ op: 'signIn', workerId, tool: 'codex' });
      const id = await vi.waitFor(() => {
        const frame = worker.sent.slice(before).find((each) => each.type === 'signin.run');
        if (!frame || !('signInId' in frame)) throw new Error('not started yet');
        return frame.signInId;
      });
      return { answer, id };
    };
    const start = async () => {
      const { answer, id } = await run();
      worker.say({ type: 'signin.output', signInId: id, stream: 'stdout', chunk: 'https://auth.openai.com/codex/device\n  ABCD-12345\n' });
      await answer;
      return id;
    };

    const first = await start();
    expect((await manage({ op: 'signInCancel', workerId, tool: 'codex' })).workers[0]?.signIns).toMatchObject([{ flow: { phase: 'cancelled' } }]);
    expect(worker.sent.at(-1)).toEqual({ type: 'signin.cancel', signInId: first });
    expect(worker.listeners.size).toBe(0);

    // before the worker has given a link, cancelling also ends the wait for one
    const linkless = await run();
    await manage({ op: 'signInCancel', workerId, tool: 'codex' });
    expect((await linkless.answer).workers[0]?.signIns).toMatchObject([{ flow: { phase: 'cancelled' } }]);
    expect(worker.sent.at(-1)).toEqual({ type: 'signin.cancel', signInId: linkless.id });

    // a worker's tool cannot be given an API key, so its failure does not suggest one
    const refused = await run();
    worker.say({ type: 'signin.output', signInId: refused.id, stream: 'stderr', chunk: 'Error: HTTP 403 Forbidden: device code login is not enabled for this workspace\n' });
    worker.say({ type: 'signin.exit', signInId: refused.id, code: 1 });
    expect((await refused.answer).workers[0]?.signIns[0]?.flow.message).toMatch(/in ChatGPT Security Settings\.$/);

    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const late = await start();
    await vi.advanceTimersByTimeAsync(900_000); // the device code's life
    vi.useRealTimers();
    expect((await manage({ op: 'list' })).workers[0]?.signIns).toMatchObject([{ flow: { phase: 'failed' } }]);
    expect(worker.sent.at(-1)).toEqual({ type: 'signin.cancel', signInId: late });
    expect(worker.listeners.size).toBe(0);

    await start();
    worker.disconnect();
    await vi.waitFor(async () => expect((await manage({ op: 'list' })).workers[0]?.signIns).toMatchObject([{ flow: { phase: 'failed' } }]));
    expect(worker.listeners.size).toBe(0);
    await signIns.close();
  });

  test('a machine redeems its code over HTTP with no user sign-in, only over a safe transport', async () => {
    const { store, control, issue } = setup();
    const nobody: AuthProvider = { authenticate: async () => null };
    const routes = router(control.routes, (_req, res) => void res.writeHead(404).end());
    const handle = guardedHandler({ db: {} as never, auth: nobody, version: '1', serve: routes, publicAssets: { serve: routes, isPreviewHost: () => false } });
    const server = createServer((req, res) => void handle(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${WORKER_PATHS.pair}`;
      const post = (code: string, headers: IncomingHttpHeaders = {}) =>
        fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(headers as Record<string, string>) }, body: JSON.stringify({ code }) });
      const { code } = await issue();

      expect((await post(code, { 'x-forwarded-proto': 'http' })).status).toBe(403);
      const paired = await post(code);
      expect(paired.status).toBe(200);
      const { workerId, credential } = (await paired.json()) as { workerId: never; credential: string };
      expect(store.workers.authenticate(workerId, credential)).toBe(true);
      expect((await post(code)).status).toBe(401);
    } finally {
      server.close();
    }
  });

  test('a machine that knocks joins only once the owner approves it, collects its identity once, and can be denied or expire', async () => {
    const { clock, store, control, changed, manage } = setup();
    const join = (input: WorkerJoinRequest) => control.routes[WORKER_PATHS.join](input);
    const knock = async (name: string) => (await join({ op: 'request', name })) as Extract<WorkerJoinAnswer, { status: 'waiting' }>;

    const { requestId, secret, checkCode } = await knock('box\u0007');
    expect(checkCode).toMatch(/^[A-Z2-9]{6}$/);
    expect((await manage({ op: 'list' })).requests).toEqual([expect.objectContaining({ requestId, name: 'box', checkCode })]);
    expect(await join({ op: 'poll', requestId, secret })).toEqual({ status: 'pending' });
    expect(store.workers.list()).toEqual([]);

    expect((await manage({ op: 'approveJoin', requestId })).requests).toEqual([]);
    expect(await join({ op: 'poll', requestId, secret: 'guessed' })).toEqual({ status: 'expired' });
    const approved = (await join({ op: 'poll', requestId, secret })) as Extract<WorkerJoinAnswer, { status: 'approved' }>;
    expect(store.workers.authenticate(approved.workerId, approved.credential)).toBe(true);
    expect(await join({ op: 'poll', requestId, secret })).toEqual({ status: 'expired' });

    const unwanted = await knock('other');
    await manage({ op: 'denyJoin', requestId: unwanted.requestId });
    expect(await join({ op: 'poll', requestId: unwanted.requestId, secret: unwanted.secret })).toEqual({ status: 'denied' });
    const stale = await knock('late');
    clock.now = stale.expiresAt;
    await expect(manage({ op: 'approveJoin', requestId: stale.requestId })).rejects.toMatchObject({ code: 'conflict' });

    // a flood is refused rather than pushing out what already waits
    for (let n = 0; n < 8; n += 1) await knock(`m${n}`);
    await expect(join({ op: 'request' })).rejects.toMatchObject({ status: 429 });
    // denying makes room even when the machines have gone and never collect the answer
    for (const { requestId: id } of (await manage({ op: 'list' })).requests) await manage({ op: 'denyJoin', requestId: id });
    const genuine = await knock('genuine');
    await manage({ op: 'approveJoin', requestId: genuine.requestId });
    expect(await join({ op: 'poll', requestId: genuine.requestId, secret: genuine.secret })).toMatchObject({ status: 'approved' });
    expect(changed.joins).toBeGreaterThan(0);
    expect(store.workers.list()).toHaveLength(2);
  });

  test('an SSH setup runs in the background and reports each step', async () => {
    const { manage } = setup();
    await expect(manage({ op: 'sshSetup', host: '-bad', serverUrl: 'https://relay.example.com' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(manage({ op: 'sshSetup', host: 'me@box', serverUrl: 'http://localhost:4000' })).rejects.toMatchObject({ code: 'invalid' });
    const started = await manage({ op: 'sshSetup', host: 'me@box', serverUrl: 'https://relay.example.com' });
    expect(started.setups).toMatchObject([{ host: 'me@box', status: 'running' }]);
    await expect(manage({ op: 'sshSetup', host: 'me@box', serverUrl: 'https://relay.example.com' })).rejects.toMatchObject({ code: 'conflict' });
    // it ends at the last step, and the worker it had paired is revoked so a retry leaves only one
    await expect.poll(async () => (await manage({ op: 'list' })).setups[0]?.status, { interval: 1 }).toBe('failed');
    expect((await manage({ op: 'list' })).setups[0]!.steps.map((step) => step.status)).toEqual(['done', 'done', 'done', 'done', 'failed']);
    expect((await manage({ op: 'list' })).workers).toMatchObject([{ name: 'box', status: 'revoked' }]);
  });
});
