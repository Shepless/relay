import type { UsageLimit } from '../../shared/contracts/usage';

/** "Gemini Models" → "Gemini", "Claude and GPT models" → "Claude & GPT". */
function groupLabel(group: string): string {
  return group.replace(/\s+models?$/i, '').replace(/\s+and\s+/i, ' & ').trim();
}

/** "Weekly Limit Remaining" → "Weekly limit", "Five Hour Limit Remaining" → "5-hour limit". */
function limitLabel(label: string): string {
  const l = label.replace(/\s*remaining$/i, '').trim();
  if (/^weekly limit$/i.test(l)) { return 'Weekly limit'; }
  if (/^five hour limit$/i.test(l)) { return '5-hour limit'; }
  return l.charAt(0).toUpperCase() + l.slice(1).toLowerCase();
}

/**
 * Limits in `agy -p /usage` output: tab-separated rows of model group, limit,
 * percentage *remaining* and reset time (ISO), e.g.
 * `Gemini Models\tWeekly Limit Remaining\t95%\t2026-11-20T22:47:13Z`.
 */
export function parseAntigravityUsage(text: string): UsageLimit[] {
  const limits: UsageLimit[] = [];
  for (const line of text.split(/\r?\n/)) {
    const cols = line.split('\t').map(c => c.trim());
    if (cols.length < 3) { continue; }
    const pct = /^(\d+(?:\.\d+)?)%$/.exec(cols[2]);
    if (!pct) { continue; }
    const remaining = Number(pct[1]);
    const used = /remaining/i.test(cols[1]) ? 100 - remaining : remaining;
    const resetsAt = cols[3] ? Date.parse(cols[3]) : NaN;
    limits.push({
      label: `${groupLabel(cols[0])} · ${limitLabel(cols[1])}`,
      usedPercent: Math.round(used * 10) / 10,
      resetsAt: Number.isNaN(resetsAt) ? undefined : resetsAt,
    });
  }
  return limits;
}
