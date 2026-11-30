import * as assert from 'node:assert/strict';
import type { ChangeEvent, StreamDelta } from '../../shared/contracts/runtimeApi';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';

const script = (...steps: Record<string, unknown>[]) => JSON.stringify({ steps });

suite('A reply is written as it comes (the live line, docs/look-and-feel.md)', function () {
  this.timeout(30000);
  let world: TestWorld;
  let runtime: Runtime;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };

  setup(() => {
    world = new TestWorld();
    runtime = world.open();
  });
  teardown(() => world.shutdown());

  test('a runner sending 50 chunks: the window is sent each one as it comes, the store is written a few times, and ends with the whole text', async () => {
    const session = value(await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: world.dir }));
    const words = Array.from({ length: 50 }, (_, index) => `word${index} `);
    const thoughts = ['thinking ', 'about ', 'it'];
    const deltas: (StreamDelta & { at: number })[] = [];
    const changes: ChangeEvent[] = [];
    const offStream = runtime.onStream((delta) => deltas.push({ ...delta, at: Date.now() }));
    const offChange = runtime.onChange((event) => (event.table === 'items' && event.sessionId === session.id ? changes.push(event) : undefined));
    const sent = Date.now();
    value(runtime.sessions.send(session.id, { source: 'user', text: script(...thoughts.map((think) => ({ think })), ...words.flatMap((say) => [{ say }, { wait: 8 }])) }));
    await runtime.sessions.settled(session.id);
    const ended = Date.now();
    offStream();
    offChange();

    const message = deltas.filter((delta) => delta.kind === 'assistant_message');
    const thinking = deltas.filter((delta) => delta.kind === 'reasoning');
    assert.equal(message.length, 50, 'every chunk of the reply went to the window, one delta each');
    assert.deepEqual(thinking.map((delta) => delta.text), thoughts, 'the thinking comes the same way');
    // (only ever added at the end: each delta follows on from the one before)
    let text = '';
    for (const delta of message) {
      assert.equal(delta.offset, text.length);
      text += delta.text;
    }
    assert.equal(text, words.join(''));
    // As they came, not in one block at the end: the first was with the window long before the reply ended
    const span = ended - sent;
    assert.ok(message[0].at - sent < span / 2, `the first words reached the window ${message[0].at - sent} ms into a ${span} ms reply`);
    assert.ok(message.at(-1)!.at - message[0].at > span / 3, 'they were spread over the reply');

    // The store: the whole text, written together (a few writes, not one per chunk); nothing made again per chunk
    const stored = runtime.journal.listItems(session.id).find((item) => item.kind === 'assistant_message');
    assert.equal(stored?.payload.text, words.join(''));
    const writes = changes.filter((event) => event.kind === 'assistant_message').length;
    assert.ok(writes >= 2 && writes <= 15, `the reply's text was written ${writes} times for 50 chunks`);
  });

  test('each delta names its chat, so a window draws only the chat it shows', async () => {
    const session = value(await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: world.dir }));
    const deltas: StreamDelta[] = [];
    const off = runtime.onStream((delta) => deltas.push(delta));
    value(runtime.sessions.send(session.id, { source: 'user', text: script({ say: 'seen ' }, { say: 'by the owner' }) }));
    await runtime.sessions.settled(session.id);
    off();
    assert.deepEqual(deltas.map((delta) => [delta.sessionId, delta.text]), [[session.id, 'seen '], [session.id, 'by the owner']]);
  });
});
