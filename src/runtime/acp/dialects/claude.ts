import type { AcpDialect } from './AcpDialect';

/** Claude Code's tools that start its own subagents. */
const NATIVE_SUBAGENT_TOOLS = ['Task', 'Agent'];
/** Claude Code's tools that change files directly. (A shell command can still write; the check after each reply catches that.) */
const EDITING_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

/**
 * Tools that act on systems no copy of the project contains: the owner's connectors (Google Drive, Claude
 * Docs, ...), which Claude Code names `mcp__claude_ai_<connector>__<tool>`, and its scheduling and remote
 * tools. Relay's own server (`mcp__relay__...`) is not matched. Measured on 2026-12-05: `--disallowedTools
 * "mcp__claude_ai_*"` removed a `claude_ai_*` server's tool and kept `mcp__relay__*` and other servers.
 */
const OUTSIDE_TOOLS = [
  'mcp__claude_ai_*',
  'CronCreate', 'CronDelete', 'RemoteTrigger', 'SendToProject', 'SendToProjectContext',
  'Workflow', 'EnterWorktree', 'ExitWorktree', 'PushNotification',
];

type ClaudeMeta = { claudeCode?: { toolName?: unknown; parentToolUseId?: unknown } };
const meta = (update: Record<string, unknown>) => (update._meta as ClaudeMeta | null | undefined)?.claudeCode;

/** claude-agent-acp. It reads `_meta.claudeCode` on session/new and writes `_meta.claudeCode` on updates. */
export const claudeDialect: AcpDialect = {
  kind: 'claude',
  // "default" asks before it acts, which lets Relay refuse a read-only agent's edits
  modes: { read: ['default'], auto: ['auto'], ask: ['default'] },
  sessionMeta({ nativeSubagents, readOnly }) {
    // A read-only agent has Claude Code's own editing tools switched off: measured on 2026-11-19, Claude
    // Code in its "default" mode did not ask Relay before writing a file, so asking cannot be relied on
    const off = [...(nativeSubagents ? [] : NATIVE_SUBAGENT_TOOLS), ...(readOnly ? [...EDITING_TOOLS, ...OUTSIDE_TOOLS] : [])];
    return {
      claudeCode: {
        // Rate-limit events arrive as raw SDK messages; they feed the quota view
        emitRawSDKMessages: [{ type: 'rate_limit_event' }],
        // (merged by claude-agent-acp into its own disallowed list)
        ...(off.length ? { options: { disallowedTools: off } } : {}),
      },
    };
  },
  runnerTool(update) {
    const name = meta(update)?.toolName;
    return typeof name === 'string' ? name : undefined;
  },
  parentCallId(update) {
    const parent = meta(update)?.parentToolUseId;
    return typeof parent === 'string' ? parent : undefined;
  },
};
