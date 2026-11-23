import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { RelayExtensionApi } from '../extension';

/**
 * The host wiring, in a real extension host: the engine starts, the surfaces are registered, and a
 * chat can be driven end to end on a runner (the scripted fake), including a call to Relay's own
 * tools the way a runner's MCP server makes it. Everything else is tested in plain Node.
 */
suite('Host wiring', function () {
  this.timeout(90000);
  let folder: string;
  let previous: unknown;

  suiteSetup(async () => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-host-test-'));
    previous = vscode.workspace.getConfiguration('relay').inspect('agents')?.globalValue;
    // The one runner of this test: the scripted fake, run by VS Code's own binary as plain Node
    await vscode.workspace.getConfiguration('relay').update(
      'agents',
      { Fake: { command: process.execPath, args: [path.join(__dirname, '..', 'runtime', 'testing', 'fakeAcpAgent.js')], env: { ELECTRON_RUN_AS_NODE: '1' } } },
      vscode.ConfigurationTarget.Global,
    );
  });
  suiteTeardown(async () => {
    await vscode.workspace.getConfiguration('relay').update('agents', previous, vscode.ConfigurationTarget.Global);
    fs.rmSync(folder, { recursive: true, force: true });
  });

  test('the engine starts with the extension and its commands are registered', async () => {
    const extension = vscode.extensions.getExtension<RelayExtensionApi>('shepless.relay');
    assert.ok(extension, 'the extension is installed in the test host');
    const api = await extension.activate();
    await api.ready;
    assert.ok(api.runtime, 'the runtime started');
    assert.ok(api.runtime.schemaVersion >= 6);
    assert.match(api.runtime.toolEndpoint.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    const commands = await vscode.commands.getCommands(true);
    for (const command of ['relay.chat.new', 'relay.chat.open', 'relay.settings.open', 'relay.slice.start', 'relay.notes.send', 'relay.launcher.focus', 'relay.cockpit.open', 'relay.cockpit.popOut', 'relay.cockpit.focus']) {
      assert.ok(commands.includes(command), `${command} is registered`);
    }
    // Nothing of the old chat is left: no proposed API is asked for
    assert.deepStrictEqual(extension.packageJSON.enabledApiProposals ?? [], []);
  });

  test('a chat runs on a runner end to end, and the runner reaches Relay\'s tools', async () => {
    const api = await (vscode.extensions.getExtension<RelayExtensionApi>('shepless.relay') as vscode.Extension<RelayExtensionApi>).activate();
    const runtime = api.runtime;
    assert.ok(runtime);
    const agents = await runtime.request('agents.list', {});
    assert.ok(agents.ok && agents.value.some((agent) => agent.name === 'Fake'), 'the agent from relay.agents is offered');

    const opened = await runtime.request('session.open', { agentName: 'Fake', cwd: folder });
    assert.ok(opened.ok, JSON.stringify(opened));
    const sessionId = opened.value.id;
    try {
      const steps = { steps: [{ say: 'Hello from the runner. ' }, { relay: { tool: 'run_create', args: { objective: 'from the host test' } } }] };
      const sent = await runtime.request('session.send', { sessionId, text: JSON.stringify(steps) });
      assert.ok(sent.ok, JSON.stringify(sent));
      await runtime.sessions.settled(sessionId);

      const transcript = await runtime.request('session.transcript', { sessionId });
      assert.ok(transcript.ok);
      const said = transcript.value.items.filter((item) => item.kind === 'assistant_message').map((item) => String(item.payload.text)).join('');
      assert.match(said, /^Hello from the runner\. run_create: \{"runId":"[^"]+","state":"active"/);
      assert.deepStrictEqual(transcript.value.turns.map((turn) => [turn.source, turn.state]), [['user', 'ended']]);
      const runs = await runtime.request('runs.list', {});
      assert.ok(runs.ok && runs.value.some((run) => run.objective === 'from the host test' && run.coordinatorSessionId === sessionId));

      // Relay's own actions are offered to agents as tools from the moment the extension is up: asked through
      // the tool, the host answers (here, that this window has no project open)
      const { callTool } = await import('../runtime/orchestration/tools');
      assert.deepStrictEqual(await callTool(runtime.tools, sessionId, 'roadmap_item', { milestone: 'M1' }), { text: 'Refused: no project folder is open', isError: true });
      assert.match((await callTool(runtime.tools, sessionId, 'show_file', { path: 'nowhere/mockup.html' })).text, /^Refused: there is no file nowhere\/mockup\.html\. Looked in: /);
      assert.deepStrictEqual(await callTool(runtime.tools, sessionId, 'relay_health', {}), { text: 'Relay has noticed nothing wrong with itself.', isError: false });

      // The chat opens in a tab, and it is at rest
      await vscode.commands.executeCommand('relay.chat.open', sessionId);
      assert.equal(runtime.journal.getSession(sessionId)?.state, 'idle');
    } finally {
      const closed = await runtime.request('session.close', { sessionId });
      assert.ok(closed.ok && closed.value.state === 'stopped');
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    }
    // Closing the session left none of its processes behind
    assert.deepStrictEqual(runtime.orchestration.listProcesses({ sessionId }).map((process) => process.state).filter((state) => state !== 'exited'), []);
  });
});
