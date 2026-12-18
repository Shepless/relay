import type { StreamDelta } from '@relay-v3/contract';

/** One item of a chat as the `chat` stream sends it. */
type StreamedItem = NonNullable<Extract<StreamDelta['stream'], { name: 'chat' }>['chunk']['items']>[number];

/** Whether `item` opens an exchange (an owner's message): the latest one asked may still be retried or edited. */
export const opensExchange = (item: StreamedItem): boolean => item.kind === 'user_message' && item.source === 'owner';

/** Notice states of a card still in flight: a proposal awaiting the owner, a playbook run or A/B test progressing or paused at a gate. */
const IN_FLIGHT_NOTICE_STATES: ReadonlySet<string> = new Set(['pending', 'running', 'awaiting_gate']);

/** The notice state of an A/B test that has ended (a notice's state, not a slice's). */
const ENDED_AB_TEST_STATES: ReadonlySet<string> = new Set(['completed']);

/** A finished A/B test card is still open to change until its winner is applied (`decision` set); an unreadable card is taken as settled. */
function abTestUnsettled(item: Extract<StreamedItem, { kind: 'notice' }>): boolean {
  if (item.noticeKind !== 'abtest_run' || item.state == null || !ENDED_AB_TEST_STATES.has(item.state)) return false;
  try {
    return (JSON.parse(item.text) as { decision?: unknown } | null)?.decision === null;
  } catch {
    return false;
  }
}

/**
 * Whether an item already shown may still change: being written, a question still open, a notice card still in flight
 * (a proposal pending, a playbook run or A/B test running, an A/B test awaiting its decision), a tool call still
 * running, a model switch whose context is not handed over yet. The server resends a chat's items only
 * past where its stream resumes, so a stream resumes before the earliest of these, or a settlement made while it was
 * away is never shown.
 */
export const mayChange = (item: StreamedItem): boolean =>
  item.streaming ||
  (item.kind === 'question' && item.state === 'open') ||
  (item.kind === 'notice' && ((item.state != null && IN_FLIGHT_NOTICE_STATES.has(item.state)) || abTestUnsettled(item))) ||
  (item.kind === 'tool_call' && item.state === 'running') ||
  // A compaction can only be pending while its own turn streams. Other switches await a later turn.
  (item.kind === 'model_switch' && item.reason !== 'compacted' && item.status === 'pending');
