import type { AcpDialect } from './AcpDialect';

/** Claude Code's tools that start its own subagents. */
const NATIVE_SUBAGENT_TOOLS = ['Task', 'Agent'];

type ClaudeMeta = { claudeCode?: { toolName?: unknown; parentToolUseId?: unknown } };
const meta = (update: Record<string, unknown>) => (update._meta as ClaudeMeta | null | undefined)?.claudeCode;

/** claude-agent-acp. It reads `_meta.claudeCode` on session/new and writes `_meta.claudeCode` on updates. */
export const claudeDialect: AcpDialect = {
  kind: 'claude',
  // "default" asks before it acts, which lets Relay refuse a read-only agent's edits
  modes: { read: ['default'], auto: ['auto'], ask: ['default'] },
  sessionMeta({ nativeSubagents }) {
    return {
      claudeCode: {
        // Rate-limit events arrive as raw SDK messages; they feed the quota view
        emitRawSDKMessages: [{ type: 'rate_limit_event' }],
        // (merged by claude-agent-acp into its own disallowed list)
        ...(nativeSubagents ? {} : { options: { disallowedTools: [...NATIVE_SUBAGENT_TOOLS] } }),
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
