// Pure readers of what a tool says about its own usage: the `/usage` text Claude Code and Antigravity print, and the
// rate-limit events Codex writes to its session files. No model call is ever needed to produce either.
import { asObject, type Json } from './json';
import type { UsageReadResult } from './types';

type Window = UsageReadResult['windows'][number];

const PERCENT_USED = /(\d+(?:\.\d+)?)\s*%\s*used/i;
const RESETS = /^resets?\b/i;

const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'usage';

/** The models a heading such as `Current week (Opus)` limits; null for all models. */
function scopeOf(heading: string): string | null {
  const scope = /\(([^)]+)\)\s*$/.exec(heading)?.[1]?.trim() ?? null;
  return scope === null || /^all\b/i.test(scope) ? null : scope;
}

/** `base`, else `base-2`, `base-3`…: an id no window in `windows` has, so two headings never share one. */
function freeId(base: string, windows: readonly Window[]): string {
  let id = base;
  for (let n = 2; windows.some((window) => window.id === id); n += 1) id = `${base}-${n}`;
  return id;
}

/** A line that only draws the meter (`███▌`) or is blank says nothing of its own. */
const isHeading = (line: string): boolean => /[A-Za-z]/.test(line) && !PERCENT_USED.test(line) && !RESETS.test(line);

/**
 * The windows a `/usage` answer lists: each heading, then a `N% used` line, then an optional `Resets …` line. The
 * reset is kept as the window's status text: it is written for people (`Resets 3pm (Europe/London)`), not as a time.
 */
export function parseUsageText(text: string): Window[] {
  const windows: Window[] = [];
  let heading: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/[█▉▊▋▌▍▎▏░▒▓]/g, '').trim();
    const used = PERCENT_USED.exec(line);
    const last = windows.at(-1);
    if (used && heading !== null) {
      windows.push({ id: freeId(slug(heading), windows), label: heading, scope: scopeOf(heading), usedPercent: Number(used[1]), resetsAt: null, status: null });
      heading = null;
    } else if (RESETS.test(line) && last && last.status === null && heading === null) {
      windows[windows.length - 1] = { ...last, status: line };
    } else if (isHeading(line)) {
      heading = line;
    }
  }
  return windows;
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
