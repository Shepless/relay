import * as assert from 'node:assert/strict';
import { contentsKey, packKnowledge, type TaskKnowledge } from './knowledge';

const pack = (name: string, tier: TaskKnowledge['tier'], more: Partial<TaskKnowledge> = {}): TaskKnowledge => ({ name, summary: `About ${name}`, hash: `${name}-1`, reason: `why ${name}`, tier, text: `TEXT of ${name}`, contents: `CONTENTS of ${name}`, ...more });

suite('Knowledge given with a task', () => {
  test('what is certain is sent in full, what is likely as a contents page, a loose match as one line; each with its reason', () => {
    const packed = packKnowledge([pack('loose', 'line'), pack('linked', 'contents'), pack('ingest', 'full')], new Map(), 0);
    assert.deepEqual(packed.given.map((entry) => [entry.name, entry.sent, entry.characters > 0]), [['ingest', 'full', true], ['linked', 'contents', true], ['loose', 'line', false]]);
    assert.equal(
      packed.text,
      [
        '<knowledge>',
        'Relay picked this project knowledge for your task. Prefer it to what you remember.',
        '',
        '## ingest (why ingest)\n\nTEXT of ingest',
        '',
        '## linked (why linked)\n\nCONTENTS of linked\nRead what you need of it with knowledge_get (pack: linked).',
        '',
        'May also be relevant. Read one with knowledge_get only if you need it:',
        '- loose: About loose (why loose)',
        '</knowledge>',
      ].join('\n'),
    );
    // A loose match never carries text
    assert.equal(packed.text.includes('TEXT of loose') || packed.text.includes('CONTENTS of loose'), false);
    assert.deepEqual(packKnowledge([], new Map(), 0), { text: '', given: [], alreadyHad: [] });
  });

  test('nothing is sent twice; a pack that changed is sent again; a contents page does not count as having the pack', () => {
    const offered = [pack('ingest', 'full'), pack('linked', 'contents')];
    const had = new Map([['ingest', 'ingest-1'], [contentsKey('linked'), 'linked-1']]);
    assert.deepEqual(packKnowledge(offered, had, 100), { text: '', given: [], alreadyHad: ['ingest', 'linked'] });
    const changed = packKnowledge([pack('ingest', 'full', { hash: 'ingest-2' })], had, 100);
    assert.deepEqual(changed.given.map((entry) => [entry.name, entry.sent]), [['ingest', 'full']]);
    // It only had the contents page: now that the pack is certain, its text is sent
    assert.deepEqual(packKnowledge([pack('linked', 'full')], had, 100).given.map((entry) => entry.sent), ['full']);
  });

  test('inside the budget in full, over it a pack steps down to its contents page, then to one line; what is certain gets the room first', () => {
    const big = pack('big', 'full', { text: 'x'.repeat(500), contents: 'c'.repeat(50) });
    const small = pack('small', 'full', { text: 'y'.repeat(100) });
    const likely = pack('likely', 'contents', { contents: 'z'.repeat(80) });
    const send = (budget: number, used = 0) => packKnowledge([likely, big, small], new Map(), used, budget).given.map((entry) => `${entry.name}:${entry.sent}`);
    assert.deepEqual(send(10_000), ['big:full', 'small:full', 'likely:contents']);
    assert.deepEqual(send(300), ['big:contents', 'small:full', 'likely:contents']);
    assert.deepEqual(send(260), ['big:contents', 'small:full', 'likely:line']);
    // A chat that has already been pushed its budget gets lines only
    assert.deepEqual(send(1000, 1000), ['big:line', 'small:line', 'likely:line']);
  });
});
