export const DEFAULT_MAX_BYTES = 1_000_000;
const DEFAULT_TIMEOUT_MS = 10_000;
const REDACTED = '••••';
const MAX_MESSAGE_CHARS = 300;

export class BodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Response larger than ${maxBytes} bytes`);
  }
}

export interface BoundedLimits {
  timeoutMs?: number;
  maxBytes?: number;
  /** An outer deadline shared by several requests; the per-request timeout still applies. */
  signal?: AbortSignal;
}

export interface BoundedResponse {
  status: number;
  headers: Headers;
  /** Everything received so far, reading on until `until(text)` holds or the body ends. Byte-capped across calls. */
  read(until?: (text: string) => boolean): Promise<string>;
  close(): void;
}

/** One request with a deadline, no redirects and a hard cap on body bytes; the body is read lazily so event streams work. */
export async function boundedFetch(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  limits: BoundedLimits = {},
): Promise<BoundedResponse> {
  const maxBytes = limits.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeout = AbortSignal.timeout(limits.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = limits.signal ? AbortSignal.any([timeout, limits.signal]) : timeout;
  const response = await fetchImpl(url, { ...init, redirect: 'error', signal });
  const declared = Number(response.headers.get('content-length'));
  if (declared > maxBytes) {
    void response.body?.cancel().catch(() => undefined);
    throw new BodyTooLargeError(maxBytes);
  }
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  let done = reader === undefined;
  return {
    status: response.status,
    headers: response.headers,
    async read(until) {
      while (reader && !done && !until?.(text)) {
        const chunk = await reader.read();
        if (chunk.done) {
          done = true;
          text += decoder.decode();
          break;
        }
        bytes += chunk.value.byteLength;
        if (bytes > maxBytes) {
          void reader.cancel().catch(() => undefined);
          throw new BodyTooLargeError(maxBytes);
        }
        text += decoder.decode(chunk.value, { stream: true });
      }
      return text;
    },
    close() {
      done = true;
      void reader?.cancel().catch(() => undefined);
    },
  };
}

/** Masks every given secret value and any `Bearer …` run, then cuts to a short message safe to store or show. */
export function redactSecrets(text: string, values: readonly string[]): string {
  let out = text;
  for (const value of [...values].filter((v) => v.length > 0).sort((a, b) => b.length - a.length)) {
    out = out.split(value).join(REDACTED);
  }
  out = out.replace(/Bearer\s+\S+/gi, REDACTED);
  return out.length > MAX_MESSAGE_CHARS ? out.slice(0, MAX_MESSAGE_CHARS) : out;
}
