import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { describeTools } from '../orchestration/tools';
import type { McpServerSpec } from '../runners/RunnerAdapter';
import { TestWorld } from '../testing/harness';
import { toolListPath } from './sessions';

suite("A chat's tool-server is handed its list of tools", function () {
  this.timeout(20000);
  let world: TestWorld;
  setup(() => {
    world = new TestWorld();
    // (test files run side by side under one Relay home, where another world's chat id-1 removes tool-lists/id-1.json)
    const counted = world.ids.next;
    world.ids.next = () => `tool-list-${counted()}`;
  });
  teardown(() => world.shutdown());

  test('the list is written before the session request names it, and removed when the chat closes', async () => {
    const runtime = await world.start();
    // (what the session request carries, and whether its list was on disk as the request was made)
    const requested: { servers: McpServerSpec[]; written: boolean }[] = [];
    const serversFor = runtime.sessions.deps.mcpServersFor!;
    runtime.sessions.deps.mcpServersFor = (session) => {
      const servers = serversFor(session);
      requested.push({ servers, written: fs.existsSync(toolListPath(runtime, session.id)) });
      return servers;
    };
    const opened = await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir });
    assert.ok(opened.ok);
    const session = opened.value;
    const file = toolListPath(runtime, session.id);

    const relay = requested[0].servers.find((server) => server.name === 'relay');
    assert.equal(relay?.env?.RELAY_TOOLS, file);
    assert.equal(requested[0].written, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), describeTools(runtime.tools, session.id));

    assert.ok((await runtime.sessions.close(session.id)).ok);
    assert.equal(fs.existsSync(file), false);
  });
});
