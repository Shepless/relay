import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Runtime } from '../../runtime/Runtime';
import { midStepOf, QUIT_CEILING_MS, quitDecision, QuitWaiter, waitingSaid, type MidStep } from './quitWait';

suite('Waiting to quit for an update never waits for ever', () => {
  /** A waiter on a clock of its own: `busy` says who is mid-step at each look. */
  const waiter = (busy: () => MidStep[]) => {
    const said: (string | undefined)[] = [];
    const logged: [string, Record<string, unknown>][] = [];
    const queue: (() => void)[] = [];
    let now = 1_000_000;
    let quits = 0;
    const one = new QuitWaiter({ busy: async () => busy(), quit: () => void quits++, tell: (text) => void said.push(text), log: (event, facts) => void logged.push([event, facts]), now: () => now, later: (run) => void queue.push(run) });
    return {
      one,
      said,
      logged,
      quits: () => quits,
      /** A second passes, and the next look is made. */
      async tick(ms = 1000) {
        now += ms;
        queue.shift()?.();
        await new Promise((resolve) => setImmediate(resolve));
      },
    };
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  test('an engine that does not answer counts as nobody mid-step, and is named to be logged: it never holds the quit', async () => {
    const { steps, silent } = midStepOf([{ project: 'wan-editor', steps: null }, { project: 'tiktok', steps: [] }]);
    assert.deepEqual([steps, silent], [[], ['wan-editor']]);
    assert.equal(quitDecision({ since: 0, now: 1, steps }), 'quit');
    // (the waiter quits at its first look)
    const w = waiter(() => midStepOf([{ project: 'wan-editor', steps: null }]).steps);
    w.one.start();
    await settle();
    assert.deepEqual([w.quits(), w.logged.map(([event]) => event)], [1, ['quit.idle']]);
  });

  test('a chat only recorded as working, with no agent process, is nobody mid-step', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-quit-'));
    const runtime = new Runtime({ storePath: path.join(dir, 'relay.db') });
    try {
      const chat = runtime.journal.createSession({ agentName: 'Coder', runnerKind: 'generic', cwd: dir });
      runtime.journal.setSessionState(chat.id, 'idle');
      runtime.journal.setSessionState(chat.id, 'working');
      runtime.journal.createTurn({ sessionId: chat.id, source: 'user' });
      assert.equal(runtime.journal.countWorking(), 1, 'the record says working');
      assert.deepEqual(runtime.sessions.midStep(), [], 'but nobody is mid-step: there is no agent process');
    } finally {
      runtime.close();
    }
  });

  test('it waits while an agent is mid-step, saying who for; past the ceiling it quits anyway', async () => {
    const w = waiter(() => [{ agent: 'Coder', project: 'wan-editor' }]);
    w.one.start();
    await settle();
    assert.deepEqual([w.quits(), w.said.at(-1)], [0, 'Updating once Coder in wan-editor finishes its step']);
    await w.tick(QUIT_CEILING_MS / 2);
    assert.equal(w.quits(), 0);
    await w.tick(QUIT_CEILING_MS / 2);
    assert.deepEqual([w.quits(), w.logged.at(-1)?.[0], w.logged.at(-1)?.[1].waitedMs], [1, 'quit.ceiling', QUIT_CEILING_MS]);
    assert.equal(quitDecision({ since: 0, now: QUIT_CEILING_MS - 1, steps: [{ agent: 'Coder', project: 'p' }] }), 'wait');
  });

  test('"Update now" quits at once while it waits, and does nothing when it does not', async () => {
    const w = waiter(() => [{ agent: 'Coder', project: 'wan-editor' }]);
    assert.equal(w.one.now(), false);
    w.one.start();
    await settle();
    assert.equal(w.one.now(), true);
    assert.deepEqual([w.quits(), w.logged.at(-1)?.[0], w.one.waiting], [1, 'quit.update_now', false]);
    // (the look that was due finds the wait over: no second quit)
    await w.tick();
    assert.equal(w.quits(), 1);
  });

  test('"Don\'t quit" ends the wait and clears what the control says', async () => {
    let busy = true;
    const w = waiter(() => (busy ? [{ agent: 'Coder', project: 'wan-editor' }] : []));
    w.one.start();
    await settle();
    w.one.cancel();
    busy = false;
    await w.tick();
    assert.deepEqual([w.quits(), w.said.at(-1), w.one.waiting], [0, undefined, false]);
  });

  test('what the update control says while it waits, in one place', () => {
    assert.equal(waitingSaid([{ agent: 'Coder', project: 'wan-editor' }]), 'Updating once Coder in wan-editor finishes its step');
    assert.equal(waitingSaid([{ agent: 'Coder', project: 'wan-editor' }, { agent: 'Reviewer', project: 'wan-editor' }]), 'Updating once 2 agents in wan-editor finish their step');
    assert.equal(waitingSaid([{ agent: 'Coder', project: 'a' }, { agent: 'Lead', project: 'b' }]), 'Updating once 2 agents finish their step');
  });
});
