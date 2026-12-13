// The `X-Docker-Token` check (legacy `X-Updater-Token` still accepted) every `relay-updater` route passes first. Only `node:*` modules may be imported here.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

const digest = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest();

/**
 * Whether the request carries the expected token. Both sides are hashed first, so the comparison is constant-time
 * whatever the length of what was sent; an empty expected token matches nothing.
 */
export function tokenMatches(headers: IncomingHttpHeaders, expected: string): boolean {
  const raw = headers['x-docker-token'] ?? headers['x-updater-token'];
  const sent = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
  if (expected === '' || sent === '') return false;
  return timingSafeEqual(digest(sent), digest(expected));
}
