import type { IncomingHttpHeaders } from 'node:http';

/** Who a request comes from, once its provider has verified it. */
export interface Identity {
  readonly subject: string;
  readonly email?: string;
}

/** What a provider may look at: the request's headers and the address it came from. */
export interface AuthRequest {
  readonly headers: IncomingHttpHeaders;
  readonly remoteAddress: string | undefined;
}

/**
 * The edge check every request but a loopback health probe passes. `null` means "not let in" (no credential, or a
 * forged, expired or foreign one); a throw means the provider itself could not decide (its keys could not be fetched).
 */
export interface AuthProvider {
  authenticate(request: AuthRequest): Promise<Identity | null>;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export const isLoopback = (address: string | undefined): boolean => address !== undefined && LOOPBACK.has(address);

/** Local development: whoever reaches the server from this machine is the owner, and nobody else is let in. */
export function localProvider(): AuthProvider {
  return { authenticate: async ({ remoteAddress }) => (isLoopback(remoteAddress) ? { subject: 'local' } : null) };
}

/** An OIDC (or any bearer-token) edge: the token from `Authorization: Bearer …` goes to `verify`, which says who it is. */
export function bearerProvider(verify: (token: string) => Promise<Identity | null>): AuthProvider {
  return {
    authenticate: async ({ headers }) => {
      const match = /^Bearer\s+(\S+)$/i.exec(headers.authorization ?? '');
      return match?.[1] ? verify(match[1]) : null;
    },
  };
}
