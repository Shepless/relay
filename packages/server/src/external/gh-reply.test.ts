import { describe, expect, it } from 'vitest';
import { resetTime, splitResponse } from './gh-reply';

describe('splitResponse', () => {
  it('reads status, lowercased headers and a JSON body', () => {
    const r = splitResponse('HTTP/2.0 200 OK\r\nX-RateLimit-Reset: 1700\r\n\r\n{"data":{"a":1}}');
    expect(r.status).toBe(200);
    expect(r.headers.get('x-ratelimit-reset')).toBe('1700');
    expect(r.body).toEqual({ data: { a: 1 } });
  });

  it('gives an undefined body for an empty 204', () => {
    const r = splitResponse('HTTP/2.0 204 No Content\r\nServer: GitHub.com\r\n\r\n');
    expect(r.status).toBe(204);
    expect(r.body).toBeUndefined();
  });

  it('gives an undefined body for unreadable output', () => {
    expect(splitResponse('not json').body).toBeUndefined();
    expect(splitResponse('not json').status).toBeNull();
  });
});

describe('resetTime', () => {
  it('prefers retry-after, then the reset epoch, else null', () => {
    expect(resetTime(new Map([['retry-after', '30']]), 1000)).toBe(31000);
    expect(resetTime(new Map([['x-ratelimit-reset', '5']]), 1000)).toBe(5000);
    expect(resetTime(new Map(), 1000)).toBeNull();
  });
});
