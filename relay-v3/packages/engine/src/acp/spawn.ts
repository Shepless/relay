// How the engine starts the installed AI tools: each runner kind's ACP stdio command, the one installed on PATH when
// there is one, else fetched with `npx -y` (v2's own defaults), started in
// the chat's folder with its stdout and stdin piped to the session and its stderr left on the engine's own, and the
// relay-mcp bridge every runner is given, the program built beside the engine's own.
import type { RunnerKind } from '@relay-v3/contract';
import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import type { RunnerProcess } from './session';

/** Each runner kind's ACP command when installed, and the package `npx -y` fetches when it is not (none for agy). */
const RUNNER_COMMANDS: Readonly<Partial<Record<RunnerKind, { readonly installed: readonly string[]; readonly npx: string | null }>>> = {
  claude: { installed: ['claude-agent-acp'], npx: '@agentclientprotocol/claude-agent-acp@0.113.0' },
  agy: { installed: ['agy', 'acp'], npx: null },
  codex: { installed: ['codex-acp'], npx: '@zed-industries/codex-acp' },
};

/** Whether `program` is an executable file in one of `path`'s folders. */
function onPath(program: string, path: string): boolean {
  return path.split(delimiter).some((folder) => {
    if (folder === '') return false;
    try {
      const candidate = join(folder, program);
      accessSync(candidate, constants.X_OK);
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

/** The command line `runner` speaks ACP on, first the program: the installed one on `path`, else through `npx -y`. */
export function runnerCommand(runner: RunnerKind, path = process.env.PATH ?? ''): readonly string[] {
  const known = Object.hasOwn(RUNNER_COMMANDS, runner) ? RUNNER_COMMANDS[runner] : undefined;
  if (!known) throw new Error(`Relay knows no ACP command for ${runner}`);
  const { installed, npx } = known;
  const [program = ''] = installed;
  return npx === null || onPath(program, path) ? installed : ['npx', '-y', npx];
}

export function spawnRunner(command: string, args: readonly string[], cwd: string): RunnerProcess {
  return spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'inherit'] });
}

/** relay-mcp as a runner starts it: this Node running `relay-mcp.mjs`, built into the same folder as `engineFile`. */
export function relayMcpCommand(engineFile: string): readonly string[] {
  return [process.execPath, join(dirname(engineFile), 'relay-mcp.mjs')];
}
