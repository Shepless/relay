/**
 * A chat's title: the one the user gave it, else the first line of what they first asked. One
 * place works it out, so the tab, the History list and the Dashboard never disagree.
 */
export function chatTitle(session: { runner: Record<string, unknown> | null }): string | undefined {
  const own = session.runner?.title;
  const first = session.runner?.autoTitle;
  return typeof own === 'string' && own.trim() ? own.trim() : typeof first === 'string' && first.trim() ? first.trim() : undefined;
}

/** The first line of a message, short enough for a title (a task's or a report's "[kind] " left off). */
export function titleFrom(text: string, max = 80): string {
  const line = (text.split('\n').find((candidate) => candidate.trim()) ?? '').trim().replace(/^\[\w+\]\s*/, '');
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * A chat's name from its first "Requested → Done" summary: the agent's own one line for what was asked
 * ("Diagnose why front plate generations … stalled at 50%"), not the first message repeated (the owner,
 * 2026-11-27, docs/design/mockups/chat.html). Undefined when the summary has no first point.
 */
export function titleFromSummary(summary: string, max = 90): string | undefined {
  const first = summary.split('\n').find((line) => /^\s*[-*]\s+\S/.test(line));
  if (!first) {
    return undefined;
  }
  let point = first.replace(/^\s*[-*]\s+/, '').replace(/^\*\*Requested\*\*:\s*/i, '');
  // (the point is what was asked, up to what was done: "**Asked:** done…", "Asked → done", "Asked: done")
  const bold = /^\*\*(.+?)\*\*/.exec(point);
  point = bold ? bold[1] : point.split(/\s(?:→|->)\s/)[0];
  point = point.replace(/\*\*/g, '').replace(/[:.\s]+$/, '').trim();
  if (!point) {
    return undefined;
  }
  return point.length > max ? `${point.slice(0, max - 1)}…` : point;
}
