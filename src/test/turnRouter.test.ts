import * as assert from 'assert';
import type * as vscode from 'vscode';

import { TurnRouter } from '../chat/TurnRouter';
import type { TurnTrace } from '../trace/Trace';

const token: vscode.CancellationToken = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() { /* none */ } }) };
const newStream = () => ({}) as vscode.ChatResponseStream;

suite('Turn router: the parent link', () => {
  test('the trace is on the turn and in the begin event when it fires', () => {
    const router = new TurnRouter({} as never, {} as never);
    const seen: Array<[string, TurnTrace | undefined, TurnTrace | undefined]> = [];
    router.events.on('begin', (id: string, trace?: TurnTrace) => seen.push([id, trace, router.get(id)?.trace]));
    const trace = { kind: 'review-loop' as const, parentSession: 'lead', turn: 3 };
    const turn = router.begin('gen', newStream(), token, undefined, undefined, trace);
    assert.deepStrictEqual(turn.trace, trace);
    assert.deepStrictEqual(seen, [['gen', trace, trace]], 'stored before the event');
    router.begin('plain', newStream(), token);
    assert.strictEqual(seen[1][1], undefined, 'no trace given: none');
  });

  test('a turn without a parent writing into another running turn\'s stream is linked to the oldest such turn', () => {
    const router = new TurnRouter({} as never, {} as never);
    const stream = newStream();
    router.begin('lead', stream, token, undefined, undefined, { kind: 'chat', turn: 1 });
    router.begin('mid', stream, token, undefined, undefined, { kind: 'handoff', parentSession: 'lead', turn: 2 });
    const child = router.begin('child', stream, token, undefined, undefined, { kind: 'handoff', turn: 3 });
    assert.strictEqual(child.trace?.parentSession, 'lead');
    assert.strictEqual(child.trace?.parentInferred, true);
    assert.strictEqual(router.get('mid')?.trace?.parentInferred, undefined, 'a given link is kept as given');
    // (the session's own earlier turn is never its parent)
    router.end('child');
    router.end('mid');
    router.end('lead');
    const again = router.begin('lead', stream, token, undefined, undefined, { kind: 'chat', turn: 4 });
    assert.strictEqual(again.trace?.parentSession, undefined);
  });

  test('another stream does not infer a parent', () => {
    const router = new TurnRouter({} as never, {} as never);
    router.begin('lead', newStream(), token, undefined, undefined, { kind: 'chat', turn: 1 });
    const other = router.begin('other', newStream(), token, undefined, undefined, { kind: 'chat', turn: 2 });
    assert.strictEqual(other.trace?.parentSession, undefined);
    assert.strictEqual(other.trace?.parentInferred, undefined);
  });
});
