import { normalizePublicUrl } from '@relay-v3/contract';

const PRIVATE_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa', '.ts.net'];

/** Whether a hostname could be reached from the internet: dotted, not an IP literal, not a private suffix. */
export function isPublicHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!host.includes('.') || host.includes(':') || host.includes('[') || /^\d+(?:\.\d+){3}$/.test(host)) return false;
  return host !== 'localhost' && !PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/** The address bar's origin as a Public URL guess; null unless it is already an https origin on a public host. */
export function suggestPublicUrl(location: { readonly protocol: string; readonly hostname: string; readonly origin: string }): string | null {
  if (location.protocol !== 'https:' || !isPublicHostname(location.hostname)) return null;
  const result = normalizePublicUrl(location.origin);
  return result.ok ? result.value : null;
}

/** What the owner typed as a Public URL: blank clears it; otherwise the same rule the server enforces. */
export function publicUrlCheck(text: string): { readonly value: string | null; readonly problem: string | null } {
  if (text.trim() === '') return { value: null, problem: null };
  const result = normalizePublicUrl(text);
  return result.ok ? { value: result.value, problem: null } : { value: null, problem: result.problem };
}

const WAIT_INTERVAL_MS = 2_000;
const WAIT_LIMIT_MS = 30_000;

/** Delay before re-read number `attempt` (0-based) while GitHub's first message is awaited; null once the 30 s budget is spent. */
export function nextRecheckDelay(attempt: number): number | null {
  return (attempt + 1) * WAIT_INTERVAL_MS <= WAIT_LIMIT_MS ? WAIT_INTERVAL_MS : null;
}

interface HookRow { readonly state: string; readonly problem: string | null }
interface HookHealth<Row extends HookRow> { readonly url: string | null; readonly state: string; readonly attention: readonly Row[] }

/**
 * The server lists every repository that is not verified yet as needing attention, including ones still being set up.
 * Those still connecting with nothing wrong are waiting, not failing; only the rest need the owner.
 */
export function splitAttention<Row extends HookRow>(attention: readonly Row[]): { readonly waiting: readonly Row[]; readonly problems: readonly Row[] } {
  const waiting = attention.filter((row) => (row.state === 'pending' || row.state === 'registered') && row.problem === null);
  return { waiting, problems: attention.filter((row) => !waiting.includes(row)) };
}

/** Whether GitHub's first message is still awaited for at least one repository at the saved address. */
export function isWebhookWaiting<Row extends HookRow>(webhooks: HookHealth<Row>): boolean {
  if (webhooks.url === null || (webhooks.state !== 'pending' && webhooks.state !== 'registered')) return false;
  return webhooks.attention.length === 0 || splitAttention(webhooks.attention).waiting.length > 0;
}
