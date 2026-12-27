// What the engine adds to `execution/agent-launch` when it starts an AI tool: the runner's secrets from the snapshot, and
// the relay-mcp bridge every runner is given, the program built beside the engine's own.
import { dirname, join } from 'node:path';

export { runnerLaunch, spawnRunner, type RunnerLaunch } from '../execution/agent-launch';

/** Returns the decrypted secret env map for `runner` from a `snapshot.secrets` map, or undefined when none is set. */
export function secretEnvFor(
  secrets: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined,
  runner: string,
): Readonly<Record<string, string>> | undefined {
  return secrets && Object.hasOwn(secrets, runner) ? secrets[runner] : undefined;
}

/** relay-mcp as a runner starts it: this Node running `relay-mcp.mjs`, built into the same folder as `engineFile`. */
export function relayMcpCommand(engineFile: string): readonly string[] {
  return [process.execPath, join(dirname(engineFile), 'relay-mcp.mjs')];
}
