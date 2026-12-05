import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { ScriptedCommands, TestWorld } from '../testing/harness';
import type { ProductView } from '../../shared/contracts/product';
import { composeServices } from './ProductRuns';

suite('Product runs: backups, Compose and whether it is up', function () {
  this.timeout(60000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  setup(async () => {
    world = new TestWorld();
    world.ticking = true;
    fs.mkdirSync(path.join(world.dir, 'ws', '.relay'), { recursive: true });
    // (as git names it: on macOS the temporary folder is reached through a link)
    repo = fs.realpathSync(path.join(world.dir, 'ws'));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    git('config', 'user.email', 'test@localhost');
    git('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(repo, '.relay', 'rules.md'), '# Rules\n\ncheck-command: ./run-checks\n');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
  });
  teardown(() => world.shutdown());

  test("the owner's data is backed up, kept to the last 10, and restored: the data as it was just before is backed up first", async () => {
    world.commands = new ScriptedCommands(Array.from({ length: 40 }, () => ({ code: 0 })));
    runtime = await world.start();
    fs.writeFileSync(path.join(repo, '.relay', 'run.json'), JSON.stringify({ start: 'npm start', stop: 'npm stop', content: ['data'] }));
    fs.mkdirSync(path.join(repo, 'data'));
    fs.writeFileSync(path.join(repo, 'data', 'app.db'), 'version one\n');
    const get = async () => value((await runtime.request('product.get', { project: repo })) as Outcome<ProductView>);
    assert.deepEqual(value((await runtime.request('product.backup', { project: repo })) as Outcome<{ problem: string | null }>), { problem: null });
    const first = (await get()).backups?.[0];
    assert.equal(first?.why, 'Backed up when you asked');
    assert.ok((first?.bytes ?? 0) > 0);
    fs.writeFileSync(path.join(repo, 'data', 'app.db'), 'version two, damaged\n');
    assert.deepEqual(value((await runtime.request('product.restore', { project: repo, id: first?.id as string })) as Outcome<{ problem: string | null }>), { problem: null });
    assert.equal(fs.readFileSync(path.join(repo, 'data', 'app.db'), 'utf8'), 'version one\n');
    const after = (await get()).backups ?? [];
    assert.equal(after[0].why, 'Your data as it was before a restore', 'the restore itself can be undone');
    for (let n = 0; n < 12; n++) {
      await runtime.request('product.backup', { project: repo });
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.equal((await get()).backups?.length, 10, 'the last 10 are kept');
  });

  test('two backups in the same millisecond each get a folder of their own, and a restore brings back the one asked for', async () => {
    world.commands = new ScriptedCommands(Array.from({ length: 10 }, () => ({ code: 0 })));
    runtime = await world.start();
    fs.writeFileSync(path.join(repo, '.relay', 'run.json'), JSON.stringify({ start: 'npm start', stop: 'npm stop', content: ['data'] }));
    fs.mkdirSync(path.join(repo, 'data'));
    fs.writeFileSync(path.join(repo, 'data', 'app.db'), 'version one\n');
    const get = async () => value((await runtime.request('product.get', { project: repo })) as Outcome<ProductView>);
    const realNow = Date.now;
    const frozen = realNow();
    Date.now = () => frozen;
    try {
      await runtime.request('product.backup', { project: repo });
      const first = (await get()).backups?.[0];
      fs.writeFileSync(path.join(repo, 'data', 'app.db'), 'version two, damaged\n');
      // (the restore backs up the damaged data first, in the same millisecond as the backup it restores)
      assert.deepEqual(value((await runtime.request('product.restore', { project: repo, id: first?.id as string })) as Outcome<{ problem: string | null }>), { problem: null });
      assert.equal(fs.readFileSync(path.join(repo, 'data', 'app.db'), 'utf8'), 'version one\n');
      const after = (await get()).backups ?? [];
      assert.equal(new Set(after.map((backup) => backup.id)).size, 2, 'two folders');
      assert.equal(after[0].why, 'Your data as it was before a restore', 'the one made second is listed first');
    } finally {
      Date.now = realNow;
    }
  });

  test("Docker Compose's list of services is read as each service's state and port, in either of its formats", () => {
    const lines = '{"Service":"db","State":"running","Publishers":[{"PublishedPort":5432}],"ExitCode":0}\n{"Service":"backup-trial","State":"exited","Publishers":[],"ExitCode":1}\n';
    assert.deepEqual(composeServices(lines), [
      { name: 'db', state: 'running', port: 5432, exitCode: null },
      { name: 'backup-trial', state: 'exited', port: null, exitCode: 1 },
    ]);
    assert.deepEqual(composeServices('[{"Service":"web","State":"running","Publishers":[{"PublishedPort":0},{"PublishedPort":3000}]}]'), [{ name: 'web', state: 'running', port: 3000, exitCode: null }]);
    assert.deepEqual(composeServices('no such service'), []);
  });

  test('whether the product is up is one rule (the owner, 2026-11-30): one started outside Relay is running and says so, and is stopped with the project\'s stop command; one that command does not stop is still said to run; services left up by a failed start of Relay\'s own are not "running"', async () => {
    // The project's commands, scripted by what is asked: what Docker Compose lists, and everything else passing
    const calls: { cwd: string; command: string }[] = [];
    let listed: Record<string, unknown>[] = [];
    let starts = 0;
    world.commands = {
      run: async ({ cwd, command }: { cwd: string; command: string }) => {
        calls.push({ cwd, command });
        if (command.startsWith('docker compose ps')) {
          return { code: 0, timedOut: false, tail: JSON.stringify(listed) };
        }
        if (command === 'docker compose down') {
          listed = listed.map((row) => ({ ...row, State: 'exited', ExitCode: 0 }));
        }
        return { code: command === 'docker compose up -d' ? starts : 0, timedOut: false, tail: command === 'docker compose up -d' && starts ? 'Error: backend is unhealthy\n' : '' };
      },
    } as never;
    runtime = await world.start();
    const get = async () => value((await runtime.request('product.get', { project: repo })) as Outcome<ProductView>);
    const changes: string[] = [];
    runtime.onChange((event) => event.table === 'product_runs' && changes.push(event.op));

    // 1. Docker Compose, started in a terminal before Relay was opened: Relay has no run of its own, and its services are up
    fs.writeFileSync(path.join(repo, '.relay', 'run.json'), JSON.stringify({ start: 'docker compose up -d', stop: 'docker compose down', url: 'http://localhost:5175' }));
    assert.equal((await get()).run, null, 'nothing is up: not running');
    assert.equal(await runtime.product.isRunning(repo), false);
    listed = [{ Service: 'backend', State: 'running', Publishers: [{ PublishedPort: 8001 }] }, { Service: 'db', State: 'running' }, { Service: 'db-init', State: 'exited', ExitCode: 0 }];
    assert.deepEqual((await get()).run, { target: 'main', state: 'running', url: 'http://localhost:5175', reason: null, copied: false, startedAt: 0, outside: true });
    assert.equal(await runtime.product.isRunning(repo), true, 'the backup before a merge asks the same rule');
    assert.deepEqual(runtime.product.view(repo).run?.outside, true, 'and what is shown without looking again says the same');
    assert.equal(changes.length, 1, 'told once, when it was first seen up: the screens read it again');
    await get();
    assert.equal(changes.length, 1, 'not told again while nothing changed');
    assert.deepEqual(value((await runtime.request('product.services', { project: repo })) as Outcome<{ name: string; state: string; exitCode: number | null }[]>).map((service) => [service.name, service.state, service.exitCode]), [['backend', 'running', null], ['db', 'running', null], ['db-init', 'exited', 0]]);
    // Stop: its own stop command, from the project's folder; it is looked at again, and is stopped
    calls.length = 0;
    const stopped = value((await runtime.request('product.stop', { project: repo })) as Outcome<ProductView>);
    assert.deepEqual(calls.filter((call) => !call.command.startsWith('docker compose ps')), [{ cwd: repo, command: 'docker compose down' }]);
    assert.deepEqual([stopped.run?.state, stopped.run?.outside, await runtime.product.isRunning(repo)], ['stopped', undefined, false]);

    // 2. A start of Relay's own that failed and left a service up: that is not the product running, though there is
    // live data (the backup rule still counts it as up). With its address answering, it is running
    starts = 1;
    listed = [{ Service: 'db', State: 'running' }, { Service: 'backend', State: 'exited', ExitCode: 1 }];
    const failed = value((await runtime.request('product.start', { project: repo, target: 'main' })) as Outcome<ProductView>);
    // (what failed, said by the start's one rule: the service Docker Compose says stopped, `failureWhat`)
    assert.deepEqual([failed.run?.state, failed.run?.reason], ['failed', 'backend stopped with exit code 1']);
    assert.deepEqual([(await get()).run?.state, (await get()).run?.outside, await runtime.product.isRunning(repo)], ['failed', undefined, true]);
    world.ports[5175] = { pid: '4242', command: 'node' };
    assert.deepEqual([(await get()).run?.state, (await get()).run?.outside], ['running', true]);
    delete world.ports[5175];
    listed = [];

    // 3. Not Docker: something answers at its address (npm start in a terminal). It is one service, "app", running.
    // Its stop command runs and does not stop it: the answer says it is still up, started outside Relay
    fs.writeFileSync(path.join(repo, '.relay', 'run.json'), JSON.stringify({ start: 'npm start', stop: 'npm stop', url: 'http://localhost:5199' }));
    await runtime.request('product.stop', { project: repo });
    assert.equal((await get()).run?.state, 'stopped');
    world.ports[5199] = { pid: '77', command: 'node' };
    assert.deepEqual([(await get()).run?.state, (await get()).run?.outside, (await get()).run?.url], ['running', true, 'http://localhost:5199']);
    assert.deepEqual(value((await runtime.request('product.services', { project: repo })) as Outcome<unknown[]>), [{ name: 'app', state: 'running', port: 5199, exitCode: null }]);
    calls.length = 0;
    const still = value((await runtime.request('product.stop', { project: repo })) as Outcome<ProductView>);
    assert.deepEqual(calls, [{ cwd: repo, command: 'npm stop' }]);
    assert.deepEqual([still.run?.state, still.run?.outside], ['running', true]);
    // Stopped where it was started: not running, and Start is Relay's again
    delete world.ports[5199];
    assert.deepEqual([(await get()).run?.state, (await get()).run?.outside], ['stopped', undefined]);
    // Relay's own run is Relay's: never said to be started outside
    const own = value((await runtime.request('product.start', { project: repo, target: 'main' })) as Outcome<ProductView>);
    world.ports[5199] = { pid: '78', command: 'node' };
    assert.deepEqual([own.run?.state, (await get()).run?.outside, (await get()).run?.startedAt === own.run?.startedAt], ['running', undefined, true]);
  });
});
