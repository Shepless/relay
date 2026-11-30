import * as assert from 'node:assert/strict';
import type { SessionSink } from '../../runners/RunnerAdapter';
import { silentLog } from '../../store/StoreCore';
import { genericDialect } from '../dialects';
import { Timeline } from './Timeline';

type Written = Parameters<SessionSink['item']>[0];
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

suite('A reply\'s text is written in gathered chunks (performance, item 5)', () => {
  const made = (writeEveryMs = 50) => {
    const writes: Written[] = [];
    const sink: SessionSink = { item: (input) => void writes.push(input), question: () => undefined, questionCancelled: () => undefined, options: () => undefined, context: () => undefined };
    const timeline = new Timeline(sink, genericDialect, silentLog, {}, () => undefined, writeEveryMs);
    timeline.beginTurn('t1');
    const say = (text: string, kind = 'agent_message_chunk') => timeline.handle({ sessionUpdate: kind, content: { type: 'text', text } });
    return { writes, timeline, say };
  };
  const texts = (writes: Written[]) => writes.map((write) => [write.itemId, write.payload.text, write.streamed === true]);

  test('the first chunk is written at once; the chunks after it, inside the window, are one write', async () => {
    const { writes, timeline, say } = made(40);
    say('Once ');
    assert.deepEqual(texts(writes), [['t1:m1', 'Once ', false]], 'the item is in its place, and the first words show, at once');
    for (const word of ['upon ', 'a ', 'time ', 'there ', 'was ', 'a ', 'store.']) {
      say(word);
    }
    assert.equal(writes.length, 1, 'nothing more is written while they arrive');
    await wait(90);
    assert.deepEqual(texts(writes), [
      ['t1:m1', 'Once ', false],
      ['t1:m1', 'Once upon a time there was a store.', true],
    ]);
    assert.deepEqual(timeline.counts, { chunks: 8, writes: 2, deltas: 8 });
    // (nothing held: the window passing again writes nothing)
    await wait(60);
    assert.equal(writes.length, 2);
  });

  test('the turn\'s end writes what is held, at once: the whole text is there before the summary is lifted', () => {
    const { writes, timeline, say } = made(10_000);
    say('All ');
    say('of ');
    say('it.');
    timeline.flush();
    assert.deepEqual(texts(writes).at(-1), ['t1:m1', 'All of it.', true]);
    assert.equal(writes.length, 2);
    timeline.flush();
    assert.equal(writes.length, 2, 'asked twice, written once');
  });

  test('a tool call, a plan, a steer and a change from thinking to speaking each write what is held first, in order', () => {
    const { writes, timeline, say } = made(10_000);
    say('thinking ', 'agent_thought_chunk');
    say('hard', 'agent_thought_chunk');
    say('I will ');
    say('read it.');
    timeline.handle({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Read a.txt' });
    say('Read. ');
    say('Now the plan.');
    timeline.handle({ sessionUpdate: 'plan', entries: [] });
    say('Before ');
    say('the steer.');
    timeline.cut();
    say('After it.');
    assert.deepEqual(
      writes.map((write) => [write.itemId, write.payload.text ?? write.payload.title ?? write.payload.noticeKind]),
      [
        ['t1:r1', 'thinking '],
        ['t1:r1', 'thinking hard'],
        ['t1:m2', 'I will '],
        ['t1:m2', 'I will read it.'],
        ['tool:c1', 'Read a.txt'],
        ['t1:m3', 'Read. '],
        ['t1:m3', 'Read. Now the plan.'],
        ['t1:plan', 'plan'],
        ['t1:m4', 'Before '],
        ['t1:m4', 'Before the steer.'],
        ['t1:m5', 'After it.'],
      ],
    );
  });
});
