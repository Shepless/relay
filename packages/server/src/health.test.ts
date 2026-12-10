import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { expect, test } from 'vitest';
import { openDatabase } from '@relay-v3/storage';
import { handleRequest } from './index';

function respond(url: string): { status: number; body: string } {
  const out = { status: 0, body: '' };
  const res = Object.assign(new EventEmitter(), {
    writeHead(status: number) { out.status = status; return res; },
    end(body?: string) { out.body = body ?? ''; return res; },
  });
  handleRequest(openDatabase(':memory:'), { method: 'GET', url } as IncomingMessage, res as unknown as ServerResponse);
  return out;
}

test('GET /healthz answers 200 with the JSON report; any other path is 404', () => {
  expect(respond('/healthz')).toEqual({ status: 200, body: '{"ok":true,"foreignKeys":true}' });
  expect(respond('/other').status).toBe(404);
});
