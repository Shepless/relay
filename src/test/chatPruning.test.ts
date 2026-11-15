import * as assert from 'assert';
import { shouldPrune } from '../chat/ChatPruning';

const relayIds = new Set(['relay-1']);
const listed = new Set(['cli-1']);
const runners = new Set(['Antigravity']);
const chat = (over: Record<string, unknown>) => ({ id: 'x', turns: [], agentName: 'Antigravity', agentSessionId: 'cli-1', ...over }) as Parameters<typeof shouldPrune>[0];

suite('Chat pruning', () => {
  test("a Relay chat that was only reopened and then renamed stays (the 'Maths Project' bug)", () => {
    assert.strictEqual(shouldPrune(chat({ id: 'agent-relay-1', agentName: 'Coder', agentSessionId: 'relay-1', renamed: true }), listed, runners, relayIds), false);
  });
  test("a Relay chat that was only reopened stays even without a rename (it is Relay's own)", () => {
    assert.strictEqual(shouldPrune(chat({ id: 'agent-relay-1', agentName: 'Coder', agentSessionId: 'relay-1' }), listed, runners, relayIds), false);
  });
  test("a runner's session an earlier import filed under an agent goes", () => {
    assert.strictEqual(shouldPrune(chat({ id: 'agent-cli-9', agentName: 'Reviewer', agentSessionId: 'cli-9' }), listed, runners, relayIds), true);
  });
  test('an external session its runner no longer lists goes, unless archived or used', () => {
    assert.strictEqual(shouldPrune(chat({ id: 'ext-cli-2', external: true, agentSessionId: 'cli-2' }), listed, runners, relayIds), true);
    assert.strictEqual(shouldPrune(chat({ id: 'ext-cli-2', external: true, agentSessionId: 'cli-2', archived: true }), listed, runners, relayIds), false);
    assert.strictEqual(shouldPrune(chat({ id: 'ext-cli-2', external: true, agentSessionId: 'cli-2', turns: [{} as never], replayedTurns: 0 }), listed, runners, relayIds), false);
  });
  test('an external session still listed stays', () => {
    assert.strictEqual(shouldPrune(chat({ id: 'ext-cli-1', external: true }), listed, runners, relayIds), false);
  });
});
