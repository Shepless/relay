/**
 * Names Relay recognises in agents' tool calls, and small text helpers shared by the
 * chat, the Team panel and the hand-off hub.
 */

/** Relay's own MCP tools (hand-offs, questions): drawn as blocks or carousels, never as tool rows. */
export const RELAY_TOOL = /(^|[_/.])(handoff|handoff_parallel|handoff_wait|review_loop|submit_result|ask_user|propose_[a-z_]+|write_report|remote_run|mark_verified|consult|roadmap_status|signoff_spec)$/;

/**
 * Relay's tools that draw nothing at all in the chat (no block, no carousel), so text written
 * before them is not folded away. The other Relay tools draw a subagent block or a question
 * carousel: non-markdown parts, which do fold the text before them.
 */
export const SILENT_RELAY_TOOL = /(^|[_/.])(submit_result|propose_[a-z_]+|mark_verified|roadmap_status|handoff_wait)$/;

/** The runner's own subagent tools (Claude Code's Agent, formerly Task). */
export const NATIVE_SUBAGENT_TOOLS: ReadonlySet<string> = new Set(['Agent', 'Task']);

/** A text's first line, cut to `max` characters. */
export function firstLine(text: string, max = 90): string {
  const line = text.trim().split('\n')[0];
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
