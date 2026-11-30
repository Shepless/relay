import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Runtime } from '../Runtime';

/** A message of the owner's still waiting to be sent can be taken back ("Edit", "Cancel" on it); one that was sent cannot. */
suite('Taking back a message that waits to be sent', () => {
  test('a waiting message leaves the chat and its text is given back; a message already sent is refused, and stays', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-takeback-'));
    const runtime = new Runtime({ storePath: path.join(dir, 'relay.db') });
    try {
      const chat = runtime.journal.createSession({ agentName: 'Lead', runnerKind: 'generic', cwd: dir });
      const write = (text: string) => {
        const made = runtime.journal.createTurn({ sessionId: chat.id, source: 'user' });
        assert.ok(made.ok);
        runtime.journal.upsertItem({ sessionId: chat.id, turnId: made.value.id, kind: 'user_message', payload: { text } });
        return made.value.id;
      };
      const sent = write('first');
      runtime.journal.setTurnState(sent, 'running');
      const waiting = write('build the grid');
      const back = await runtime.request('session.takeBack', { sessionId: chat.id, turnId: waiting });
      assert.ok(back.ok);
      assert.deepEqual(back.value, { text: 'build the grid' });
      assert.deepEqual(runtime.journal.listTurns(chat.id).map((one) => one.id), [sent]);
      assert.deepEqual(runtime.journal.listItems(chat.id).map((one) => one.payload.text), ['first']);
      const refused = await runtime.request('session.takeBack', { sessionId: chat.id, turnId: sent });
      assert.equal(refused.ok, false);
      assert.equal(runtime.journal.listTurns(chat.id).length, 1);
    } finally {
      await runtime.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
