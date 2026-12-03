/**
 * An AI tool's own failure inside a reply, as it says it in the reply's text rather than as an error: Antigravity
 * ends the reply with "⚠ agent executor error: expected pending tool step at index 64, got status
 * CORTEX_STEP_STATUS_CANCELED" (or "… generating and executing: request failed: …") and says the turn ended normally.
 */
const TOOL_ERROR = /^[ \t]*⚠️?[ \t]*agent executor error:[^\n]*\n?/gim;

/** The tool's error lines in a reply's text, and the text without them; undefined when it holds none. */
export function toolErrorIn(text: string): { error: string; rest: string } | undefined {
  const found = text.match(TOOL_ERROR);
  if (!found) {
    return undefined;
  }
  return { error: found.map((line) => line.trim()).join('\n'), rest: text.replace(TOOL_ERROR, '').trim() };
}

/** Why Relay carries a reply on by itself: its AI tool failed inside it, or it ended in silence when Relay refused a step. */
export type CarryOn = 'tool_error' | 'refused';

/**
 * What became of it: carried on by Relay; stopped again on a reply Relay had already carried on (the owner's next
 * message carries on); or only said (a helper on a task, which whoever runs the task carries on, or a chat where the
 * owner's own message already waits, or a question of the agent's is open).
 */
export type CarryOnOutcome = 'carried' | 'again' | 'said';

const TOOLS: Record<string, string> = { antigravity: 'Antigravity', claude: 'Claude Code', codex: 'Codex' };

/** The AI tool by its name, for the line: where the chat was routed, else its kind's usual name. */
export const toolNameOf = (session: { runnerKind: string; runner?: Record<string, unknown> | null }): string | undefined => {
  const route = session.runner?.route as { runner?: unknown } | undefined;
  return typeof route?.runner === 'string' && route.runner ? route.runner : TOOLS[session.runnerKind];
};

/** THE one plain line in the chat for it (never the tool's own text). */
export function carryOnSaid(why: CarryOn, agent: string, tool: string | undefined, outcome: CarryOnOutcome): string {
  const by = tool ?? 'Its AI tool';
  const what = why === 'tool_error' ? `${by} hit an error of its own and stopped this reply` : `${by} stopped this reply when Relay refused a step ${agent} may not take`;
  return outcome === 'carried' ? `${what} · ${agent} carries on.` : outcome === 'again' ? `${what} again. Send a message to carry on.` : `${what}.`;
}

/** What the agent is told when Relay carries its reply on (its first line is what the chat shows of it). */
export function carryOnAsk(why: CarryOn, asked: string, refused?: string): string {
  const head =
    why === 'tool_error'
      ? 'Your last reply was cut off by an error inside your AI tool, not by anything you did. Carry on from where you stopped; do not start again.'
      : 'Your last reply ended when Relay refused a step, without a word to the user. Carry on from where you stopped; do not start again.';
  const detail =
    why === 'tool_error'
      ? 'Steps that were under way when it happened may not have run: check before you rely on them.'
      : `Relay refused${refused ? ` "${refused}"` : ' it'} because this chat may only look: it never changes files and runs only commands that plainly read. That is Relay's rule, not the user saying no, and it is not an error. Use your built-in file reader (read_file) or a plain read (cat, head, grep, ls, sed -n) or Relay's own tools, or leave it out, and answer the user.`;
  return [head, '', detail, ...(asked.trim() ? ['', 'What you were asked:', '', asked.trim()] : [])].join('\n');
}
