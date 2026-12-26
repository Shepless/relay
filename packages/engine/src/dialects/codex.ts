// Codex over ACP: its model and reasoning effort are found by ACP category, and it has no speed option. codex-acp
// 0.16.0 sends no `usage` in its `session/prompt` answer (source-read, not run live), so its turns carry no token
// counts; should it send ACP usage it is read like any ACP tool's, never with a cache-write count, which OpenAI does not
// report. Resuming its thread keeps the cached prefix.
import type { RunnerDialect } from '@relay-v3/contract';
import { genericAcpDialect } from './acp';

const generic = genericAcpDialect('codex');

/**
 * The owner's Codex config (`CODEX_CONFIG`, JSON laid over `config.toml`) without ChatGPT apps and plugins: Codex loads
 * them whatever `mcpServers` it is sent, and runs the app tools the owner pre-approved without asking. Not covered: the MCP
 * servers in the owner's own `config.toml`, which can only be turned off by name. A tool of theirs set to
 * `approval_mode = "approve"` may start unasked; the attempt then ends once the call is announced.
 */
function withoutApps(codexConfig: string | undefined): string {
  const given = JSON.parse(codexConfig || '{}') as Record<string, unknown>;
  // codex-acp takes a feature nested or as a dotted key: one left dotted could win over the nested value.
  delete given['features.apps'];
  delete given['features.plugins'];
  return JSON.stringify({ ...given, features: { ...(given['features'] as Record<string, unknown> | undefined), apps: false, plugins: false } });
}

export const codex: RunnerDialect = {
  ...generic,
  preservesCache: true,
  // Its default modes edit the workspace unasked; in this one the sandbox is read-only and anything more asks the user.
  noTools: { mode: 'read-only', env: ({ CODEX_CONFIG }) => ({ CODEX_CONFIG: withoutApps(CODEX_CONFIG) }) },
  normalizeUsage: (raw) => ({ ...generic.normalizeUsage(raw), cacheWriteTokens: null }),
};
