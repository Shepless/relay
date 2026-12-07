import { createServer, request, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterEach, expect, test } from 'vitest';
import { localProvider, type AuthProvider } from '../auth/provider';
import { guardedUpgrade } from '../index';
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
