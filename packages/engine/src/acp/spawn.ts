// What the engine adds to `execution/agent-launch` when it starts an AI tool: the runner's secrets from the snapshot.
export { relayMcpCommand, runnerLaunch, spawnRunner, type RunnerLaunch } from '../execution/agent-launch';

/** Returns the decrypted secret env map for `runner` from a `snapshot.secrets` map, or undefined when none is set. */
export function secretEnvFor(
  secrets: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined,
  runner: string,
): Readonly<Record<string, string>> | undefined {
  return secrets && Object.hasOwn(secrets, runner) ? secrets[runner] : undefined;
}
