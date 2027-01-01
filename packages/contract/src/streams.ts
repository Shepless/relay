import { previewSlot } from './rpc/preview';
import { RPC_CATALOG } from './rpc/catalog';
import { count, limit, name, runId, sessionId, sliceId, timestamp } from './rpc/common';
import { array, boolean, discriminated, literal, object, optional, string, type Infer } from './schema';

/**
 * Scoped Streams: append-only output (chat turns, check and preview logs, pipeline events) sent to the sockets
 * subscribed to that one scope. Each `stream.delta` carries only what is new, numbered by `seq` so a gap is seen.
 */

/** Lines appended to a log since the last delta. */
const logLines = object({ lines: array(string()) });

const pipelineEvent = object({ sliceId, at: timestamp, kind: name, detail: string() });

/**
 * Which stream a subscription follows. `after` resumes past the last item (its ordinal) or event already shown; a chat's
 * `tail` starts it with only its newest `tail` items, older ones paged in with `chat.transcript`.
 */
const streamRef = discriminated(
  'name',
  object({ name: literal('chat'), projectId: name, sessionId, after: optional(count), tail: optional(limit) }),
  object({ name: literal('terminal'), projectId: name }),
  object({ name: literal('checkLog'), projectId: name, runId }),
  object({ name: literal('pipeline'), projectId: name, sliceId: optional(sliceId), after: optional(timestamp) }),
  object({ name: literal('previewLog'), projectId: name, ...previewSlot, service: optional(name) }),
);

/**
 * What a delta adds. A chat delta has the transcript's shape: the items written or revised since the last delta (a revised
 * one again whole, by its `id`), and `more` true while catch-up items are still to come.
 */
const streamChunk = discriminated(
  'name',
  object({ name: literal('chat'), chunk: RPC_CATALOG['chat.transcript'].output }),
  // Raw PTY bytes may split a UTF-8 character. A snapshot replaces the client buffer.
  object({ name: literal('terminal'), chunk: object({ base64: string(), snapshot: boolean(), running: boolean() }) }),
  object({ name: literal('checkLog'), chunk: logLines }),
  object({ name: literal('pipeline'), chunk: object({ events: array(pipelineEvent) }) }),
  object({ name: literal('previewLog'), chunk: logLines }),
);

export const streamSub = object({ type: literal('stream.sub'), subId: name, stream: streamRef });
export const streamDelta = object({ type: literal('stream.delta'), subId: name, seq: count, stream: streamChunk });
export const streamUnsub = object({ type: literal('stream.unsub'), subId: name });

export type StreamDelta = Infer<typeof streamDelta>;
