import * as os from 'node:os';
import * as nodePath from 'node:path';

/**
 * Relay's own folder (agents, workflows, knowledge, rules, servers, worktrees): `~/.relay`, or
 * `$RELAY_HOME` when it is set (the dev window uses `~/.relay-dev`, so trying a change there
 * never touches the real agents). `home`: another home folder (the tests' temporary ones),
 * where RELAY_HOME does not apply.
 */
export function relayDir(home = os.homedir()): string {
  return home === os.homedir() && process.env.RELAY_HOME ? process.env.RELAY_HOME : nodePath.join(home, '.relay');
}
