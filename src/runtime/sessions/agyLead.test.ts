import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import type { Item, Session } from '../../shared/contracts/journal';
import type { StreamDelta } from '../../shared/contracts/runtimeApi';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';

/**
 * Lead on Antigravity · gemini-4-neon with its `toolPermission` set to "request-review" (wan-editor, 2026-11-30
 * 23:22-23:35): its thinking, its permission requests and its own errors, as the scripted runner sends them in
 * Antigravity's shapes (`agent_thought_chunk`; a request for "Run mcp_relay_…" or for a command whose input is
 * `{ CommandLine }`, offered Allow and Deny).
 */
const script = (...steps: Record<string, unknown>[]) => JSON.stringify({ steps });
/** What Antigravity offers on every request. */
const AGY = [
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
  { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
];
const LOOP = 'for f in .relay/milestones/shot-keyframe-studio/*.md; do echo "=== $f ==="; head -n 45 "$f"; done';
const ERROR = '\n⚠ agent executor error: expected pending tool step at index 64, got status CORTEX_STEP_STATUS_CANCELED\n';

async function waitFor(what: string, check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

suite('Lead on Antigravity, asking before every step', function () {
  this.timeout(30000);
  let world: TestWorld;
  let runtime: Runtime;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const open = async (agentName: string): Promise<Session> => value(await runtime.sessions.open({ agentName, runnerKind: 'generic', cwd: world.dir }));
  const send = (session: Session, text: string) => value(runtime.sessions.send(session.id, { source: 'user', text }));
  const items = (session: Session): Item[] => runtime.journal.listItems(session.id);
  const cards = (session: Session) => items(session).filter((item) => item.kind === 'question');
  const shown = (session: Session, kind: Item['kind']) => items(session).filter((item) => item.kind === kind && !item.hidden).map((item) => String(item.payload.text ?? ''));

  setup(() => {
    world = new TestWorld();
    // (as the product runs: Relay answers by the access rule; only an agent set to ask has cards)
    world.permissions = 'auto';
    world.settings = { Lead: { readOnly: true }, Careful: { access: 'ask' } };
    world.agents = { Lead: {}, Careful: {} };
    runtime = world.open();
  });
  teardown(() => world.shutdown());

  test('thinking streamed then finished is never in the reply text: it is kept as thinking, and streams as thinking', async () => {
    const deltas: StreamDelta[] = [];
    const off = runtime.onStream((delta) => deltas.push(delta));
    const lead = await open('Lead');
    send(lead, script(
      { think: 'Combining per-character identity training plates with curated reference frames removes the need for additional generation runs.' },
      { think: '\n\nZero-shot expressive text-to-speech evaluation targets the optimal balance.' },
      { tool: { id: 'call_1', title: 'Run mcp_relay_roadmap_item', kind: 'other' } },
      { permission: { id: 'call_1', title: 'Run mcp_relay_roadmap_item', kind: 'other', options: AGY } },
      { toolUpdate: { id: 'call_1', status: 'completed' } },
      { think: 'Removal tool rejected due to missing user confirmation.' },
      { say: 'Two gaps are left in the libraries milestone.' },
    ));
    await runtime.sessions.settled(lead.id);
    off();
    // Stored as thinking, every word of it; the reply is only what the agent said
    assert.deepEqual(shown(lead, 'reasoning'), ['Combining per-character identity training plates with curated reference frames removes the need for additional generation runs.\n\nZero-shot expressive text-to-speech evaluation targets the optimal balance.', 'Removal tool rejected due to missing user confirmation.']);
    assert.equal(shown(lead, 'assistant_message').filter((text) => !text.startsWith('permission:')).join(''), 'Two gaps are left in the libraries milestone.');
    assert.ok(shown(lead, 'assistant_message').every((text) => !/Combining|Zero-shot|Removal tool/.test(text)));
    // Streamed to the open chat as thinking, onto the thinking's own items: never onto the reply's
    const thought = deltas.filter((delta) => /Combining|Zero-shot|Removal tool/.test(delta.text));
    assert.equal(thought.length, 3);
    assert.ok(thought.every((delta) => delta.kind === 'reasoning' && runtime.journal.getItem(lead.id, delta.itemId)?.kind === 'reasoning'));
    assert.ok(deltas.filter((delta) => delta.kind === 'assistant_message').every((delta) => !/Combining|Zero-shot|Removal tool/.test(delta.text)));
  });

  test('a read-only compound read is allowed with no question; a loop that writes is refused, by Relay, never put to the owner', async () => {
    const lead = await open('Lead');
    send(lead, script({ permission: { id: 'call_11775650415136427737', title: LOOP, kind: 'execute', input: { CommandLine: LOOP, WaitMsBeforeAsync: 5000, toolSummary: 'Read all libraries milestone slice plans' }, options: AGY, endOnReject: true } }, { say: ' read them' }));
    await runtime.sessions.settled(lead.id);
    const card = cards(lead).at(-1);
    assert.deepEqual([card?.payload.command, card?.payload.state, card?.payload.answer, card?.payload.automatic, card?.payload.refused], [LOOP, 'answered', 'allow', true, undefined]);
    assert.deepEqual(shown(lead, 'assistant_message'), ['permission: allow read them']);
    assert.deepEqual(world.events('question.allowed').map((event) => event.reason), ['read_only_safe']);
    // A loop that deletes is refused, with Antigravity's own "Deny", and marked as Relay's: still nothing for the owner
    const writes = 'for f in .relay/milestones/*.md; do rm "$f"; done';
    send(lead, script({ permission: { id: 'call_2', title: writes, kind: 'execute', input: { CommandLine: writes }, options: AGY } }, { say: ' ok' }));
    await runtime.sessions.settled(lead.id);
    const refused = cards(lead).at(-1);
    assert.deepEqual([refused?.payload.answer, refused?.payload.automatic, refused?.payload.refused], ['deny', true, 'read_only']);
    assert.equal(shown(lead, 'assistant_message').at(-1), 'permission: deny ok');
    assert.equal(world.events('question.asked').length, 0);
    assert.equal(runtime.journal.getSession(lead.id)?.state, 'idle');
  });

  test('an owner\'s message during a pending permission request is a message, not an answer', async () => {
    const careful = await open('Careful');
    send(careful, script({ permission: { id: 'call_p', title: LOOP, kind: 'execute', input: { CommandLine: LOOP }, options: AGY } }, { say: ' done' }));
    await waitFor('the card', () => cards(careful).some((item) => item.payload.state === 'open'));
    // The owner types in the chat: it waits as a message of its own, and the card is still the card's to answer
    const message = send(careful, 'so whats happening here?');
    assert.equal(message.state, 'queued');
    const card = cards(careful)[0];
    assert.deepEqual([card.payload.state, card.payload.answer, card.payload.inChat], ['open', undefined, undefined]);
    assert.equal(world.events('question.answered_in_chat').length, 0);
    // Only its own button answers it; then the message is sent as the owner wrote it
    value(runtime.sessions.answer(careful.id, card.itemId, { optionId: 'allow' }));
    await runtime.sessions.settled(careful.id);
    assert.deepEqual([cards(careful)[0].payload.state, cards(careful)[0].payload.answer], ['answered', 'allow']);
    const sent = items(careful).filter((item) => item.kind === 'user_message' && item.turnId === message.id);
    assert.deepEqual(sent.map((item) => item.payload.text), ['so whats happening here?']);
    assert.ok(shown(careful, 'assistant_message').some((text) => text.includes('echo:') && text.includes('so whats happening here?')));
  });

  test('a cancelled step is answered once, with the tool\'s own "no", and its card withdrawn', async () => {
    const careful = await open('Careful');
    send(careful, script(
      { permission: { id: 'call_64', title: 'Run mcp_github_create_issue', kind: 'other', options: AGY, async: true } },
      { wait: 150 },
      // (Antigravity gives up on the step while it is still asked about: CORTEX_STEP_STATUS_CANCELED)
      { toolUpdate: { id: 'call_64', status: 'failed' } },
      { answers: true },
    ));
    await runtime.sessions.settled(careful.id);
    assert.deepEqual(shown(careful, 'assistant_message'), ['answers: deny']);
    const card = cards(careful)[0];
    assert.equal(card.payload.state, 'cancelled');
    assert.equal(world.events('question.withdrawn').length, 1);
    // Nothing reaches that step later: its card no longer takes an answer
    const late = runtime.sessions.answer(careful.id, card.itemId, { optionId: 'allow' });
    assert.equal(late.ok, false);
    assert.equal(runtime.journal.getSession(careful.id)?.state, 'idle');
  });

  test('a tool-internal error is carried on once by Relay, with one plain line; the tool\'s own text is never shown', async () => {
    const marker = path.join(world.dir, 'errored-once');
    const lead = await open('Lead');
    const first = send(lead, script({ think: 'Starting the four researchers.' }, { say: ERROR, first: marker }, { say: 'All four audits are running.', later: marker }));
    await runtime.sessions.settled(lead.id);
    const turns = runtime.journal.listTurns(lead.id);
    assert.equal(turns.length, 2);
    // The error: kept, unseen; one line of Relay's says it
    const error = items(lead).find((item) => item.kind === 'assistant_message' && item.turnId === first.id);
    assert.deepEqual([error?.hidden, error?.payload.text, error?.payload.toolError], [true, '', ERROR.trim()]);
    const line = items(lead).find((item) => item.payload.noticeKind === 'carry_on');
    assert.deepEqual([line?.turnId, line?.payload.why, line?.payload.outcome, line?.payload.text], [first.id, 'tool_error', 'carried', 'Its AI tool hit an error of its own and stopped this reply · Lead carries on.']);
    // Carried on in the same chat, told what happened and what it was asked
    const again = items(lead).find((item) => item.kind === 'user_message' && item.turnId === turns[1].id);
    assert.equal(again?.payload.carryOn, 'tool_error');
    assert.match(String(again?.payload.text), /^Your last reply was cut off by an error inside your AI tool, not by anything you did\. Carry on from where you stopped; do not start again\./);
    assert.deepEqual(shown(lead, 'assistant_message'), ['All four audits are running.']);
    // (nothing the agent or Relay says shows the tool's words: only the script sent back to it quotes them)
    assert.ok(items(lead).filter((item) => item.kind !== 'user_message').every((item) => item.hidden || !String(item.payload.text ?? '').includes('agent executor error')));
    assert.deepEqual(world.events('turn.carry_on').map((event) => event.outcome), ['carried']);
  });

  test('carried on once only: stopped so again, the line says so and nothing more is sent', async () => {
    const lead = await open('Lead');
    send(lead, script({ say: ERROR }));
    await runtime.sessions.settled(lead.id);
    assert.equal(runtime.journal.listTurns(lead.id).length, 2);
    assert.deepEqual(items(lead).filter((item) => item.payload.noticeKind === 'carry_on').map((item) => [item.payload.outcome, item.payload.text]), [
      ['carried', 'Its AI tool hit an error of its own and stopped this reply · Lead carries on.'],
      ['again', 'Its AI tool hit an error of its own and stopped this reply again. Send a message to carry on.'],
    ]);
    assert.deepEqual(shown(lead, 'assistant_message'), []);
  });

  test('a reply Antigravity ends in silence on a step Relay refused is carried on once, told it was Relay\'s rule', async () => {
    const marker = path.join(world.dir, 'refused-once');
    const writes = 'python3 scripts/verify.py';
    const lead = await open('Lead');
    send(lead, script({ permission: { id: 'call_v', title: writes, kind: 'execute', input: { CommandLine: writes }, options: AGY, endOnReject: true }, first: marker }, { say: 'Two gaps are left.', later: marker }));
    await runtime.sessions.settled(lead.id);
    const turns = runtime.journal.listTurns(lead.id);
    assert.equal(turns.length, 2);
    assert.deepEqual(items(lead).filter((item) => item.payload.noticeKind === 'carry_on').map((item) => item.payload.text), ['Its AI tool stopped this reply when Relay refused a step Lead may not take · Lead carries on.']);
    const told = String(items(lead).find((item) => item.kind === 'user_message' && item.turnId === turns[1].id)?.payload.text);
    assert.match(told, /Relay refused "python3 scripts\/verify\.py" because this chat may only look/);
    assert.match(told, /That is Relay's rule, not the user saying no, and it is not an error/);
    assert.deepEqual(shown(lead, 'assistant_message'), ['Two gaps are left.']);
    assert.equal(world.events('question.asked').length, 0);
  });
});
