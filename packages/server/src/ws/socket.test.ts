import { createServer, IncomingMessage, request, type Server } from 'node:http';
import { connect, Socket, type AddressInfo } from 'node:net';
import { Duplex } from 'node:stream';
import { afterEach, expect, test } from 'vitest';
import { localProvider, type AuthProvider } from '../auth/provider';
import { guardedUpgrade } from '../index';
import { Multiplexer } from './multiplexer';
import { acceptWebSocket } from './socket';

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

/** A server whose `/ws` upgrades go through the guard to a socket; what each socket receives lands in `got`. */
async function host(auth: AuthProvider = localProvider()) {
  const got: string[] = [];
  let closed = false;
  const server = createServer();
  const upgrade = guardedUpgrade(auth, (req, socket, head) =>
    acceptWebSocket(req, socket, head, () => ({ message: (text) => void got.push(text), closed: () => void (closed = true) })),
  );
  server.on('upgrade', (req, socket, head) => void upgrade(req, socket, head));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const port = (server.address() as AddressInfo).port;
  return { port, got, isClosed: () => closed };
}

/** The status an upgrade request is answered with. */
function upgradeStatus(port: number, path: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ port, host: '127.0.0.1', path, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers } });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 0);
    });
    req.on('response', (res) => resolve(res.statusCode ?? 0));
    req.on('error', reject);
    req.end();
  });
}

/** A client text frame: masked, as RFC 6455 requires; `masked: false` makes the protocol violation a server must refuse. */
function frame(text: string, masked = true): Buffer {
  const payload = Buffer.from(text);
  const mask = Buffer.from([1, 2, 3, 4]);
  const body = masked ? payload.map((byte, i) => byte ^ (mask[i & 3] as number)) : payload;
  return Buffer.concat([Buffer.from([0x81, (masked ? 0x80 : 0) | payload.length]), masked ? mask : Buffer.alloc(0), body]);
}

test('an upgrade is refused off /ws, from another site, or without sign-in; this server’s own page is let in', async () => {
  const { port } = await host();
  const own = { origin: `http://127.0.0.1:${port}` };
  expect(await upgradeStatus(port, '/other', own)).toBe(404);
  expect(await upgradeStatus(port, '/ws', { origin: 'https://evil.example' })).toBe(403);
  expect(await upgradeStatus(port, '/ws', own)).toBe(101);
  const denied = await host({ authenticate: async () => null });
  expect(await upgradeStatus(denied.port, '/ws', { origin: `http://127.0.0.1:${denied.port}` })).toBe(401);
});

test('frames sent with the upgrade request are read, and nothing after a protocol violation is', async () => {
  const { port, got, isClosed } = await host();
  const client = connect(port, '127.0.0.1');
  const handshake = `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`;
  client.write(Buffer.concat([Buffer.from(handshake), frame('first'), frame('unmasked', false), frame('after')]));
  await new Promise<void>((resolve) => client.on('close', () => resolve()).resume());

  expect(got).toEqual(['first']);
  expect(isClosed()).toBe(true);
});

test('text sent to the browser is framed with its length in bytes, in each length form, and arrives whole', async () => {
  const texts = ['é'.repeat(100), 'é'.repeat(40_000)]; // 200 and 80,000 bytes: the 2-byte and 8-byte length forms
  const server = createServer();
  server.on('upgrade', (req, socket, head) =>
    acceptWebSocket(req, socket, head, (peer) => {
      for (const text of texts) peer.send(text);
      return { message: () => undefined, closed: () => undefined };
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const port = (server.address() as AddressInfo).port;
  const expected = 2 + 2 + 200 + 2 + 8 + 80_000;
  const client = connect(port, '127.0.0.1');
  client.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  const chunks: Buffer[] = [];
  const raw = await new Promise<Buffer>((resolve) =>
    client.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      const all = Buffer.concat(chunks);
      const start = all.indexOf('\r\n\r\n') + 4;
      if (start >= 4 && all.length - start >= expected) resolve(all.subarray(start));
    }),
  );
  client.destroy();

  expect([raw[0], raw[1], raw.readUInt16BE(2)]).toEqual([0x81, 126, 200]);
  expect(raw.subarray(4, 204).toString()).toBe(texts[0]);
  expect([raw[204], raw[205], raw.readBigUInt64BE(206)]).toEqual([0x81, 127, 80_000n]);
  expect(raw.subarray(214, 214 + 80_000).toString()).toBe(texts[1]);
});

test('an RPC answer too large for one message is refused for that call, and the socket stays open', async () => {
  const req = new IncomingMessage(new Socket());
  req.headers = { upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' };
  const writes: Buffer[] = [];
  const socket = new Duplex({ read() {}, write(chunk: Buffer, _, done) { writes.push(chunk); done(); } });
  const mux = new Multiplexer({
    global: { 'global.settings.get': async () => ({ huge: 'x'.repeat(16 * 1024 * 1024) }) as never },
    engines: { hold: async () => () => undefined, send: () => true },
    readView: () => { throw new Error('no view is read'); },
    project: { rpcs: {}, views: {}, streams: {} },
  });
  let receive: ((text: string) => void) | undefined;
  acceptWebSocket(req, socket, Buffer.alloc(0), (peer) => {
    const client = mux.connect(peer);
    receive = client.message;
    return client;
  });
  try {
    receive?.(JSON.stringify({ type: 'rpc.call', callId: 7, call: { name: 'global.settings.get', input: {} } }));
    await new Promise((resolve) => setImmediate(resolve));
    receive?.(JSON.stringify({ type: 'client.ping' }));
    expect(socket.destroyed).toBe(false);
    const said = writes.map((chunk) => chunk.toString()).filter((text) => text.startsWith('{'));
    expect(said.map((text) => JSON.parse(text) as unknown)).toEqual([
      { type: 'rpc.error', callId: 7, error: { code: 'failed', message: expect.stringContaining('too large') as string } },
      { type: 'server.pong' },
    ]);
  } finally {
    socket.destroy();
  }
});
