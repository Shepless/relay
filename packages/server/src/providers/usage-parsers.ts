// Pure readers of what a tool says about its own usage: the `/usage` text Claude Code and Antigravity print, and the
// rate-limit events Codex writes to its session files. No model call is ever needed to produce either.
import { quotaWindowsFor } from '@relay-v3/contract';
import { asObject, type Json } from './json';
import type { UsageReadResult } from './types';

type Window = UsageReadResult['windows'][number];

const PERCENT_USED = /(\d+(?:\.\d+)?)\s*%\s*used/i;
const RESETS = /^resets?\b/i;
/** `**Weekly · all models** — **71%** · Resets Dec 11, 5:00 PM UTC` */
const BOLD_WINDOW = /^\*\*(.+?)\*\*\s*[—–-]\s*\*\*(\d+(?:\.\d+)?)%\*\*(?:\s*·\s*(resets?\b.*))?$/i;
/** `Current week (all models): 63% used · resets Nov 20 at 4:59pm (Europe/London)` */
const INLINE_WINDOW = /^(current [^:]+):\s*(\d+(?:\.\d+)?)%\s*used(?:\s*·\s*(resets?\b.*))?$/i;
/** `Dec 11, 5:00 PM UTC`, `Nov 20 at 4:59pm (Europe/London)`, `3pm (Europe/London)`: an optional date, a time, a zone. */
const RESET_TIME = /^(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,|\s+at)?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(?([^()]+?)\)?$/i;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY_MS = 86_400_000;

const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'usage';

/** The models a heading limits, `Current week (Opus)` or `Weekly · Fable`; null for all models. */
function scopeOf(heading: string): string | null {
  const scope = (/\(([^)]+)\)\s*$/.exec(heading) ?? /·\s*([^·]+)$/.exec(heading))?.[1]?.trim() ?? null;
  return scope === null || /^all\b/i.test(scope) ? null : scope;
}

/** `base`, else `base-2`, `base-3`…: an id no window in `windows` has, so two headings never share one. */
function freeId(base: string, windows: readonly Window[]): string {
  let id = base;
  for (let n = 2; windows.some((window) => window.id === id); n += 1) id = `${base}-${n}`;
  return id;
}

/** Minutes `zone` (`UTC`, `GMT+7`, `UTC-05:30` or an IANA name) is ahead of UTC at `at`; null when it is not a zone. */
function zoneOffset(zone: string, at: number): number | null {
  const fixed = /^(?:utc|gmt|z)(?:([+-])(\d{1,2})(?::?(\d{2}))?)?$/i.exec(zone.trim());
  if (fixed) return fixed[1] === undefined ? 0 : (fixed[1] === '-' ? -1 : 1) * (Number(fixed[2]) * 60 + Number(fixed[3] ?? 0));
  try {
    const name = new Intl.DateTimeFormat('en-US', { timeZone: zone.trim(), timeZoneName: 'longOffset' }).formatToParts(at).find((part) => part.type === 'timeZoneName')?.value;
    return name === undefined ? null : zoneOffset(name, at);
  } catch {
    return null; // not an IANA zone Node knows
  }
}

/** The epoch ms of `hour:minute` in a zone `offset` minutes ahead of UTC, on `month`/`day` (else today), next after `now`. */
function nextMoment(month: number | null, day: number, hour: number, minute: number, offset: number, now: number): number {
  const local = new Date(now + offset * 60_000);
  const year = local.getUTCFullYear();
  const at = (inYear: number, dayShift = 0): number =>
    Date.UTC(inYear, month ?? local.getUTCMonth(), (month === null ? local.getUTCDate() : day) + dayShift, hour, minute) - offset * 60_000;
  if (month === null) return at(year) > now ? at(year) : at(year, 1);
  // a reset is in the future: a date that looks past belongs to next year
  return at(year) < now - DAY_MS ? at(year + 1) : at(year);
}

/**
 * The moment a `Resets …` phrase names, in epoch ms: the next such moment after `now`, since Claude writes no year
 * (and no date at all for a reset later today). Null when it names no zone, as a wall-clock time alone is no moment.
 */
function parseReset(phrase: string, now: number): number | null {
  const match = RESET_TIME.exec(phrase.replace(RESETS, '').trim());
  if (!match) return null;
  const [, monthName, day, hour, minute = '0', half, zone] = match;
  const offset = zoneOffset(zone!, now);
  const month = monthName === undefined ? null : MONTHS.indexOf(monthName.toLowerCase());
  if (offset === null || month === -1 || Number(hour) < 1 || Number(hour) > 12 || Number(minute) > 59) return null;
  const hour24 = (Number(hour) % 12) + (half!.toLowerCase() === 'pm' ? 12 : 0);
  const guess = nextMoment(month, Number(day), hour24, Number(minute), offset, now);
  // the zone's offset at the reset itself, which a daylight-saving change between now and then moves
  const offsetThen = zoneOffset(zone!, guess) ?? offset;
  return offsetThen === offset ? guess : nextMoment(month, Number(day), hour24, Number(minute), offsetThen, now);
}

/** A one-line window, bold or `Current …:`, as its label, percent used and reset phrase; null for any other line. */
function inlineWindow(line: string): [label: string, usedPercent: number, reset: string | null] | null {
  const match = BOLD_WINDOW.exec(line) ?? INLINE_WINDOW.exec(line);
  return match ? [match[1]!.replace(/\\(.)/g, '$1').trim(), Number(match[2]), match[3]?.trim() ?? null] : null;
}

/** A line that only draws the meter (`███▌`) or is blank says nothing of its own. */
const isHeading = (line: string): boolean => /[A-Za-z]/.test(line) && !PERCENT_USED.test(line) && !RESETS.test(line);

/**
 * The windows Claude Code's `/usage` answer lists, in any of the shapes it has printed: one line each
 * (`**Weekly · Fable** — **84%** · Resets …` or `Current week (Opus): 63% used · resets …`), or a heading, a `N% used`
 * line and an optional `Resets …` line. The reset phrase is kept as the window's status and read as a time when it can be.
 */
export function parseClaudeUsage(text: string, now: number): Window[] {
  const windows: Window[] = [];
  const add = (label: string, usedPercent: number, reset: string | null): void => {
    windows.push({ id: freeId(slug(label), windows), label, scope: scopeOf(label), usedPercent, resetsAt: reset === null ? null : parseReset(reset, now), status: reset });
  };
  let heading: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/[█▉▊▋▌▍▎▏░▒▓]/g, '').trim();
    const inline = inlineWindow(line);
    const used = PERCENT_USED.exec(line);
    const last = windows.at(-1);
    if (inline) {
      add(...inline);
      heading = null;
    } else if (used && heading !== null) {
      add(heading, Number(used[1]), null);
      heading = null;
    } else if (RESETS.test(line) && last && last.status === null && heading === null) {
      windows[windows.length - 1] = { ...last, resetsAt: parseReset(line, now), status: line };
    } else if (isHeading(line)) {
      heading = line.replace(/\*\*/g, '').trim();
    }
  }
  return windows;
}

/** `Gemini Models` → `Gemini`, `Claude and GPT models` → `Claude & GPT`. */
const groupScope = (group: string): string => group.replace(/\s+models?$/i, '').replace(/\s+and\s+/i, ' & ').trim();

/** `Weekly Limit Remaining` → `Weekly limit`, `Five Hour Limit Remaining` → `5-hour limit`. */
function agyLimitLabel(limit: string): string {
  const plain = limit.replace(/\s*remaining$/i, '').trim().toLowerCase();
  const named = plain.replace(/^five[\s-]hour\b/, '5-hour');
  return named.charAt(0).toUpperCase() + named.slice(1);
}

/** `2026-12-11 17:00 UTC` or ISO → epoch ms; null when unreadable or at/before the epoch (Antigravity's "no reset set"). */
function agyReset(text: string | undefined): number | null {
  const iso = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(?:z|utc)?$/i.exec(text?.trim() ?? '');
  const at = iso ? Date.parse(`${iso[1]}T${iso[2]}Z`) : NaN;
  return Number.isFinite(at) && at > 0 ? at : null;
}

/**
 * The windows `agy -p /usage` prints: rows of model group, limit, percentage and reset, its columns split by tabs or
 * aligned with two or more spaces. A `… Remaining` limit gives what is left, so what is used is the rest of 100. Only the
 * Gemini rows are kept: Relay runs no Claude or GPT model through Antigravity.
 */
export function parseAntigravityUsage(text: string): readonly Window[] {
  const windows: Window[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [group, limit, percent, reset] = line.trim().split(/\s*\t\s*|\s{2,}/).map((cell) => cell.trim());
    const value = /^(\d+(?:\.\d+)?)%$/.exec(percent ?? '');
    if (!value || !group || !limit) continue;
    const scope = groupScope(group);
    const label = `${scope} · ${agyLimitLabel(limit)}`;
    const shown = Number(value[1]);
    const usedPercent = /remaining$/i.test(limit) ? Math.max(0, Math.round((100 - shown) * 10) / 10) : shown;
    windows.push({ id: freeId(slug(label), windows), label, scope, usedPercent, resetsAt: agyReset(reset), status: null });
  }
  return quotaWindowsFor('agy', windows);
}

const asNumber = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** One Codex rate-limit entry (`primary` or `secondary`) as a window; its reset is absolute or counted from `at` (when known). */
function codexWindow(key: string, entry: Json | null, at: number | null): Window[] {
  const used = asNumber(entry?.['used_percent']);
  if (entry === null || used === null) return [];
  const minutes = asNumber(entry['window_minutes']);
  const resetsAtSeconds = asNumber(entry['resets_at']);
  const resetsIn = asNumber(entry['resets_in_seconds']);
  const resetsAt = resetsAtSeconds !== null ? resetsAtSeconds * 1000 : resetsIn !== null && at !== null ? at + resetsIn * 1000 : null;
  const label = minutes === null ? key : minutes % 1440 === 0 ? `${minutes / 1440}-day limit` : `${Math.round(minutes / 60)}-hour limit`;
  return [{ id: key, label, scope: null, usedPercent: used, resetsAt, status: null }];
}

/** The windows of the last `token_count` event with `rate_limits` in a Codex session file's JSON lines; [] when none. */
export function parseCodexRateLimits(jsonl: string): Window[] {
  const lines = jsonl.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!.trim();
    if (!line.includes('rate_limits')) continue;
    let event: Json | null;
    try {
      event = asObject(JSON.parse(line));
    } catch {
      continue;
    }
    const limits = asObject(asObject(event?.['payload'])?.['rate_limits']);
    if (!limits) continue;
    const parsed = Date.parse(String(event?.['timestamp'] ?? ''));
    const at = Number.isFinite(parsed) ? parsed : null;
    return [...codexWindow('primary', asObject(limits['primary']), at), ...codexWindow('secondary', asObject(limits['secondary']), at)];
  }
  return [];
}

const COPILOT_UNITS: Readonly<Record<string, { unit: 'credits' | 'requests'; label: string }>> = {
  credit: { unit: 'credits', label: 'AI credits' },
  request: { unit: 'requests', label: 'Premium requests' },
};
const copilotUnitOf = (text: string) => COPILOT_UNITS[/credit/i.test(text) ? 'credit' : 'request']!;

/** A metered Copilot window; a capped one carries its percent, an uncapped one never limits anything. */
function meteredWindow(id: string, unit: 'credits' | 'requests', label: string, used: number, limit: number | null, resetsAt: number | null, note: string | null): Window {
  const capped = limit !== null && limit > 0;
  return {
    id, label, scope: null, usedPercent: capped ? Math.min(100, (used / limit) * 100) : 0, resetsAt, status: null,
    usedValue: used, limitValue: capped ? limit : null, unit, unlimited: !capped, note,
  };
}

/** The quota snapshots `chat` and `completions` report are unmetered features, not a quota to show. */
const COPILOT_FEATURE_SNAPSHOTS = new Set(['chat', 'completions']);

/**
 * The windows of GitHub's `copilot_internal/user` answer: each metered `quota_snapshots` entry (AI credits, or the legacy
 * `premium_interactions`), capped by its entitlement or uncapped by the organization; `quota_reset_date_utc` is the reset.
 */
export function parseCopilotUserUsage(body: unknown): Window[] {
  const user = asObject(body);
  const snapshots = asObject(user?.['quota_snapshots']);
  if (!user || !snapshots) return [];
  const parsedReset = Date.parse(String(user['quota_reset_date_utc'] ?? user['quota_reset_date'] ?? ''));
  const resetsAt = Number.isFinite(parsedReset) ? parsedReset : null;
  return Object.entries(snapshots).flatMap(([key, value]) => {
    const snapshot = asObject(value);
    if (!snapshot || COPILOT_FEATURE_SNAPSHOTS.has(key)) return [];
    const { unit, label } = copilotUnitOf(key);
    const entitlement = asNumber(snapshot['entitlement']);
    const remaining = asNumber(snapshot['remaining']) ?? asNumber(snapshot['quota_remaining']);
    const unlimited = snapshot['unlimited'] === true;
    const used = asNumber(snapshot['used']) ?? (entitlement !== null && remaining !== null ? Math.max(0, entitlement - remaining) : null);
    if (unlimited) {
      return used === null ? [] : [meteredWindow(slug(key), unit, label, used, null, resetsAt, 'No monthly limit set by your organization')];
    }
    return entitlement !== null && used !== null ? [meteredWindow(slug(key), unit, label, used, entitlement, resetsAt, null)] : [];
  });
}

const COPILOT_UNCAPPED = /([\d,]+(?:\.\d+)?)\s+(ai credits?|premium (?:requests?|interactions?))\s+used\b.*\bno\b[^·]*\blimit\b(.*)/i;
const COPILOT_CAPPED = /([\d,]+(?:\.\d+)?)\s*(?:\/|of)\s*([\d,]+(?:\.\d+)?)\s+(ai credits?|premium (?:requests?|interactions?))\s+used\b(.*)/i;
const COPILOT_RESET = /resets?\s+(?:on\s+)?(\d{4}-\d{2}-\d{2})/i;
const number = (text: string): number => Number(text.replace(/,/g, ''));

/** The windows Copilot CLI's `/usage` transcript prints, e.g. `62,056 AI credits used · No monthly limit set by your organization`. */
export function parseCopilotCliUsage(text: string): Window[] {
  return text.split('\n').flatMap((raw) => {
    const line = raw.replace(/[*_`]/g, '').trim();
    const reset = COPILOT_RESET.exec(line)?.[1];
    const resetsAt = reset === undefined ? null : Date.parse(`${reset}T00:00:00Z`);
    const capped = COPILOT_CAPPED.exec(line);
    if (capped) {
      const { unit, label } = copilotUnitOf(capped[3]!);
      return [meteredWindow(unit, unit, label, number(capped[1]!), number(capped[2]!), resetsAt, null)];
    }
    const uncapped = COPILOT_UNCAPPED.exec(line);
    if (!uncapped) return [];
    const { unit, label } = copilotUnitOf(uncapped[2]!);
    const note = line.slice(line.search(/\bno\b/i)).split('·')[0]!.trim();
    return [meteredWindow(unit, unit, label, number(uncapped[1]!), null, resetsAt, note)];
  });
}
