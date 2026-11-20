/**
 * The end-of-turn "Requested → Done" block (brief, section 11.3). Agents are told to end each turn
 * with one; when an answer has it, it is lifted out as the turn's summary so it is always shown
 * whole and can be shown elsewhere as the session's last result.
 *
 * Returns the answer's text before the block and the block itself, or undefined when there is none.
 * The block starts at the last line that is a "Requested → Done" heading (plain, bold or `#`).
 */
export function splitSummary(text: string): { before: string; summary: string } | undefined {
  const heading = /^[ \t]*(?:#{1,6}[ \t]*)?(?:\*\*|__)?[ \t]*Requested[ \t]*(?:→|->|=>)[ \t]*Done\b.*$/gim;
  let last: RegExpExecArray | null = null;
  for (let match = heading.exec(text); match; match = heading.exec(text)) {
    last = match;
  }
  if (!last) {
    return undefined;
  }
  const summary = text.slice(last.index).trim();
  // A heading with nothing after it is not a summary
  const body = summary.replace(/^.*?Requested[ \t]*(?:→|->|=>)[ \t]*Done/is, '').replace(/[\s*_:#—-]/g, '');
  if (!body) {
    return undefined;
  }
  return { before: text.slice(0, last.index).trimEnd(), summary };
}
