import * as assert from 'assert';

import { AgentManager } from '../core/AgentManager';
import { ConnectionManager } from '../core/ConnectionManager';
import { SessionManager } from '../core/SessionManager';
import { SessionUpdateHandler } from '../handlers/SessionUpdateHandler';
import { isReserved, onInstanceReleased, releaseInstance, reserveInstance, type AgentConfigEntry } from '../config/AgentConfig';
import type { AgentDefinition } from '../team/AgentDefinitions';

/**
 * A runner change in an agent file, against real SessionManager and AgentManager state: the
 * processes are real (`sleep`), started as Relay starts runners; nothing speaks ACP to them.
 */
suite('Agent files: processes left on an old runner', () => {
  let agents: AgentManager;
  let sessions: SessionManager;
  /** The runner each agent file names now (tests change it). */
  let files: Record<string, string>;
  const currentRunner = (a: string) => files[a];
  const running = () => agents.getRunningAgents().map(a => a.name).sort();
  const busy = (name: string, on: boolean) => {
    const map = (sessions as unknown as { busy: Map<string, number> }).busy;
    if (on) { map.set(name, 1); } else { map.delete(name); }
  };
  const start = (name: string, runner: string) => {
    const config: AgentConfigEntry = { command: 'sleep', args: ['60'], definition: { name: name.replace(/[#@].*$/, ''), agent: runner } as AgentDefinition };
    return agents.spawnAgent(name, config);
  };

  setup(() => {
    agents = new AgentManager();
    const updates = new SessionUpdateHandler();
    sessions = new SessionManager(agents, new ConnectionManager(updates), updates);
    files = { Lead: 'Claude Code', Writer: 'Claude Code' };
  });
  teardown(() => agents.killAll());

  test('detached, reserved and busy instances: free ones stop now, the others once they finish', () => {
    // Lead: the chat's process; Lead#2: a hand-off's detached instance (in no agentSessions entry);
    // Lead#3: claimed by a chat still setting up; Lead#4: a prompt running; Lead@Codex: a runner copy
    const lead = start('Lead', 'Claude Code');
    (sessions as unknown as { agentSessions: Map<string, string> }).agentSessions.set('Lead', 's1');
    (sessions as unknown as { sessions: Map<string, unknown> }).sessions.set('s1', { sessionId: 's1', agentName: 'Lead', agentId: lead.id });
    start('Lead#2', 'Claude Code');
    start('Lead#3', 'Claude Code');
    start('Lead#4', 'Claude Code');
    start('Lead@Codex', 'Codex');
    start('Writer', 'Claude Code');
    reserveInstance('Lead#3');
    busy('Lead#4', true);
    const released: string[] = [];
    const unsubscribe = onInstanceReleased(n => released.push(n));
    try {
      assert.deepStrictEqual(sessions.retireStaleRunners(isReserved, currentRunner), [], 'nothing changed: nothing stopped');

      files.Lead = 'Codex';
      assert.deepStrictEqual(sessions.staleRunners(isReserved, currentRunner), { stop: ['Lead', 'Lead#2'], wait: ['Lead#3', 'Lead#4'] });
      assert.deepStrictEqual(sessions.retireStaleRunners(isReserved, currentRunner), ['Lead', 'Lead#2']);
      assert.deepStrictEqual(running(), ['Lead#3', 'Lead#4', 'Lead@Codex', 'Writer']);
      assert.strictEqual(sessions.getAgentSession('Lead'), undefined, 'the chat reconnects on its next message');

      // The busy one finished its turn and the claim ended: both go, with no further file change
      busy('Lead#4', false);
      releaseInstance('Lead#3');
      assert.deepStrictEqual(released, ['Lead#3']);
      assert.deepStrictEqual(sessions.retireStaleRunners(isReserved, currentRunner), ['Lead#3', 'Lead#4']);
      assert.deepStrictEqual(running(), ['Lead@Codex', 'Writer']);
    } finally {
      unsubscribe();
      if (isReserved('Lead#3')) { releaseInstance('Lead#3'); }
    }
  });

  test('a free process on the old runner is never reused; a busy one is reused once and retired after', () => {
    start('Lead#2', 'Claude Code');
    start('Coder', 'Claude Code');
    files.Lead = 'Codex';
    files.Coder = 'Claude Code';
    assert.strictEqual(sessions.retireIfStale('Coder', currentRunner), false, 'same runner: reused');
    busy('Lead#2', true);
    assert.strictEqual(sessions.retireIfStale('Lead#2', currentRunner), false, 'a prompt runs: kept');
    assert.deepStrictEqual(running(), ['Coder', 'Lead#2']);
    busy('Lead#2', false);
    assert.strictEqual(sessions.retireIfStale('Lead#2', currentRunner), true);
    assert.deepStrictEqual(running(), ['Coder']);
    assert.strictEqual(sessions.retireIfStale('Lead@Claude Code', currentRunner), false, 'a runner copy is never stale');
  });

  test('a claimed process between rounds, or one still connecting or spawning, is never stopped before reuse', () => {
    start('Coder', 'Claude Code');
    files.Coder = 'Codex';
    // (a review loop holds Coder's detached session while the check and critic run: not busy, but claimed)
    reserveInstance('Coder');
    try {
      assert.strictEqual(sessions.retireIfStale('Coder', currentRunner), false, 'claimed: kept');
      assert.deepStrictEqual(running(), ['Coder']);
    } finally { releaseInstance('Coder'); }
    const inFlight = sessions as unknown as { connecting: Map<string, Promise<unknown>>; spawning: Map<string, Promise<unknown>> };
    for (const map of [inFlight.connecting, inFlight.spawning]) {
      map.set('Coder', new Promise(() => undefined));
      assert.strictEqual(sessions.retireIfStale('Coder', currentRunner), false, 'in flight: kept');
      assert.deepStrictEqual(sessions.staleRunners(isReserved, currentRunner), { stop: [], wait: ['Coder'] });
      map.delete('Coder');
    }
    assert.strictEqual(sessions.retireIfStale('Coder', currentRunner), true, 'free at last');
    assert.deepStrictEqual(running(), []);
  });

  test('an agent deleted while busy and restored with another runner is still retired', () => {
    start('Writer', 'Claude Code');
    busy('Writer', true);
    delete files.Writer;
    assert.deepStrictEqual(sessions.staleRunners(isReserved, currentRunner), { stop: [], wait: ['Writer'] });
    files.Writer = 'Antigravity'; // (restored by Reset Agent to Default, whose runner differs)
    busy('Writer', false);
    assert.deepStrictEqual(sessions.retireStaleRunners(isReserved, currentRunner), ['Writer']);
    assert.deepStrictEqual(running(), []);
  });

  test('an agent deleted and restored on the same runner keeps its process', () => {
    start('Writer', 'Claude Code');
    delete files.Writer;
    files.Writer = 'Claude Code';
    assert.deepStrictEqual(sessions.retireStaleRunners(isReserved, currentRunner), []);
    assert.deepStrictEqual(running(), ['Writer']);
  });
});
