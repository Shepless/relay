// Test-only: never imported by a program.
import type { DispatchId } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { existsSync, readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { addSlice, testProject } from '../pipeline/fixture';
import { JsonRpcPeer, type RpcHandlers } from './rpc';
import { TOOL_TOKEN_FILE_VAR } from '../sandbox/provider-dirs';
import type { RunnerProcess } from './session';

export const DISPATCH = 'd1' as DispatchId;

/** A project with slice `s1`, its run `r1`, running dispatch `d1` of `stepType`, and the primary Lead session `lead`. */
export function dispatchProject(stepType = 'agent'): SqlConnection {
  const conn = testProject();
  addSlice(conn, 's1', 'active');
  conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at)
      VALUES ('r1', 's1', 'Build it', '[]', 'active', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at)
      VALUES ('d1', 'r1', 'build', '${stepType}', 'running', 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at)
      VALUES ('lead', 'Lead', 'claude', 1, 'open', 1, 1);`);
  return conn;
}

/**
 * A runner child process in memory: what the engine writes to its stdin reaches `handlers`, and the runner speaks
 * back through `peer`. `kill` (or `exit`) ends it as a real exit would.
 */
export function mockRunner(pid: number, handlers: RpcHandlers): { child: RunnerProcess; peer: JsonRpcPeer; exit(): void } {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const exits: (() => void)[] = [];
  const exit = (): void => {
    stdout.end();
    for (const listener of exits.splice(0)) listener();
  };
  const child: RunnerProcess = {
    pid, stdin, stdout,
    once: ((event: string, listener: () => void) => (event === 'exit' ? exits.push(listener) : 0)) as RunnerProcess['once'],
    kill: () => {
      exit();
      return true;
    },
  };
  return { child, peer: new JsonRpcPeer(stdin, stdout, handlers), exit };
}

/**
 * ACP payloads captured verbatim from live runners (M33/i2, 2026-12-07; account details removed): claude-agent-acp
 * 0.113.0 and agy 1.5.25 answering one "Say hi" turn.
 */
export const CAPTURED = {
  claude: {
    usageUpdate: {"sessionUpdate":"usage_update","used":26830,"size":1000000,"cost":{"amount":0.7782450000000001,"currency":"USD"},"_meta":{"_claude/origin":{"kind":"human"},"_claude/model":"claude-opus-4-8"}},
    promptResult: {"stopReason":"end_turn","usage":{"inputTokens":4,"outputTokens":17,"cachedReadTokens":23696,"cachedWriteTokens":29926,"totalTokens":53643},"_meta":{"quota":{"token_count":{"totalTokens":53643,"inputTokens":4,"cachedInputTokens":23696,"cachedWriteTokens":29926,"outputTokens":17,"reasoningOutputTokens":0},"model_usage":[{"model":"claude-fable-5","token_count":{"totalTokens":53626,"inputTokens":4,"cachedInputTokens":23696,"cachedWriteTokens":29926,"outputTokens":0,"reasoningOutputTokens":0}},{"model":"claude-opus-4-8","token_count":{"totalTokens":26830,"inputTokens":2,"cachedInputTokens":11848,"cachedWriteTokens":14963,"outputTokens":17,"reasoningOutputTokens":0}}]}}},
    /** One entry of the 74 commands claude-agent-acp advertises, in ACP's `available_commands_update` envelope. */
  compactCommand: {"name":"compact","description":"Free up context by summarizing the conversation so far","input":{"hint":"<optional custom summarization instructions>"}},
  },
  agy: {
    usageUpdates: [{"sessionUpdate":"usage_update","used":0,"size":1048576}, {"sessionUpdate":"usage_update","used":9231,"size":1048576}],
    promptResult: {"stopReason":"end_turn","usage":{"inputTokens":9204,"outputTokens":27,"cachedReadTokens":0,"cachedWriteTokens":0,"thoughtTokens":17,"totalTokens":9231}},
  },
} as const;

/**
 * The ToolServer token a session gave its relay-mcp: peeked from the token file `mcpServers[].env` names ('' when
 * none), left in place for the relay-mcp a test may still start (`readToolToken` would consume it).
 */
export function toolTokenOf(env: readonly { readonly name: string; readonly value: string }[] | undefined): string {
  const file = env?.find(({ name }) => name === TOOL_TOKEN_FILE_VAR)?.value;
  if (file === undefined || !existsSync(file)) return '';
  return readFileSync(file, 'utf8').trim();
}
