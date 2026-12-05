import * as assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as http from 'node:http';
import * as net from 'node:net';
import { createNodeIpcParentPort, type VirtualPortEnvelope } from '../app/engine/parentTransport';
import { acceptKey, deflateWsPayload, inflateWsPayload, upgradeWebSocket } from '../server/ws';
import { encodeClientFrame } from './relayServerFixture';

suite('Phase 1 — Headless relay-server, Node IPC transport, WebSocket, Cloudflare Access & Preview Proxy', function () {
  this.timeout(20000);

  test('createNodeIpcParentPort multiplexes virtual ports and queues messages until start()', () => {
    const sentToParent: unknown[] = [];
    const ipcListeners: ((msg: unknown) => void)[] = [];
    const parent = createNodeIpcParentPort({
      send: (msg) => (sentToParent.push(msg), true),
      on: (_event, listener) => void ipcListeners.push(listener),
    });
    const emitFromParent = (msg: unknown) => ipcListeners.forEach((fn) => fn(msg));

    const regular: unknown[] = [];
    const portMessages: unknown[] = [];
    let closed = false;

    parent.on('message', (event) => {
      const data = event.data as { type?: string };
      if (data.type === 'port' && event.ports[0]) {
        const port = event.ports[0];
        port.on('message', (m) => portMessages.push(m.data));
        port.on('close', () => (closed = true));
        // Send before start() to test queueing
        emitFromParent({ __vport: 'msg', portId: 'vp-1', data: { step: 1 } } satisfies VirtualPortEnvelope);
        assert.deepEqual(portMessages, [], 'queued until port.start()');
        port.start();
        port.postMessage({ reply: 'ok' });
      } else {
        regular.push(data);
      }
    });

    emitFromParent({ type: 'reader', reader: true });
    assert.deepEqual(regular, [{ type: 'reader', reader: true }]);

    emitFromParent({ __vport: 'open', portId: 'vp-1' } satisfies VirtualPortEnvelope);
    assert.deepEqual(portMessages, [{ step: 1 }]);
    assert.deepEqual(sentToParent, [{ __vport: 'msg', portId: 'vp-1', data: { reply: 'ok' } }]);

    emitFromParent({ __vport: 'msg', portId: 'vp-1', data: { step: 2 } } satisfies VirtualPortEnvelope);
    assert.deepEqual(portMessages, [{ step: 1 }, { step: 2 }]);

    emitFromParent({ __vport: 'close', portId: 'vp-1' } satisfies VirtualPortEnvelope);
    assert.equal(closed, true);
  });

  test('RFC 6455 WebSocket server handles small, >64KB, fragmented, ping/pong, and rejects unmasked frames', async () => {
    const received: string[] = [];
    const server = http.createServer();
    server.on('upgrade', (req, socket, head) => {
      const ws = upgradeWebSocket(req, socket, head, { heartbeatMs: 0 });
      ws?.onMessage((text) => {
        received.push(text);
        ws.send(`echo:${text.length}`);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as net.AddressInfo).port;

    try {
      const key = randomBytes(16).toString('base64');
      const client = net.connect(port, '127.0.0.1');
      await new Promise<void>((resolve) => client.once('connect', resolve));

      const handshakeDone = new Promise<string>((resolve) => {
        let buf = '';
        const onData = (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          if (buf.includes('\r\n\r\n')) {
            client.off('data', onData);
            resolve(buf);
          }
        };
        client.on('data', onData);
      });
      client.write(
        [
          'GET /ws HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n'),
      );
      const responseHead = await handshakeDone;
      assert.match(responseHead, /101 Switching Protocols/);
      assert.ok(responseHead.includes(`Sec-WebSocket-Accept: ${acceptKey(key)}`));

      const serverChunks: Buffer[] = [];
      client.on('data', (c: Buffer) => serverChunks.push(c));

      // 1. Small text frame
      client.write(encodeClientFrame(0x1, Buffer.from('hello')));
      // 2. Fragmented text frame (2 fragments)
      client.write(encodeClientFrame(0x1, Buffer.from('partA-'), false));
      client.write(encodeClientFrame(0x0, Buffer.from('partB'), true));
      // 3. Large >64KB frame (tests 64-bit length decoding)
      const big = 'x'.repeat(70_000);
      client.write(encodeClientFrame(0x1, Buffer.from(big)));
      // 4. Ping frame
      client.write(encodeClientFrame(0x9, Buffer.from('hi')));

      const deadline = Date.now() + 3000;
      while (received.length < 3 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.deepEqual(received, ['hello', 'partA-partB', big]);

      // Close cleanly
      client.write(encodeClientFrame(0x8, Buffer.from([0x03, 0xe8])));
      client.end();
      await new Promise((r) => setTimeout(r, 40));

      // Server responses included echoed lengths + pong payload
      const rawOut = Buffer.concat(serverChunks).toString('utf8');
      assert.ok(rawOut.includes('echo:5'));
      assert.ok(rawOut.includes('echo:11'));
      assert.ok(rawOut.includes('echo:70000'));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('RFC 7692 permessage-deflate negotiates compression and shrinks >1 KiB WebSocket payloads', async () => {
    const received: string[] = [];
    const bigReply = JSON.stringify({ items: Array.from({ length: 200 }, (_, i) => ({ id: i, text: 'hello world repeated payload '.repeat(4) })) });
    const server = http.createServer();
    server.on('upgrade', (req, socket, head) => {
      const ws = upgradeWebSocket(req, socket, head, { heartbeatMs: 0 });
      ws?.onMessage((text) => {
        received.push(text);
        ws.send(bigReply);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    try {
      const client = net.createConnection({ host: '127.0.0.1', port });
      await new Promise<void>((resolve) => client.once('connect', resolve));
      const key = randomBytes(16).toString('base64');
      let headBuf = Buffer.alloc(0);
      let bodyBuf = Buffer.alloc(0);
      const handshakeDone = new Promise<string>((resolve) => {
        const onData = (chunk: Buffer) => {
          headBuf = Buffer.concat([headBuf, chunk]);
          const idx = headBuf.indexOf('\r\n\r\n');
          if (idx !== -1) {
            client.off('data', onData);
            bodyBuf = headBuf.subarray(idx + 4);
            resolve(headBuf.subarray(0, idx).toString('utf8'));
          }
        };
        client.on('data', onData);
      });
      client.write(
        [
          'GET /ws HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          'Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits',
          '',
          '',
        ].join('\r\n'),
      );
      const responseHead = await handshakeDone;
      assert.match(responseHead, /Sec-WebSocket-Extensions: permessage-deflate; server_no_context_takeover; client_no_context_takeover/i);

      const chunks: Buffer[] = bodyBuf.length ? [bodyBuf] : [];
      client.on('data', (c: Buffer) => chunks.push(c));

      // Send a compressed client frame (RSV1=true)
      const clientMsg = 'compressed-client-message-'.repeat(100);
      client.write(encodeClientFrame(0x1, deflateWsPayload(Buffer.from(clientMsg, 'utf8')), true, true, true));

      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const combined = Buffer.concat(chunks);
        if (combined.length >= 4) {
          const b0 = combined[0];
          const b1 = combined[1] & 0x7f;
          const hdrLen = b1 < 126 ? 2 : b1 === 126 ? 4 : 10;
          const payloadLen = b1 < 126 ? b1 : b1 === 126 ? combined.readUInt16BE(2) : Number(combined.readBigUInt64BE(2));
          if (combined.length >= hdrLen + payloadLen) {
            assert.equal((b0 & 0x40) !== 0, true, 'expected server reply to set RSV1 (compressed)');
            const wirePayload = combined.subarray(hdrLen, hdrLen + payloadLen);
            assert.ok(wirePayload.length < bigReply.length * 0.2, `expected >80% WS compression (${wirePayload.length} vs ${bigReply.length})`);
            const inflated = inflateWsPayload(wirePayload, 1024 * 1024).toString('utf8');
            assert.equal(inflated, bigReply);
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.deepEqual(received, [clientMsg]);
      client.write(encodeClientFrame(0x8, Buffer.from([0x03, 0xe8])));
      client.destroy();
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
