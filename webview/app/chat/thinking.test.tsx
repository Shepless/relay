import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Item, Turn } from '../../../src/shared/contracts/journal';
import { ExchangeView } from './Exchange';
import { buildTranscript, exchangesOf } from './model';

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
});
