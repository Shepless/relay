import type { UsageLimit } from './AgentStatus';

/** "Weekly · all models" → "Weekly limit"; other labels stay as Claude names them. */
function limitLabel(label: string): string {
  return label === 'Weekly · all models' ? 'Weekly limit' : label;
}

/** "Oct 7, 3:00 PM GMT+7" (no year) → epoch ms of the next such moment. */
function parseReset(text: string): number | undefined {
  const now = new Date();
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
