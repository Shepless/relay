import { PassThrough } from 'node:stream';
import { expect, test } from 'vitest';
import { JsonRpcPeer, WireError, type WireLimits } from './rpc';

const limits: WireLimits = {
  maxInboundFrameBytes: 128, maxInboundTotalBytes: 4096,
  maxOutboundFrameBytes: 128, maxOutboundTotalBytes: 4096,
};

function connect(wireLimits?: WireLimits) {
  const input = new PassThrough();
  const output = new PassThrough();
  const received: unknown[] = [];
  const peer = new JsonRpcPeer(input, output, {
    request: () => null,
    notification: (_, params) => received.push(params),
  }, wireLimits);
  return { peer, input, output, received };
}

test('an oversized partial line closes immediately without waiting for a newline or EOF', async () => {
  const { peer, input, output, received } = connect(limits);
  const pending = peer.request('read', {});
  input.write('{"method":"update","params":"');
  input.write('x'.repeat(1024));
  await expect(pending).rejects.toMatchObject({ code: 'frame_limit' });
  input.write('"}\n{"method":"later"}\n');
  peer.notify('later', null);
  await expect(peer.request('later', null)).rejects.toBeInstanceOf(WireError);
  expect(received).toEqual([]);
  expect(output.read().toString().split('\n')).toHaveLength(2);
});

test('a split UTF-8 response and CRLF fit exactly, but one byte less rejects the frame', async () => {
  const frame = Buffer.from('{"jsonrpc":"2.0","id":1,"result":"🌍"}\r\n');
  for (const maxInboundFrameBytes of [frame.length, frame.length - 1]) {
    const { peer, input } = connect({ ...limits, maxInboundFrameBytes });
    const pending = peer.request('read', {});
    for (const byte of frame) input.write(Buffer.of(byte));
    if (maxInboundFrameBytes === frame.length) await expect(pending).resolves.toBe('🌍');
    else await expect(pending).rejects.toMatchObject({ code: 'frame_limit' });
  }
});

test('tiny notifications share one byte budget across chunks and stop inside a chunk', async () => {
  const line = '{"jsonrpc":"2.0","method":"tick"}\n';
  const { peer, input, received } = connect({ ...limits, maxInboundTotalBytes: 100 * line.length });
  const pending = peer.request('read', {});
  input.write(line.repeat(50));
  input.write(line.repeat(52));
  await expect(pending).rejects.toMatchObject({ code: 'aggregate_limit' });
  expect(received).toHaveLength(100);
});

test.each([
  Buffer.from('{"method":"unfinished"}'),
  Buffer.from('not JSON\n'),
  Buffer.from('{}\n'),
  Buffer.from('{"method":"\xff"}\n', 'latin1'),
])('malformed or unterminated input closes without dispatch or a parse reply', async (bytes) => {
  const { peer, input, output, received } = connect(limits);
  const pending = peer.request('read', {});
  output.read();
  input.end(bytes);
  await expect(pending).rejects.toMatchObject({ code: 'invalid_reply' });
  expect(received).toEqual([]);
  expect(output.readableLength).toBe(0);
});

test('outbound limits include UTF-8 and LF and never write a partial frame', async () => {
  const line = '{"jsonrpc":"2.0","method":"tick","params":"🌍"}\n';
  const bytes = Buffer.byteLength(line);
  const small = connect({ ...limits, maxOutboundFrameBytes: bytes - 1 });
  small.peer.notify('tick', '🌍');
  await expect(small.peer.request('read', {})).rejects.toMatchObject({ code: 'frame_limit' });
  expect(small.output.readableLength).toBe(0);

  const exact = connect({ ...limits, maxOutboundFrameBytes: bytes, maxOutboundTotalBytes: bytes * 2 });
  exact.peer.notify('tick', '🌍');
  exact.peer.notify('tick', '🌍');
  exact.peer.notify('tick', '🌍');
  await expect(exact.peer.request('read', {})).rejects.toMatchObject({ code: 'aggregate_limit' });
  expect(exact.output.read().toString()).toBe(line.repeat(2));
});

test.each(['frame_limit', 'aggregate_limit'] as const)('%s stops encoding before later getters', async (code) => {
  const first = '{"jsonrpc":"2.0","id":1,"method":"read","params":{}}\n';
  const { peer, output } = connect({
    ...limits,
    maxOutboundFrameBytes: code === 'frame_limit' ? 128 : 4096,
    maxOutboundTotalBytes: code === 'aggregate_limit' ? Buffer.byteLength(first) + 128 : 4096,
  });
  const pending = peer.request('read', {});
  let visited = false;
  const triggering = peer.request('send', {
    early: Array(100).fill('🌍"\n'),
    get later() {
      visited = true;
      throw new Error('read past budget');
    },
  });
  for (const call of [triggering, pending]) {
    await expect(call).rejects.toBeInstanceOf(WireError);
    await expect(call).rejects.toMatchObject({ code });
  }
  expect(visited).toBe(false);
  expect(output.read().toString()).toBe(first);
});

test('a serialization error closes all pending calls without sending the invalid frame', async () => {
  const { peer, output } = connect(limits);
  const pending = peer.request('read', {});
  output.read();
  const invalid = peer.request('send', 1n);
  await expect(invalid).rejects.toBeInstanceOf(WireError);
  await expect(pending).rejects.toBeInstanceOf(WireError);
  expect(output.readableLength).toBe(0);
});

test('guarded JSON preserves escapes, split surrogate pairs and nested values at the exact limit', () => {
  const params = { text: 'a'.repeat(1023) + '🌍\ud800"\\\n\0', list: [null, undefined, true, 1], omit: undefined };
  const frame = Buffer.from(JSON.stringify({ jsonrpc: '2.0', method: 'send', params }) + '\n');
  const { peer, output } = connect({ ...limits, maxOutboundFrameBytes: frame.length });
  peer.notify('send', params);
  expect(output.read()).toEqual(frame);
});

test('ordinary peers still exchange large messages and recover after invalid JSON', async () => {
  const { peer, input, output } = connect();
  const large = 'x'.repeat(600_000);
  const pending = peer.request('echo', large);
  input.write('bad JSON\n');
  input.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: large }));
  await expect(pending).resolves.toBe(large);
  const sent = output.read().toString();
  expect(sent).toContain(large);
  expect(sent).toContain('-32700');
});
