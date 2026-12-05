import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ProductService, RunRecipe } from '../../shared/contracts/product';
import { COMPOSE_VALUED, composeOptions, quoteWord } from './startSteps';
/** The last line a command printed that says something: why it failed, usually. */
export function lastLine(tail: string): string {
  const line = tail
    .split('\n')
    .map((text) => text.trim())
    .filter(Boolean)
    .at(-1);
  return line ? line.slice(0, 200).replace(/\.$/, '') : '';
}

/** The last 20 lines of what a command printed. */
export function lastLinesOfText(tail: string): string {
  return tail.trimEnd().split('\n').slice(-20).join('\n');
}

/** Whether `file` really is inside `folder` once links are followed: its nearest existing folder is resolved. */
export function insideForReal(folder: string, file: string): boolean {
  let at = path.dirname(file);
  while (!fs.existsSync(at) && path.dirname(at) !== at) {
    at = path.dirname(at);
  }
  const real = (target: string) => {
    try {
      return fs.realpathSync(target);
    } catch {
      return path.resolve(target);
    }
  };
  // (the file itself may be a link too)
  const own = fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink() ? real(file) : path.join(real(at), path.relative(at, file));
  const root = real(folder);
  return own === root || own.startsWith(root + path.sep);
}


/** `docker compose ps --format json`'s rows (a JSON array, or one object a line, by Docker's version) as services. */
export function composeServices(text: string): ProductService[] {
  const trimmed = text.trim();
  let rows: Record<string, unknown>[] = [];
  try {
    rows = trimmed.startsWith('[') ? (JSON.parse(trimmed) as Record<string, unknown>[]) : trimmed.split('\n').filter((line) => line.trim().startsWith('{')).map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
  return rows.map((row) => {
    const said = String(row.State ?? '').toLowerCase();
    const state = said === 'running' ? 'running' : said === 'exited' || said === 'dead' ? 'exited' : said === 'created' || said === 'restarting' ? 'starting' : said ? 'stopped' : 'unknown';
    const publishers = Array.isArray(row.Publishers) ? (row.Publishers as { PublishedPort?: number }[]) : [];
    const port = publishers.map((one) => Number(one.PublishedPort)).find((number) => number > 0) ?? null;
    return { name: String(row.Service ?? row.Name ?? 'service'), state, port, exitCode: typeof row.ExitCode === 'number' && state === 'exited' ? row.ExitCode : null };
  });
}

/** A recipe written as Relay keeps it. */
export function writeRecipe(file: string, recipe: RunRecipe): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(recipe, null, 2)}\n`);
}

/** A command's words, as a shell splits them (quotes kept together), with `&&`, `||`, `;` and `|` as words of their own. */
export function words(command: string): string[] {
  return [...command.matchAll(/'([^']*)'|"((?:\\.|[^"\\])*)"|(&&|\|\||[;|])|([^\s'";|&]+)/g)].map((found) => found[1] ?? found[2] ?? found[3] ?? found[4]);
}

/**
 * The first Docker Compose call of a command: the options it gives Compose itself (`-f`, `--file`, `-p`,
 * `--project-name`, `--env-file`, `--project-directory`, `--profile` …), as they are to be given to `config`, and the
 * compose files among them. Undefined for a command that runs no Docker Compose. (Read by the one parser, `composeOptions`.)
 */
export function composeOf(command: string): { args: string[]; files: string[] } | undefined {
  const options = composeOptions(command);
  if (!options) {
    return undefined;
  }
  const args: string[] = [];
  const files: string[] = [];
  for (let index = 0; index < options.length; index++) {
    const word = options[index];
    const [flag, inline] = word.startsWith('--') && word.includes('=') ? [word.slice(0, word.indexOf('=')), word.slice(word.indexOf('=') + 1)] : [word, undefined];
    const value = inline ?? (COMPOSE_VALUED.has(flag) ? options[++index] : undefined);
    if (value === undefined) {
      args.push(quoteWord(word));
      continue;
    }
    args.push(flag, quoteWord(value));
    if (flag === '-f' || flag === '--file' || flag === '--env-file') {
      files.push(value);
    }
  }
  return { args, files };
}

/** The files a command that is not Docker Compose names: a script or a path (`./run.sh`, `scripts/dev.py`), never a flag, a URL or a setting. */
export function namedFiles(command: string): string[] {
  return words(command).filter((word) => !/^(&&|\|\||;|\|)$/.test(word) && !word.startsWith('-') && !/[$=*?:]/.test(word) && (/^\.{1,2}\//.test(word) || /\.(sh|bash|py|js|mjs|cjs|ts|rb|ya?ml|toml|ini|json)$/i.test(word)));
}

/** A folder's size in bytes, everything in it. */
export function sizeOf(dir: string): number {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const at = path.join(dir, entry.name);
    total += entry.isDirectory() ? sizeOf(at) : entry.isFile() ? fs.statSync(at).size : 0;
  }
  return total;
}

/** Which of a millisecond's backups a folder is: 1 for the first, n for "<stamp>-n". */
export function backupSeq(id: string): number {
  const match = /Z-(\d+)$/.exec(id);
  return match ? Number(match[1]) : 1;
}

/**
 * The service a backup needs that is not running, as Docker Compose says it ("service \"db\" is not running", "no such
 * service: db", "container … is not running"), named by Compose or by the backup command's `exec`/`run <service>`.
 * Undefined when the backup failed for another reason.
 */
export function serviceDown(said: string, command: string | undefined): string | undefined {
  const named = /service "?([\w.-]+)"? is not running/i.exec(said)?.[1] ?? /no such service:? "?([\w.-]+)/i.exec(said)?.[1];
  if (named) {
    return named;
  }
  if (!/\bis not running\b/i.test(said)) {
    return undefined;
  }
  // ("docker compose exec -T db pg_dump …": the first word after exec or run and its flags)
  const words = (command ?? '').split(/\s+/);
  const at = words.findIndex((word, index) => (word === 'exec' || word === 'run') && words.slice(0, index).some((one) => /compose$/.test(one)));
  // (flags that take a value: -u, -e, -w and their long forms)
  const service = at >= 0 ? words.slice(at + 1).find((word, index, rest) => !word.startsWith('-') && !/^(-u|--user|-e|--env|-w|--workdir)$/.test(rest[index - 1] ?? '')) : undefined;
  return service ?? 'its service';
}
