import type { StreamDelta } from '@relay-v3/contract';

/** One item of a chat as the `chat` stream sends it. */
type StreamedItem = NonNullable<Extract<StreamDelta['stream'], { name: 'chat' }>['chunk']['items']>[number];

/** Whether `item` opens an exchange (an owner's message): the latest one asked may still be retried or edited. */
export const opensExchange = (item: StreamedItem): boolean => item.kind === 'user_message' && item.source === 'owner';

/**
 * Whether an item already shown may still change: being written, a question still open, a proposal still pending, a
 * tool call still running, a model switch whose context is not handed over yet. The server resends a chat's items only
 * past where its stream resumes, so a stream resumes before the earliest of these, or a settlement made while it was
 * away is never shown.
 */
export const mayChange = (item: StreamedItem): boolean =>
  item.streaming ||
  (item.kind === 'question' && item.state === 'open') ||
  (item.kind === 'notice' && item.state === 'pending') ||
  (item.kind === 'tool_call' && item.state === 'running') ||
  (item.kind === 'model_switch' && item.status === 'pending');
