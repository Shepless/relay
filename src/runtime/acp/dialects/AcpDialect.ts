/**
 * One runner's quirks on top of the agent client protocol (brief, section 8.2). Everything a runner
 * does differently lives in its dialect file; the rest of the client knows only the protocol.
 */
export interface AcpDialect {
  /** The runner kind this dialect is for: 'claude', 'codex', 'antigravity', or 'generic'. */
  kind: string;
  /** Extra `_meta` for session/new and session/resume. Other runners ignore what they do not know. */
  sessionMeta?(options: { nativeSubagents: boolean; readOnly?: boolean }): Record<string, unknown> | undefined;
  /** The runner's own name for a tool, read from a tool call update. */
  runnerTool?(update: Record<string, unknown>): string | undefined;
  /**
   * True when a failed resume or load is worth trying again shortly: the runner says the session is
   * still held by its earlier process, which is on its way out.
   */
  resumeIsBusy?(error: unknown): boolean;
  /** How long to keep asking while the runner says the session is busy. Default 30 s. */
  resumeBusyWaitMs?: number;
  /**
   * Which of the tool's own modes fits each of Relay's levels (read, auto, ask), best first. A level
   * left out uses the usual names. Proven per tool by the live check.
   */
  modes?: Partial<Record<'read' | 'auto' | 'ask', string[]>>;
  /** For a subagent's own updates: the tool call that started it. */
  parentCallId?(update: Record<string, unknown>): string | undefined;
  /**
   * The runner ends the whole reply when a permission it asked for is refused, saying nothing after it (measured:
   * Antigravity). Relay then tells the chat what was refused and why, once, so it carries on (`SessionManager`).
   */
  endsTurnOnReject?: boolean;
}
