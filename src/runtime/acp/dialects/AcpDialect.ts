/**
 * One runner's quirks on top of the agent client protocol (brief, section 8.2). Everything a runner
 * does differently lives in its dialect file; the rest of the client knows only the protocol.
 */
export interface AcpDialect {
  /** The runner kind this dialect is for: 'claude', 'codex', 'antigravity', or 'generic'. */
  kind: string;
  /** Extra `_meta` for session/new and session/resume. Other runners ignore what they do not know. */
  sessionMeta?(options: { nativeSubagents: boolean }): Record<string, unknown> | undefined;
  /** The runner's own name for a tool, read from a tool call update. */
  runnerTool?(update: Record<string, unknown>): string | undefined;
  /** For a subagent's own updates: the tool call that started it. */
  parentCallId?(update: Record<string, unknown>): string | undefined;
}
