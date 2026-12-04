// test-seconds: 3
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ProductService, ProductView } from '../../shared/contracts/product';
import { failedWhen, hourOf, slowOf, slowRest, staleSaid } from '../../shared/runStart';
import { ProductRefresh } from './ProductRefresh';
import { ShellCommandRunner } from '../commands/CommandRunner';
import type { ProcessRegistry } from '../processes/ProcessRegistry';
import { NodeProcessSpawner } from '../processes/ProcessSpawner';
import { recordsRoot } from '../records';
import { StoreCore } from '../store/StoreCore';
import { ProductRuns } from './ProductRuns';
import { composeCommand, composeConfig, lastLines, splitTop, stepsOf } from './startSteps';

/**
 * The Run page's start, as the engine runs it (docs/design/mockups/run-starting.html): a fake `docker` on PATH that
 * prints Docker Compose's `ps` JSON and logs from fixture files the test changes as the start goes, a real shell
 * running the start command, and a real address that answers once the test lets it.
 */
const FAKE_DOCKER = `#!/bin/sh
d="$FAKE_DOCKER"
echo "$*" >> "$d/calls.log"
shift
while [ $# -gt 0 ]; do case "$1" in -f|--file|-p|--project-name) shift 2;; -*) shift;; *) break;; esac; done
sub="$1"; shift
case "$sub" in
  ps) if [ -f "$d/ps.json" ]; then cat "$d/ps.json"; else echo '[]'; fi;;
  logs) case "$*" in *"--tail 1"*) cat "$d/logs.txt" 2>/dev/null;; *) for last in "$@"; do :; done; cat "$d/logs-$last.txt" 2>/dev/null;; esac;;
  config) case "$*" in *-q*) if [ -f "$d/config-bad.txt" ]; then cat "$d/config-bad.txt" >&2; exit 1; fi; exit 0;; esac; cat "$d/config.json";;
  up) if [ -f "$d/up.sh" ]; then . "$d/up.sh"; fi; exit $(cat "$d/up.code" 2>/dev/null || echo 0);;
  run) if [ -f "$d/run.sh" ]; then . "$d/run.sh"; fi; exit 0;;
  down) echo down >> "$d/downs.log"; rm -f "$d/ps.json"; exit 0;;
esac
`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

suite('Run: a start, step by step (the signed-off design, 2026-11-30)', function () {
  this.timeout(30_000);
  let tmp: string;
  let project: string;
  let fake: string;
  let core: StoreCore;
  let runs: ProductRuns;
  let ports: Record<number, { pid: string; command: string }>;
  let asked: string[];
  let lead: string | undefined;
  let server: http.Server | undefined;
  const path0 = process.env.PATH;

  const write = (name: string, text: string) => fs.writeFileSync(path.join(fake, name), text);
  const ps = (rows: Record<string, unknown>[]) => write('ps.json', JSON.stringify(rows));
  const recipe = (value: Record<string, unknown>) => {
    fs.mkdirSync(recordsRoot(project), { recursive: true });
    fs.writeFileSync(path.join(recordsRoot(project), 'run.json'), JSON.stringify(value));
  };
  /** A free port of this computer, and an address on it that answers only once `listen` is called. */
  const freePort = async (): Promise<number> => {
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise((resolve) => probe.close(resolve));
    return port;
  };
  const listen = (port: number) =>
    new Promise<void>((resolve) => {
      server = http.createServer((_request, response) => response.end('ok'));
      server.listen(port, '127.0.0.1', resolve);
    });
  const calls = () => (fs.existsSync(path.join(fake, 'calls.log')) ? fs.readFileSync(path.join(fake, 'calls.log'), 'utf8') : '');

  setup(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-run-')));
    project = path.join(tmp, 'tiktok');
    fake = path.join(tmp, 'fake');
    fs.mkdirSync(project);
    fs.mkdirSync(fake);
    fs.writeFileSync(path.join(fake, 'docker'), FAKE_DOCKER, { mode: 0o755 });
    process.env.PATH = `${fake}${path.delimiter}${path0}`;
    process.env.FAKE_DOCKER = fake;
    core = new StoreCore({ path: ':memory:' });
    ports = {};
    asked = [];
    lead = 'It stops while loading its native library, so its health check never passes.';
    const commands = new ShellCommandRunner(new NodeProcessSpawner(), { track: () => undefined } as unknown as ProcessRegistry, 'none');
    runs = new ProductRuns({
      core,
      commands,
      log: { info: () => undefined, warn: () => undefined, error: () => undefined } as never,
      worktrees: () => undefined,
      milestones: () => undefined as never,
      slices: () => undefined as never,
      backupsOf: () => path.join(tmp, 'backups'),
      portOwner: async (port) => ports[port],
      ask: async (_project, text) => (asked.push(text), lead),
      timing: { servicesMs: 60, answerMs: 40 },
    });
  });

  teardown(async () => {
    await runs.quiet();
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
    server = undefined;
    process.env.PATH = path0;
    delete process.env.FAKE_DOCKER;
    core.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('the start command is split at its top-level && into steps, each named once: by the recipe (Lead), else from its command', () => {
    const start = "docker compose -f docker-compose.yml -f docker-compose.native.yml up --build -d && docker compose -f docker-compose.yml run --rm backend alembic upgrade head && echo 'a && b'";
    assert.deepEqual(splitTop(start), ['docker compose -f docker-compose.yml -f docker-compose.native.yml up --build -d', 'docker compose -f docker-compose.yml run --rm backend alembic upgrade head', "echo 'a && b'"]);
    assert.deepEqual(splitTop('(cd web && npm i) && npm start'), ['(cd web && npm i)', 'npm start']);
    const rows = (input: { start: string; steps?: string[] }) => stepsOf(input).flatMap((part) => part.rows.map((row) => `${row.name}${row.shown ? ` [${row.shown}]` : ''}${row.services ? ' +services' : ''}`));
    // (Docker Compose's `up --build` is its images built, then its services started: the design's two rows)
    assert.deepEqual(rows({ start }), ['Build its images', 'Start its services +services', 'Update the database [alembic upgrade head]', "Run echo 'a && b'"]);
    assert.deepEqual(rows({ start: 'docker compose up -d && npm ci && npm run build && sleep 2' }), ['Start its services +services', 'Install what it needs [npm ci]', 'Build it [npm run build]', 'Wait 2 s [sleep 2]']);
    // Lead names them once, in the recipe
    assert.deepEqual(rows({ start, steps: ['Build and start its services', 'Update the database'] }), ['Build and start its services +services', 'Update the database [alembic upgrade head]', "Run echo 'a && b'"]);
    // Docker Compose is asked about it with the start command's own files and project name
    assert.equal(composeCommand(start), 'docker compose -f docker-compose.yml -f docker-compose.native.yml');
    assert.equal(composeCommand('npm start'), undefined);
    // Its services in the order they start, and the latest line each printed
    assert.deepEqual(composeConfig(JSON.stringify({ services: { frontend: { depends_on: { backend: { condition: 'service_started' } } }, backend: { depends_on: { db: { condition: 'service_healthy' } } }, db: {}, 'db-init': {} } }))?.map((one) => one.name), ['db', 'db-init', 'backend', 'frontend']);
    assert.deepEqual([...lastLines('db-1  | 2026-11-30T11:31:52.773Z database system is ready\nbackend-1  | INFO: Started\n')], [['db-1', { line: 'database system is ready', at: Date.parse('2026-11-30T11:31:52.773Z') }], ['backend-1', { line: 'INFO: Started', at: null }]]);
  });

  test('the steps advance as its output says, its services move through their states every read, it is Running only once its address answers, and a good start\'s time is kept', async () => {
    const port = await freePort();
    const url = `http://127.0.0.1:${port}/`;
    recipe({ start: 'docker compose -f dc.yml up --build -d && docker compose -f dc.yml run --rm backend alembic upgrade head', stop: 'docker compose -f dc.yml down', url, waitS: 20 });
    write('config.json', JSON.stringify({ services: { db: {}, 'db-init': {}, backend: { depends_on: { db: { condition: 'service_healthy' } } } } }));
    ps([]);
    // (the fake `up`: its images built, then its services created and started, each read changing)
    write(
      'up.sh',
      [
        'echo " Image tiktok-backend-dev Built"',
        'sleep 0.35',
        'echo " Container tiktok-db-1 Created"',
        `echo '[{"Service":"db","State":"running","Health":"starting"},{"Service":"db-init","State":"exited","ExitCode":0},{"Service":"backend","State":"created"}]' > "$d/ps.json"`,
        'sleep 0.35',
        `echo '[{"Service":"db","State":"running","Health":"healthy"},{"Service":"db-init","State":"exited","ExitCode":0},{"Service":"backend","State":"running","Publishers":[{"PublishedPort":8001}]}]' > "$d/ps.json"`,
        'printf "db-1  | 2026-11-30T11:31:52.773Z database system is ready to accept connections\\nbackend-1  | 2026-11-30T11:31:53.000Z INFO:     Application startup complete.\\n" > "$d/logs.txt"',
        'echo " Container tiktok-backend-1 Started"',
        'sleep 0.35',
      ].join('\n'),
    );
    write('run.sh', 'echo " Container tiktok-dev-backend-run-4e03 Created"\nsleep 0.35\n');
    const seen: { state: string | undefined; now: string | undefined; services: string; at: number }[] = [];
    let listening = 0;
    const watching = setInterval(() => {
      void runs.services(project).then((services) => {
        const view = runs.view(project);
        const now = view.run?.start?.steps.find((step) => step.state === 'now')?.name;
        seen.push({ state: view.run?.state, now, services: services.map((service) => `${service.name}:${service.state}${service.health ? `/${service.health}` : ''}`).join(' '), at: Date.now() });
        // (the address answers a little after the start command has ended)
        if (now?.startsWith('Wait for') && !listening) {
          listening = Date.now() + 150;
          setTimeout(() => void listen(port), 150);
        }
      });
    }, 25);
    const started = await runs.start(project, 'main');
    clearInterval(watching);
    const order = seen.map((one) => one.now).filter((name, index, all) => name && name !== all[index - 1]);
    assert.deepEqual(order, ['Build its images', 'Start its services', 'Update the database', `Wait for 127.0.0.1:${port} to answer`]);
    // Each service through its states, as Docker Compose said them on each read while it started
    const states = (name: string) => [...new Set(seen.map((one) => new RegExp(`${name}:(\\S+)`).exec(one.services)?.[1]).filter(Boolean))];
    assert.ok(states('db').includes('starting/starting') && states('db').at(-1) === 'running/healthy', states('db').join(' '));
    assert.ok(states('backend').includes('waiting') && states('backend').at(-1) === 'running', states('backend').join(' '));
    assert.deepEqual(states('db-init').at(-1), 'exited');
    // Running only once the address answered: never before
    assert.equal(started.run?.state, 'running');
    assert.ok(seen.filter((one) => one.state === 'running').every((one) => one.at >= listening), 'not said to run before its address answered');
    assert.ok(seen.some((one) => one.state === 'starting' && one.now?.startsWith('Wait for')), 'still Starting while it waited for its address');
    const start = started.run?.start;
    assert.deepEqual(start?.steps.map((step) => step.state), ['done', 'done', 'done', 'done']);
    assert.equal(start?.steps[0].line, 'Image tiktok-backend-dev Built');
    assert.equal(start?.steps[2].shown, 'alembic upgrade head');
    // The time of a good start is kept: the next start says how long the last one took
    assert.ok((start?.tookMs ?? 0) >= 600, String(start?.tookMs));
    assert.equal(started.run?.startedAt && started.run.startedAt >= (start?.beganAt ?? 0), true, 'when it began running, kept');
    const services = await runs.services(project);
    assert.deepEqual(services.map((service) => [service.name, service.state, service.line ?? null]), [['db', 'running', 'database system is ready to accept connections'], ['db-init', 'exited', null], ['backend', 'running', 'INFO:     Application startup complete.']]);
    write('up.sh', 'sleep 0.1');
    write('run.sh', '');
    const second = runs.start(project, 'main');
    // (the next start is under way once the first is stopped: waited for, not given a moment)
    for (const deadline = Date.now() + 10_000; (runs.view(project).run?.start?.beganAt ?? 0) <= (start?.beganAt ?? 0) && Date.now() < deadline; ) {
      await sleep(10);
    }
    assert.equal(runs.view(project).run?.start?.lastGoodMs, start?.tookMs, 'the last good start\'s time');
    await second;
  });

  test('a start that is slow says, in one line, what it still waits for: the step under way and the service silent the longest', () => {
    const start = { beganAt: 0, lastGoodMs: 46_000, tookMs: null, failure: null, note: null, steps: [{ name: 'Wait for localhost:5175 to answer', shown: null, state: 'now' as const, startedAt: 46_000, endedAt: null, line: null, services: false, address: true }] };
    const services: ProductService[] = [
      { name: 'backend', state: 'running', port: 8001, exitCode: null, line: 'INFO: Application startup complete.', lineAt: 80_000 },
      { name: 'frontend', state: 'running', port: 5175, exitCode: null, line: null, lineAt: 40_000 },
    ];
    // (46 s last time: slow past 69 s, half as long again)
    assert.equal(slowOf(start, services, 68_000, 'http://localhost:5175'), undefined);
    const slow = slowOf(start, services, 91_000, 'http://localhost:5175');
    assert.deepEqual(slow, { waitsFor: 'localhost:5175', address: true, service: 'frontend', serves: true, silentS: 51 });
    assert.equal(`Still waiting for ${slow?.waitsFor}${slow ? slowRest(slow) : ''}`, 'Still waiting for localhost:5175 to answer: frontend serves it, and has printed nothing for 51 s.');
    // (a short last start: at least 20 s more)
    assert.equal(slowOf({ ...start, lastGoodMs: 10_000 }, services, 29_000, null), undefined);
    assert.ok(slowOf({ ...start, lastGoodMs: 10_000 }, services, 31_000, null));
  });

  test('a start that fails is read by Lead before anyone is asked: its sentence, the failing service\'s last lines, and the steps it never reached', async () => {
    const port = await freePort();
    recipe({ start: 'docker compose up --build -d && docker compose run --rm backend alembic upgrade head', stop: 'docker compose down', url: `http://127.0.0.1:${port}/` });
    write('config.json', JSON.stringify({ services: { db: {}, 'native-signer': {}, backend: { depends_on: { 'native-signer': { condition: 'service_healthy' } } }, frontend: { depends_on: { backend: { condition: 'service_started' } } } } }));
    write('up.sh', 'echo " Image tiktok-backend-dev Built"\necho " Container tiktok-native-signer-1 Started"\necho "dependency failed to start: container tiktok-dev-native-signer-1 is unhealthy"');
    write('up.code', '1');
    ps([{ Service: 'db', State: 'running', Health: 'healthy' }, { Service: 'native-signer', State: 'running', Health: 'unhealthy' }, { Service: 'backend', State: 'created' }, { Service: 'frontend', State: 'created' }]);
    write('logs-native-signer.txt', 'Exception in thread "main" java.lang.UnsatisfiedLinkError: /runtime/natives/libunicorn.so\n');
    const failed = await runs.start(project, 'main');
    const failure = failed.run?.start?.failure;
    assert.equal(failed.run?.state, 'failed');
    assert.equal(failure?.what, 'native-signer never became healthy, so backend and frontend did not start.');
    assert.equal(failed.run?.reason, 'native-signer never became healthy, so backend and frontend did not start');
    assert.equal(failure?.looking, true, 'Lead is reading it');
    assert.equal(failure?.lines, 'Exception in thread "main" java.lang.UnsatisfiedLinkError: /runtime/natives/libunicorn.so');
    assert.deepEqual(failed.run?.start?.steps.map((step) => `${step.name}:${step.state}`), ['Build its images:done', 'Start its services:failed', 'Update the database:skipped', `Wait for 127.0.0.1:${port} to answer:skipped`]);
    await runs.quiet();
    const read = runs.view(project).run?.start?.failure;
    assert.deepEqual([read?.found, read?.looking], [lead, false]);
    assert.match(asked[0], /never became healthy[\s\S]*UnsatisfiedLinkError[\s\S]*Do not change anything/);
    // The services it never started are waiting, and on what
    const services = await runs.services(project);
    assert.deepEqual(services.map((service) => [service.name, service.state, service.health ?? null, service.waits?.on ?? null]), [['db', 'running', 'healthy', null], ['native-signer', 'running', 'unhealthy', null], ['backend', 'waiting', null, 'native-signer'], ['frontend', 'waiting', null, 'backend']]);
    // With no agent to read it, that is said by the page: nothing is found, and nothing waits
    lead = undefined;
    await runs.start(project, 'main');
    await runs.quiet();
    assert.deepEqual([runs.view(project).run?.start?.failure?.found, runs.view(project).run?.start?.failure?.looking], [null, false]);
  });

  test('a failed start is about the code it ran on: a merge touching what failed starts it again by itself, in place of the box, said in one line; a merge of docs alone leaves the box, saying it is from before; the box says when it failed', async () => {
    // tiktok, 2026-11-30: "bind source path does not exist: …/.secrets/database_url_api" at 20:56; Side Requests 09 fixed it, merged at 21:24
    const port = await freePort();
    recipe({ start: 'docker compose up -d', stop: 'docker compose down', url: `http://127.0.0.1:${port}/` });
    write('config.json', JSON.stringify({ services: { db: {}, backend: {} } }));
    write('up.sh', `echo "Error response from daemon: invalid mount config for type bind: bind source path does not exist: ${project}/.secrets/database_url_api"`);
    write('up.code', '1');
    ps([{ Service: 'db', State: 'running' }, { Service: 'backend', State: 'created' }]);
    const failed = await runs.start(project, 'main');
    await runs.quiet();
    const start = failed.run?.start;
    assert.equal(failed.run?.state, 'failed');
    assert.equal(failedWhen(start as never), `at step 1 of 2 · at ${hourOf(start?.failure?.at ?? 0)}`, 'the box says when it failed');
    assert.match(asked[0], /never tell them to run a command, edit a file or add files by hand/);
    const said: string[] = [];
    const state = new Map<string, unknown>();
    const refresh = new ProductRefresh({ product: runs, commands: new ShellCommandRunner(new NodeProcessSpawner(), { track: () => undefined } as unknown as ProcessRegistry, 'none'), log: { info: () => undefined, warn: () => undefined, error: () => undefined } as never, now: () => Date.now(), state: { get: <T>(key: string) => state.get(key) as T | undefined, set: (key, value) => void state.set(key, value) }, said: (_project, _id, text) => void said.push(text), answers: async () => true, timing: { settleMs: 10, answerMs: 5 } });
    // A merge of docs alone: nothing in it touches this, so the box stays, and says so
    refresh.merged(project, { runId: 'r8', label: '08', files: ['docs/notes.md'] });
    await sleep(60);
    await refresh.quiet();
    const kept = runs.view(project).run?.start?.failure;
    assert.equal(runs.view(project).run?.state, 'failed');
    assert.equal(kept?.before?.after, '08');
    assert.equal(staleSaid(kept?.before as { after: string; at: number }), `From before 08 merged at ${hourOf(kept?.before?.at ?? 0)}; nothing in that change touches this.`);
    assert.deepEqual(said, []);
    // The fix merges: its compose file changed, so it is started again by itself, and its new start takes the box's place
    fs.rmSync(path.join(fake, 'up.sh'));
    write('up.code', '0');
    ps([{ Service: 'db', State: 'running' }, { Service: 'backend', State: 'running' }]);
    await listen(port);
    refresh.merged(project, { runId: 'r9', label: '09', files: ['docker-compose.yml', 'scripts/dev/secrets.sh'] });
    await sleep(60);
    await refresh.quiet();
    await runs.quiet();
    assert.equal(runs.view(project).run?.state, 'running');
    assert.equal(runs.view(project).run?.start?.failure ?? null, null);
    assert.deepEqual(said, ['Started again after 09 merged: running']);
    refresh.stop();
  });

  test('its port held by its own containers left from an earlier start: they are stopped, it starts, and that is said', async () => {
    const port = await freePort();
    recipe({ start: 'docker compose up -d', stop: 'docker compose down', url: `http://127.0.0.1:${port}/` });
    write('config.json', JSON.stringify({ services: { frontend: {} } }));
    ps([{ Service: 'frontend', State: 'running', Publishers: [{ PublishedPort: port }] }]);
    // (the fake `down` takes its containers away: the port is free once it has run)
    Object.defineProperty(ports, port, { get: () => (fs.existsSync(path.join(fake, 'downs.log')) ? undefined : { pid: '901', command: 'com.docker.backend' }), enumerable: true, configurable: true });
    write('up.sh', `echo '[{"Service":"frontend","State":"running"}]' > "$d/ps.json"`);
    await listen(port);
    const view = await runs.start(project, 'main');
    assert.equal(view.run?.state, 'running');
    assert.equal(fs.readFileSync(path.join(fake, 'downs.log'), 'utf8').trim(), 'down');
    assert.deepEqual(view.run?.start?.steps.map((step) => `${step.name}:${step.state}`), ['Stop its own containers left from an earlier start:done', 'Start its services:done', `Wait for 127.0.0.1:${port} to answer:done`]);
    assert.equal(view.run?.start?.note, `Relay stopped tiktok's own containers left from an earlier start: they held port ${port}. Then it started tiktok again.`);
  });

  test('its port held by another program: nothing is started, the program and its process are named, and the owner decides', async () => {
    recipe({ start: 'docker compose up -d && docker compose run backend alembic upgrade head', stop: 'docker compose down', url: 'http://localhost:5175' });
    ps([]);
    ports[5175] = { pid: '4242', command: 'node' };
    const view = await runs.start(project, 'main');
    const failure = view.run?.start?.failure;
    assert.deepEqual([view.run?.state, failure?.kind, failure?.what, failure?.holder], ['failed', 'port', 'Port 5175 is already in use by another program.', { port: 5175, pid: '4242', command: 'node' }]);
    assert.deepEqual(view.run?.start?.steps.map((step) => `${step.name}:${step.state}`), ['Check localhost:5175 is free:failed', 'Start its services:skipped', 'Update the database:skipped', 'Wait for localhost:5175 to answer:skipped']);
    assert.doesNotMatch(calls(), /\bup\b|\brun\b/, 'nothing of it was started');
    assert.equal(fs.existsSync(path.join(fake, 'downs.log')), false, 'and nothing of the other program stopped');
    await runs.quiet();
    assert.deepEqual(asked, [], 'Relay found it: no agent is asked');
  });

  test('Relay\'s own run is looked at again: stopped outside Relay (nothing answers, no service runs), it is Stopped with when it was last seen up; answering, it is Running and not "started outside"; started outside with no run of Relay\'s, it is', async () => {
    const port = await freePort();
    recipe({ start: 'docker compose up -d', stop: 'docker compose down', url: `http://127.0.0.1:${port}/` });
    write('config.json', JSON.stringify({ services: { web: {} } }));
    write('up.sh', `echo '[{"Service":"web","State":"running"}]' > "$d/ps.json"`);
    // Started outside, with no run of Relay's own: running, started outside Relay
    ps([{ Service: 'web', State: 'running' }]);
    assert.deepEqual([(await runs.seen(project)).run?.state, (await runs.seen(project)).run?.outside], ['running', true]);
    fs.rmSync(path.join(fake, 'ps.json'));
    await listen(port);
    const own = await runs.start(project, 'main');
    assert.equal(own.run?.state, 'running');
    // Relay's own, and it answers: running, and Relay's
    ports[port] = { pid: '77', command: 'node' };
    assert.deepEqual([(await runs.seen(project)).run?.state, (await runs.seen(project)).run?.outside], ['running', undefined]);
    const seenUp = Date.now();
    // Stopped by hand while Relay was closed: nothing answers and no service runs. Stopped, with when it was last seen up
    delete ports[port];
    fs.rmSync(path.join(fake, 'ps.json'));
    const gone = (await runs.seen(project)).run;
    assert.equal(gone?.state, 'stopped');
    assert.ok(gone?.goneAt && gone.goneAt <= seenUp + 50 && gone.goneAt >= (own.run?.startedAt ?? 0), String(gone?.goneAt));
    assert.equal(gone?.outside, undefined);
    assert.equal(gone?.start?.failure ?? null, null, 'nothing failed');
    // (and at the engine's start: every run said to be running is looked at again)
    await runs.start(project, 'main');
    fs.rmSync(path.join(fake, 'ps.json'));
    await runs.lookAgainAll();
    assert.equal(runs.view(project).run?.state, 'stopped');
  });

  test('how it runs is saved only once it is checked (Docker Compose reads it), the one before is kept; a restart with a new command that fails puts it back and says so', async () => {
    const port = await freePort();
    const before = { start: 'docker compose up -d', stop: 'docker compose down', url: `http://127.0.0.1:${port}/` };
    recipe(before);
    // A compose file it names that is not there: refused before Docker Compose is asked
    assert.deepEqual(await runs.saveRecipe(project, { ...before, start: 'docker compose -f missing.yml up -d' }), { problem: 'It names missing.yml, which is not in the project.', field: 'start' });
    assert.doesNotMatch(calls(), /-f missing.yml config -q/);
    // Docker Compose cannot read it: refused, with its own words, on its field
    fs.writeFileSync(path.join(project, 'bad.yml'), 'services: [\n');
    fs.writeFileSync(path.join(project, 'dc.yml'), 'services: {}\n');
    write('config-bad.txt', 'yaml: line 2: did not find expected node content\n');
    assert.deepEqual(await runs.saveRecipe(project, { ...before, start: 'docker compose -f bad.yml up -d' }), { problem: 'Docker Compose cannot read it: yaml: line 2: did not find expected node content.', field: 'start' });
    assert.match(calls(), /-f bad.yml config -q/);
    fs.rmSync(path.join(fake, 'config-bad.txt'));
    assert.deepEqual(await runs.saveRecipe(project, { ...before, stop: './scripts/stop.sh' }), { problem: 'It names ./scripts/stop.sh, which is not in the project.', field: 'stop' });
    assert.deepEqual(await runs.saveRecipe(project, { ...before, url: 'localhost 5175' }), { problem: 'The address must be a web address, like http://localhost:3000.', field: 'url' });
    assert.deepEqual(runs.recipe(project).recipe, before, 'nothing refused was saved');
    // A good one is kept
    const next = { ...before, start: 'docker compose -f dc.yml up -d && false' };
    assert.deepEqual(await runs.saveRecipe(project, next), { problem: null });
    assert.deepEqual(runs.recipe(project).recipe, next);
    // Restarted with it, and it fails: the one before is put back, and the failure says so
    write('config.json', JSON.stringify({ services: { web: {} } }));
    const failed = await runs.startNew(project);
    assert.equal(failed.run?.state, 'failed');
    assert.deepEqual(runs.recipe(project).recipe, before);
    assert.equal(failed.run?.start?.note, 'The new start command did not start it, so Relay put the one before back. Start it again to run it as it was.');
  });

  test('restoring the 10th (oldest) backup does not prune it during the pre-restore backup', async () => {
    const dataFile = path.join(project, 'data.txt');
    recipe({ start: 'true', stop: 'true', content: ['data.txt'] });
    const ids: string[] = [];
    for (let i = 1; i <= 10; i++) {
      fs.writeFileSync(dataFile, `version-${i}`);
      const problem = await runs.backup(project, `backup ${i}`, (id) => ids.push(id));
      assert.equal(problem, null);
    }
    assert.equal(runs.backups(project).length, 10);
    const oldest = ids[0];
    fs.writeFileSync(dataFile, 'corrupted');
    const problem = await runs.restore(project, oldest);
    assert.equal(problem, null);
    assert.equal(fs.readFileSync(dataFile, 'utf8'), 'version-1');
  });
});

/** (kept for the types: a view is what the page reads) */
export type Seen = ProductView;
