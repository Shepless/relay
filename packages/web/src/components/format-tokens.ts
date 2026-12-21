import { normalizePlanTier, type QuotaWindow } from '@relay-v3/contract';

const COMPACT = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

/** A count as a reader says it (`48.2k`, `1.2m`): the one compact token figure every chat and timeline line shares. */
export const compactTokens = (count: number): string => COMPACT.format(count).toLowerCase();

/** A prompt's size: fresh input plus cache reads and writes, the one total every Relay usage surface reports as "in". */
export const promptTokens = (counts: { readonly inputTokens: number; readonly cacheReadTokens: number; readonly cacheWriteTokens: number }): number =>
  counts.inputTokens + counts.cacheReadTokens + counts.cacheWriteTokens;

/** A whole count with thousands separators (`48,213`): what the hover breakdown shows beside the compact figure. */
export const exactTokens = (count: number): string => Math.round(count).toLocaleString('en-US');

/**
 * The share of a step's prompt served from cache, over the same denominator as every other Relay cache figure
 * (`input + cacheRead + cacheWrite`), or null when it cannot be said honestly: no prompt, or a step with partial
 * telemetry that saw no cache reads (its cached turns may simply not have reported). A partial step that did report
 * cache reads is a lower bound, so it is marked `approx`.
 */
export function cacheHitPercent(input: number, cacheRead: number, cacheWrite: number, partial: boolean): { readonly percent: number; readonly approx: boolean } | null {
  const total = input + cacheRead + cacheWrite;
  if (total === 0 || (partial && cacheRead === 0)) return null;
  return { percent: Math.round((cacheRead / total) * 100), approx: partial };
}

const UNIT_LABEL = { credits: 'AI credits', requests: 'requests' } as const;

function meteredAmount(unit: 'credits' | 'requests' | 'usd', value: number): string {
  if (unit === 'usd') return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return Math.round(value).toLocaleString('en-US');
}

const resetText = (resetsAt: number): string => `resets ${new Date(resetsAt).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`;

/** When a window resets, as Settings and `/usage` both say it: its time while still ahead; once past, nothing (its figures are the last poll's); with no reset, what the tool said. */
export const resetNote = (window: QuotaWindow, now: number): string | null =>
  window.resetsAt === null ? window.status : window.resetsAt > now ? resetText(window.resetsAt) : null;

/**
 * How a quota window reads at `now`, shared by Settings and `/usage`. `percent` is the bar to draw, or null for an
 * uncapped (`unlimited`) metered window: a bare counter, as a 0 % bar would claim a limit that does not exist. A metered
 * window without a limit that is not `unlimited` is a spent organization pool: its meter is drawn. A window whose reset
 * has passed counts nothing used, as the router reads it, whatever the last poll said. `detail` is the provider's note.
 */
export function formatQuotaWindow(window: QuotaWindow, percent: number, now: number): { readonly text: string; readonly percent: number | null; readonly detail: string | null } {
  const detail = window.note ?? null;
  const unit = window.unit ?? 'percent';
  const rounded = Math.min(100, Math.round(percent));
  if (unit === 'percent' || window.usedValue == null) return { text: `${rounded}%`, percent: rounded, detail };
  const suffix = unit === 'usd' ? '' : ` ${UNIT_LABEL[unit]}`;
  const used = meteredAmount(unit, window.resetsAt !== null && window.resetsAt <= now ? 0 : window.usedValue);
  if (window.unlimited === true) return { text: `${used}${suffix} used`, percent: null, detail };
  if (window.limitValue == null) return { text: `${used}${suffix} used · ${rounded}%`, percent: rounded, detail };
  return { text: `${used} / ${meteredAmount(unit, window.limitValue)}${suffix} · ${rounded}%`, percent: rounded, detail };
}

const EMAIL_ORG_BOILERPLATE = /^[^\s@]+@[^\s@]+['’]s\s+organization$/i;

function isRedundantLabel(label: string | null, email: string | null): boolean {
  if (label === null) return true;
  if (EMAIL_ORG_BOILERPLATE.test(label)) return true;
  if (email === null) return false;
  const lowerLabel = label.toLowerCase();
  const lowerEmail = email.toLowerCase();
  return lowerLabel === lowerEmail || lowerLabel === `${lowerEmail}'s organization` || lowerLabel === `${lowerEmail}’s organization`;
}

function cleanAccountLabel(
  account: { readonly label: string | null; readonly email: string | null },
  plan: string | null,
  includePlan: boolean,
): string | null {
  const label = account.label?.trim() || null;
  const email = account.email?.trim() || null;
  if (isRedundantLabel(label, email)) return null;
  if (!includePlan && plan !== null && label!.toLowerCase() === plan.toLowerCase()) return null;
  return label;
}

/**
 * Calm middot-joined account parts (`label`, optional `email`, optional normalized `plan`), dropping `<email>'s Organization`
 * boilerplate, duplicate email labels, and matching label/plan pairs.
 */
export function formatAccountParts(
  account: { readonly label: string | null; readonly email: string | null; readonly plan: string | null } | null,
  includeEmail = false,
  includePlan = true,
): string[] {
  if (!account) return [];
  const plan = normalizePlanTier(account.plan);
  const label = cleanAccountLabel(account, plan, includePlan);
  const email = includeEmail ? (account.email?.trim() || null) : null;
  const distinctPlan = includePlan && plan !== null && plan.toLowerCase() !== label?.toLowerCase() ? plan : null;
  return [label, email, distinctPlan].filter((part): part is string => part !== null);
}
