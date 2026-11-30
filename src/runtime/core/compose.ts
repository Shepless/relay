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

/**
 * The command that takes a Compose project down with its volumes, when Docker is there and has a project of that
 * name: nothing is done otherwise, and it never fails. The name is always one of `composeNameOf`, a copy's own:
 * never the project's.
 */
export function composeDownCommand(name: string): string {
  if (!/^relay-[a-z0-9-]+$/.test(name)) {
    return 'true';
  }
  return `command -v docker >/dev/null 2>&1 && docker compose ls -a -q 2>/dev/null | grep -qx '${name}' && docker compose -p '${name}' down -v --remove-orphans --timeout 5; exit 0`;
}

/** Takes down what a copy's Compose project left running (a command of its tests that was ended, an agent that was stopped, the copy removed). Best-effort. */
export async function composeDown(commands: CommandRunner, name: string): Promise<void> {
  await commands.run({ cwd: os.tmpdir(), command: composeDownCommand(name), timeoutMs: 2 * 60_000 }).catch(() => undefined);
}
