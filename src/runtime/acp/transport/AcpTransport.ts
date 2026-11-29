import { ndJsonStream } from '@agentclientprotocol/sdk';
import { Readable, Writable } from 'node:stream';
import type { ChildHandle } from '../../processes/ProcessSpawner';
import type { LogFacts, RuntimeLog } from '../../store/StoreCore';

type Stream = ReturnType<typeof ndJsonStream>;

/**
 * The wire to a runner: newline-delimited JSON over the child's stdin and stdout. Every message is
 * logged by direction, method and id only, except the stream of a reply (`session/update`, some seventy a
 * turn, each of which would be a line): the turn's start and end are logged. Message contents never reach the log.
 */
export function openTransport(child: ChildHandle, log: RuntimeLog, facts: LogFacts): Stream {
  const stream = ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>);
  // The runner's stderr is drained so it can never block on a full pipe; it is not logged (it can quote file contents)
  child.stderr.resume();

  const tap = (direction: 'send' | 'recv') =>
    new TransformStream({
      transform(message: unknown, controller: TransformStreamDefaultController) {
        const shape = message as { method?: unknown; id?: unknown; error?: { code?: unknown } } | null;
        if (direction === 'recv' && shape?.method === 'session/update') {
          controller.enqueue(message);
          return;
        }
        log.info('acp.message', {
          ...facts,
          direction,
          method: typeof shape?.method === 'string' ? shape.method : null,
          id: typeof shape?.id === 'number' || typeof shape?.id === 'string' ? shape.id : null,
          ...(shape?.error ? { errorCode: typeof shape.error.code === 'number' ? shape.error.code : null } : {}),
        });
        controller.enqueue(message);
      },
    });
  const send = tap('send');
  const recv = tap('recv');
  void send.readable.pipeTo(stream.writable).catch(() => log.warn('acp.transport_closed', { ...facts, direction: 'send' }));
  void stream.readable.pipeTo(recv.writable).catch(() => log.warn('acp.transport_closed', { ...facts, direction: 'recv' }));
  return { writable: send.writable, readable: recv.readable } as Stream;
}
