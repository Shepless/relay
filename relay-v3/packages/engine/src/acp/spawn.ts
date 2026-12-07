// How the engine starts the installed AI tools: each runner kind's ACP stdio command (v2's own defaults), started in
// the chat's folder with its stdout and stdin piped to the session and its stderr left on the engine's own, and the
// relay-mcp bridge every runner is given, the program built beside the engine's own.
import type { RunnerKind } from '@relay-v3/contract';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import type { RunnerProcess } from './session';

const RUNNER_COMMANDS: Readonly<Record<RunnerKind, readonly string[]>> = {
  claude: ['npx', '@agentclientprotocol/claude-agent-acp@0.113.0'],
  agy: ['agy', 'acp'],
  codex: ['npx', '@zed-industries/codex-acp'],
};

/** The command line `runner` speaks ACP on, first the program. */
export function runnerCommand(runner: RunnerKind): readonly string[] {
  return RUNNER_COMMANDS[runner];
}

export function spawnRunner(command: string, args: readonly string[], cwd: string): RunnerProcess {
  return spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'inherit'] });
}

/** relay-mcp as a runner starts it: this Node running `relay-mcp.mjs`, built into the same folder as `engineFile`. */
export function relayMcpCommand(engineFile: string): readonly string[] {
  return [process.execPath, join(dirname(engineFile), 'relay-mcp.mjs')];
}
