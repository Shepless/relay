import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CommandRunner } from '../commands/CommandRunner';
import { parts } from './recipe';

/**
 * A copy's containers are its own (docs/plans/relay-core.md, rule 4: each copy is self-contained). A project's
 * compose file may name its Docker Compose project (tiktok's names it `tiktok-dev`): every `docker compose` command
 * run in any copy of it would then reach the owner's running containers, and two copies would share one database.
 * `COMPOSE_PROJECT_NAME` in the environment wins over the file's own `name:`, so everything Relay runs in a copy, and
 * every agent it starts there, is given a name that is that copy's alone.
 */
const FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml'];

/** The Docker Compose project name that is a copy's alone: worked out from where the copy is, so it is the same every time it is asked. */
export function composeNameOf(copy: string): string {
  const at = path.resolve(copy);
  const said = path.basename(at).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
  return `relay-${said ? `${said}-` : ''}${createHash('sha1').update(at).digest('hex').slice(0, 10)}`;
}

/** Whether a folder has a compose file, at its top or in one of its parts: the only projects Docker is ever asked about. */
export function hasCompose(folder: string): boolean {
  return parts(folder).some((part) => FILES.some((name) => fs.existsSync(path.join(folder, part, name))));
}

/** A folder as the system really names it, links followed, as far up as it is still there (a copy may be gone already: Docker still knows it by the path it was started from). */
function realOf(folder: string): string {
  let there = folder;
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(there), ...rest);
    } catch {
      const up = path.dirname(there);
      if (up === there) {
        return folder;
      }
      rest.unshift(path.basename(there));
      there = up;
    }
  }
}

const quoted = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

/**
 * The command that takes a copy's Compose projects down with their volumes, when Docker is there and has them:
 * nothing is done otherwise, and it never fails. Two kinds are a copy's own, and no other is ever named to Docker:
 * the one of the name Relay gave it (`composeNameOf`: never the project's), and, when the copy's folder is given,
 * every project Docker itself says was started from inside that folder, whatever it is called. A project's own
 * commands may name their Compose project themselves (tiktok's `make test` runs `docker compose -p tiktok-tests-<a
 * sum of the folder>`), which no setting of Relay's changes: its database container would otherwise be left running
 * for every copy ever made.
 */
export function composeDownCommand(name: string, copy?: string): string {
  const named = /^relay-[a-z0-9-]+$/.test(name);
  if (!copy) {
    return named ? `command -v docker >/dev/null 2>&1 && docker compose ls -a -q 2>/dev/null | grep -qx '${name}' && docker compose -p '${name}' down -v --remove-orphans --timeout 5; exit 0` : 'true';
  }
  const at = path.resolve(copy);
  const real = realOf(at);
  const mine = named ? `docker compose ls -a -q 2>/dev/null | grep -x '${name}'; ` : '';
  // (a container says which Compose project it is of and the folder that project was started from)
  const from = `docker ps -a --format '{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.project.working_dir"}}' 2>/dev/null | RELAY_COPY=${quoted(at)} RELAY_COPY_REAL=${quoted(real)} awk -F'|' '$1 != "" && ($2 == ENVIRON["RELAY_COPY"] || index($2, ENVIRON["RELAY_COPY"] "/") == 1 || $2 == ENVIRON["RELAY_COPY_REAL"] || index($2, ENVIRON["RELAY_COPY_REAL"] "/") == 1) { print $1 }'`;
  return `command -v docker >/dev/null 2>&1 || exit 0; for one in $({ ${mine}${from}; } | sort -u); do docker compose -p "$one" down -v --remove-orphans --timeout 5; done; exit 0`;
}

/**
 * Takes down what a copy's Compose projects left running (a command of its tests that was ended, an agent that was
 * stopped, the copy removed): the one of Relay's name for it, and with `copy` every one started from inside it.
 * Best-effort.
 */
export async function composeDown(commands: CommandRunner, name: string, copy?: string): Promise<void> {
  await commands.run({ cwd: os.tmpdir(), command: composeDownCommand(name, copy), timeoutMs: 2 * 60_000 }).catch(() => undefined);
}
