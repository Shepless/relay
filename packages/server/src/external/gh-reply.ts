/** A parsed `gh api --include` reply. `body` is undefined when it is empty (e.g. 204) or not JSON; `status` is null when there is no status line. */
export interface GhReply { readonly status: number | null; readonly headers: Map<string, string>; readonly body: unknown }

/** `gh api --include` prints the status line and headers, a blank line, then the body. */
export function splitResponse(stdout: string): GhReply {
  const headers = new Map<string, string>();
  const split = /\r?\n\r?\n/.exec(stdout);
  const head = split ? stdout.slice(0, split.index) : '';
  const lines = head.split(/\r?\n/);
  const status = /^HTTP\/\S+\s+(\d{3})/.exec(lines[0] ?? '');
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  const raw = split ? stdout.slice(split.index + split[0].length) : stdout;
  const parsed = { status: status ? Number(status[1]) : null, headers };
  if (raw.trim() === '') return { ...parsed, body: undefined };
  try {
    return { ...parsed, body: JSON.parse(raw) as unknown };
  } catch {
    return { ...parsed, body: undefined };
  }
}

/** When GitHub says the limit lifts (`retry-after` seconds, else `x-ratelimit-reset` epoch seconds), or null. */
export function resetTime(headers: ReadonlyMap<string, string>, now: number): number | null {
  const retry = Number(headers.get('retry-after'));
  if (headers.has('retry-after') && Number.isFinite(retry)) return now + retry * 1000;
  const reset = Number(headers.get('x-ratelimit-reset'));
  return headers.has('x-ratelimit-reset') && Number.isFinite(reset) ? reset * 1000 : null;
}
