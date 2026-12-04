import type { UsageLimit } from '../../shared/contracts/usage';

/**
 * One name for each of Claude's limits, whichever way its `/usage` worded it: "Weekly · all models" and "Current
 * week (all models)" → "Weekly limit"; "Weekly · Fable" and "Current week (Fable)" → "Weekly Fable limit". Two names
 * for one limit were two rows, and an old 100% under one hid the 2% under the other (the owner, 2026-11-28).
 */
export function limitLabel(label: string): string {
  if (label === 'Weekly · all models') {
    return 'Weekly limit';
  }
  const weekly = /^Weekly · (.+)$/.exec(label);
  return weekly ? `Weekly ${weekly[1]} limit` : label;
}

/** "Oct 7, 3:00 PM GMT+7" (no year) or "5 PM" (today/tomorrow) → epoch ms of the next such moment. */
function parseReset(text: string, now = new Date()): number | undefined {
  const timeOnly = /^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)$/i.exec(text.trim());
  if (timeOnly) {
    const rawHour = Number(timeOnly[1]);
    const minute = Number(timeOnly[2] ?? '0');
    if (rawHour < 1 || rawHour > 12 || minute > 59) { return undefined; }
    const hour = (rawHour % 12) + (timeOnly[3].toUpperCase() === 'PM' ? 12 : 0);
    const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
    if (target.getTime() <= now.getTime()) {
      target.setDate(target.getDate() + 1);
    }
    return target.getTime();
  }
  const at = Date.parse(text.replace(/^(\w{3} \d{1,2}),/, `$1, ${now.getFullYear()},`));
  if (Number.isNaN(at)) { return undefined; }
  // A reset is in the future: a date that looks past belongs to next year
  return at < now.getTime() - 86_400_000 ? Date.parse(text.replace(/^(\w{3} \d{1,2}),/, `$1, ${now.getFullYear() + 1},`)) : at;
}

/** "Current week (all models)" → "Weekly limit", "Current week (Fable)" → "Weekly Fable limit", "Current session" → "5-hour limit". */
function currentLabel(label: string): string {
  const week = /^Current week \((.+)\)$/.exec(label);
  if (week) { return week[1] === 'all models' ? 'Weekly limit' : `Weekly ${week[1]} limit`; }
  return /^Current session$/i.test(label) ? '5-hour limit' : label;
}

/** "Nov 20 at 4:59pm (Europe/London)" → "Nov 20, 4:59 PM" for parseReset. */
function plainReset(text: string): string {
  return text.replace(/\s*\([^)]*\)\s*$/, '').replace(/^(\w{3} \d{1,2}) at /, '$1, ').replace(/(\d)(am|pm)$/i, (_, d, ap) => `${d} ${ap.toUpperCase()}`);
}

/**
 * Limits in claude-agent-acp's `/usage` reply, in either format it has used:
 * `**5-hour limit** — **42%** · Resets Oct 7, 3:00 PM GMT+7`, or (2026-11)
 * `Current week (all models): 63% used · resets Nov 20 at 4:59pm (Europe/London)`.
 */
export function parseUsageMarkdown(markdown: string): UsageLimit[] {
  const limits: UsageLimit[] = [];
  for (const m of markdown.matchAll(/^\*\*(.+?)\*\* — \*\*(\d+(?:\.\d+)?)%\*\*(?: · Resets (.+))?$/gm)) {
    const label = limitLabel(m[1].replace(/\\(.)/g, '$1'));
    limits.push({ label, usedPercent: Number(m[2]), resetsAt: m[3] ? parseReset(m[3].trim()) : undefined });
  }
  for (const m of markdown.matchAll(/^(Current [^:\n]+):\s*(\d+(?:\.\d+)?)% used(?: · resets (.+))?$/gim)) {
    limits.push({ label: currentLabel(m[1].trim()), usedPercent: Number(m[2]), resetsAt: m[3] ? parseReset(plainReset(m[3].trim())) : undefined });
  }
  return limits;
}

const CLAUDE_LIMIT_LABELS: Record<string, string> = {
  five_hour: '5-hour limit',
  seven_day: 'Weekly limit',
  seven_day_opus: 'Weekly Opus limit',
  seven_day_sonnet: 'Weekly Sonnet limit',
  seven_day_overage_included: 'Weekly limit (incl. extra usage)',
  overage: 'Extra usage',
};

/**
 * A limit from claude-agent-acp's `_claude/sdkMessage` notification, which forwards the SDK's
 * `rate_limit_event` (utilization 0 to 1, `resetsAt` in epoch seconds). Undefined for any other
 * message. This arrives with every prompt, so Claude's usage needs no probe of its own.
 */
export function claudeRateLimitEvent(params: Record<string, unknown>): UsageLimit | undefined {
  const message = params.message as { type?: unknown; rate_limit_info?: Record<string, unknown> } | undefined;
  const info = message?.type === 'rate_limit_event' ? message.rate_limit_info : undefined;
  if (!info) {
    return undefined;
  }
  const type = typeof info.rateLimitType === 'string' ? info.rateLimitType : 'five_hour';
  const utilization = typeof info.utilization === 'number' ? info.utilization : undefined;
  // Without a figure, only "the limit is reached" is a fact; "allowed" says nothing about how much is used
  if (utilization === undefined && info.status !== 'rejected') {
    return undefined;
  }
  const resetsAt = typeof info.resetsAt === 'number' ? info.resetsAt : undefined;
  return {
    label: CLAUDE_LIMIT_LABELS[type] ?? type,
    usedPercent: utilization === undefined ? 100 : utilization <= 1 ? Math.round(utilization * 1000) / 10 : utilization,
    resetsAt: resetsAt === undefined ? undefined : resetsAt < 1e12 ? resetsAt * 1000 : resetsAt,
    status: typeof info.status === 'string' ? info.status : undefined,
  };
}
