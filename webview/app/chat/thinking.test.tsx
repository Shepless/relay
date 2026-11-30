import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Item, Turn } from '../../../src/shared/contracts/journal';
import { ExchangeView } from './Exchange';
import { buildTranscript, exchangesOf, replyText } from './model';
import { liveCaughtUp, placeDelta, withLive, type Kept, type LiveText } from './transcript';

/**
 * Lead on Antigravity · gemini-4-neon (tiktok, 2026-11-30 11:51): its thinking comes as ACP `agent_thought_chunk` and
 * is kept as `reasoning`. It is shown folded in the reply's work, as Claude's is, and never as the reply's text: open
 * while the reply is under way, folded once it ends (docs/design/mockups/chat.html).
 */
suite('An agent\'s thinking in a reply', () => {
  const THOUGHT = 'Scanning available operational tools reveals options for managing product execution states versus direct service-level control. Product run commands handle high-level process lifecycles, but service utilities provide granular target management.';
  let ordinal = 0;
  const item = (kind: Item['kind'], payload: Record<string, unknown>): Item => ({ sessionId: 's1', itemId: `i${++ordinal}`, turnId: 't1', ordinal, revision: 1, kind, payload, hidden: false, createdAt: 0, updatedAt: 0 });
  const turn = (state: Turn['state']): Turn => ({ id: 't1', sessionId: 's1', ordinal: 1, source: 'user', state, stopReason: null, createdAt: 0, startedAt: 0, endedAt: state === 'running' ? null : 25000, treeBefore: null, treeAfter: null });
  const shown = (state: Turn['state']) => {
    const items = [
      item('user_message', { text: 'can you update relays run command' }),
      item('reasoning', { text: THOUGHT }),
      item('tool_call', { title: 'Run mcp_relay_product_run', toolKind: 'other', state: 'completed', rawInput: { do: 'status', toolSummary: 'Check current Relay Run command' } }),
      ...(state === 'running' ? [] : [item('assistant_message', { text: 'Done: it starts with one compose file now.' })]),
    ];
    const [exchange] = exchangesOf(buildTranscript([turn(state)], items), null, (one) => String(one.payload.title ?? ''));
    return { exchange, html: renderToStaticMarkup(<ExchangeView exchange={exchange} actions={{} as Parameters<typeof ExchangeView>[0]['actions']} agent="Lead" />) };
  };

  test('it is a step of the reply\'s work, never its answer', () => {
    const { exchange } = shown('ended');
    assert.deepEqual(exchange.answer.map((one) => one.payload.text), ['Done: it starts with one compose file now.']);
    assert.deepEqual(exchange.steps.map((step) => step.kind), ['think', 'relay']);
  });

  test('folded once the reply has ended; open while it is under way', () => {
    const ended = shown('ended').html;
    assert.match(ended, /<details class="k-work">/);
    assert.ok(ended.indexOf('k-step-think') < ended.indexOf('k-answer'), 'inside the work, above the answer');
    assert.match(shown('running').html, /<details class="k-work" open="">/);
  });

  // Lead on Antigravity · gemini-4-neon, wan-editor, 2026-11-30 23:22: its thinking streamed in between its steps, on
  // the live line, then the reply ended. Never the reply's text, live or after
  test('thinking streamed then finished is never in the reply text: live in the open work, folded after', () => {
    const FIRST = 'Combining per-character identity training plates with curated reference frames removes the need for additional generation runs.';
    const SECOND = 'Zero-shot expressive text-to-speech evaluation targets the optimal balance between generation speed and output quality.';
    const REPLY = 'Two gaps are left in the libraries milestone.';
    const row = (itemId: string, at: number, kind: Item['kind'], payload: Record<string, unknown>): Item => ({ sessionId: 's1', itemId, turnId: 't1', ordinal: at, revision: 1, kind, payload, hidden: false, createdAt: at, updatedAt: at });
    // (as the engine writes them: the first chunk of each run at once, the rest a moment later; the live line ahead)
    const stored = (state: Turn['state']) => [
      row('u1', 1, 'user_message', { text: 'The user answered your 3 questions together' }),
      row('t1:r1', 2, 'reasoning', { text: FIRST.slice(0, 20) }),
      row('tool:call_1', 3, 'tool_call', { title: 'Run mcp_relay_roadmap_item', toolKind: 'other', state: 'completed', rawInput: { toolSummary: 'Read slice 08' } }),
      row('t1:r2', 4, 'reasoning', { text: SECOND.slice(0, 10) }),
      ...(state === 'running' ? [] : [row('t1:m1', 5, 'assistant_message', { text: REPLY })]),
    ];
    const kept = (state: Turn['state']): Kept => {
      const items = stored(state);
      return { session: {} as Kept['session'], turns: [turn(state)], items, draft: '', byId: new Map(items.map((one) => [one.itemId, one])), newest: 5 };
    };
    const live = new Map<string, LiveText>();
    const running = kept('running');
    for (const delta of [{ itemId: 't1:r1', offset: 0, text: FIRST }, { itemId: 't1:r2', offset: 0, text: SECOND }]) {
      assert.equal(placeDelta(live, { sessionId: 's1', kind: 'reasoning', ...delta }, running.byId.get(delta.itemId)), true);
    }
    const drawn = (held: Kept) => {
      const [exchange] = exchangesOf(buildTranscript(held.turns, held.items), null, (one) => String(one.payload.title ?? ''));
      return { exchange, html: renderToStaticMarkup(<ExchangeView exchange={exchange} actions={{} as Parameters<typeof ExchangeView>[0]['actions']} agent="Lead" />) };
    };
    // While it runs: the whole thought, live, in the open work; no answer box holds it
    const now = drawn(withLive(running, live));
    assert.deepEqual(now.exchange.steps.filter((step) => step.kind === 'think').map((step) => step.text), [FIRST, SECOND]);
    assert.equal(replyText(now.exchange), '');
    assert.match(now.html, /<details class="k-work" open="">/);
    assert.ok(now.html.indexOf(FIRST) < now.html.indexOf('</details>'), 'inside the work');
    assert.doesNotMatch(now.html, /k-answer/);
    // Ended (the store caught up): the reply is only what it said; the thinking folded in its work
    const done = kept('ended');
    done.items[1] = { ...done.items[1], payload: { text: FIRST } };
    done.items[3] = { ...done.items[3], payload: { text: SECOND } };
    liveCaughtUp(live, { ...done, byId: new Map(done.items.map((one) => [one.itemId, one])) });
    assert.equal(live.size, 0);
    const after = drawn(withLive(done, live));
    assert.equal(replyText(after.exchange), REPLY);
    assert.match(after.html, /<details class="k-work">/);
    const answer = after.html.slice(after.html.indexOf('class="k-answer"'));
    assert.ok(!answer.includes(FIRST) && !answer.includes(SECOND) && answer.includes(REPLY));
  });

  test('a permission request is never what the owner\'s next message answers: settled by Relay, or on its own card', () => {
    const t2: Turn = { ...turn('ended'), id: 't2', ordinal: 2 };
    const row = (itemId: string, turnId: string, at: number, kind: Item['kind'], payload: Record<string, unknown>): Item => ({ sessionId: 's1', itemId, turnId, ordinal: at, revision: 1, kind, payload, hidden: false, createdAt: at, updatedAt: at });
    const LOOP = 'for f in .relay/milestones/shot-keyframe-studio/*.md; do echo "=== $f ==="; head -n 45 "$f"; done';
    for (const settled of [{ state: 'answered', answer: 'deny', automatic: true, refused: 'read_only' }, { state: 'answered', answer: 'allow' }, { state: 'cancelled' }]) {
      const items = [
        row('u1', 't1', 1, 'user_message', { text: 'go' }),
        row('perm:call_1:28', 't1', 2, 'question', { questionId: 'perm:call_1:28', questionKind: 'permission', title: LOOP, options: [{ id: 'allow', label: 'Allow', kind: 'allow_once' }, { id: 'deny', label: 'Deny', kind: 'reject_once' }], command: LOOP, ...settled }),
        row('u2', 't2', 3, 'user_message', { text: 'so whats happening here?' }),
      ];
      const [, next] = exchangesOf(buildTranscript([turn('ended'), t2], items), null, (one) => String(one.payload.title ?? ''));
      assert.deepEqual(next.opening?.kind === 'you' && [next.opening.text, next.opening.answering], ['so whats happening here?', undefined], JSON.stringify(settled));
      assert.doesNotMatch(renderToStaticMarkup(<ExchangeView exchange={next} actions={{} as Parameters<typeof ExchangeView>[0]['actions']} agent="Lead" />), /Answering/);
    }
  });
});
