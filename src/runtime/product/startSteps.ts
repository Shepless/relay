import type { ProductService, ProductStep, RunRecipe } from '../../shared/contracts/product';

/**
 * A start, step by step (docs/design/mockups/run-starting.html): the start command split at its top-level `&&`, each
 * part named once, and what Docker Compose says of the product's services while it starts. The one place the steps'
 * names are decided (docs/how-relay-works.md, "The steps of a start").
 */

/** One part of the start command, and the rows it is shown as. */
export interface StartPart {
  command: string;
  /** The rows it is shown as: one, or two for Docker Compose's `up --build` (its images built, then its services started). */
  rows: { name: string; shown: string | null; services: boolean; phase?: 'build' | 'up' }[];
}

/** The start command's parts, split at each `&&` that is not inside quotes, brackets or `$( )`. */
export function splitTop(command: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let from = 0;
  for (let at = 0; at < command.length; at++) {
    const char = command[at];
    if (quote) {
      if (char === '\\' && quote === '"') {
        at++;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '\\') {
      at++;
    } else if (char === '"' || char === "'" || char === '`') {
      quote = char;
    } else if (char === '(' || char === '{') {
      depth++;
    } else if ((char === ')' || char === '}') && depth > 0) {
      depth--;
    } else if (char === '&' && command[at + 1] === '&' && depth === 0) {
      parts.push(command.slice(from, at).trim());
      from = at + 2;
      at++;
    }
  }
  parts.push(command.slice(from).trim());
  return parts.filter(Boolean);
}

/** The words of a command, quotes taken off (good enough to name it: never run). */
const wordsOf = (command: string): string[] => (command.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((word) => word.replace(/^["']|["']$/g, ''));

/** Docker Compose's own options that take a value, before its subcommand. */
export const COMPOSE_VALUED = new Set(['-f', '--file', '-p', '--project-name', '--env-file', '--profile', '--project-directory', '--ansi', '--progress', '--parallel']);

/** A command that runs Docker Compose: where its words start, and its subcommand. */
function composeOf(command: string): { global: string[]; sub: string; rest: string[] } | undefined {
  const words = wordsOf(command.replace(/^(\s*\w+=\S*\s+)+/, ''));
  const at = words[0] === 'docker' && words[1] === 'compose' ? 2 : words[0] === 'docker-compose' ? 1 : -1;
  if (at < 0) {
    return undefined;
  }
  const global: string[] = [];
  let index = at;
  while (index < words.length && words[index].startsWith('-')) {
    global.push(words[index]);
    if (COMPOSE_VALUED.has(words[index]) && index + 1 < words.length) {
      global.push(words[index + 1]);
      index++;
    }
    index++;
  }
  return { global, sub: words[index] ?? '', rest: words.slice(index + 1) };
}

/**
 * How Relay asks Docker Compose about the product, with the same compose files and project name its start command
 * uses (`docker compose -f docker-compose.yml -f docker-compose.native.yml`); undefined when it does not run with Docker
 * Compose.
 */
export function composeCommand(start: string): string | undefined {
  const options = composeOptions(start);
  return options ? ['docker compose', ...options.map(quoteWord)].join(' ') : undefined;
}

/** The options a command's first Docker Compose call gives Compose itself, before its subcommand; undefined when it runs none. */
export function composeOptions(command: string): string[] | undefined {
  return splitTop(command).map(composeOf).find((found) => found)?.global;
}

/** A word as a shell reads it back: quoted when it needs to be. */
export const quoteWord = (word: string): string => (/^[\w./:=@%+,-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`);

/** The command inside a `docker compose run|exec <service> …`: what the step really does. */
function innerOf(rest: string[]): string {
  let index = 0;
  while (index < rest.length && rest[index].startsWith('-')) {
    // (its options that take a value)
    index += /^(-e|--env|-u|--user|-w|--workdir|--name|--entrypoint|-v|--volume|-p|--publish|-l|--label)$/.test(rest[index]) ? 2 : 1;
  }
  return rest.slice(index + 1).join(' ');
}

/** A plain name for what a command does, when Lead has not named it. */
function plainName(command: string): string {
  const text = command.replace(/^(\s*\w+=\S*\s+)+/, '').trim();
  if (/\balembic\s+upgrade\b|\bmigrate\b|\bdb:migrate\b|\bprisma\s+(migrate|db\s+push)\b/.test(text)) {
    return 'Update the database';
  }
  if (/^(npm|pnpm|bun)\s+(install|ci|i)\b|^yarn(\s+install)?$|\bpip\s+install\b|\bpoetry\s+install\b|\bbundle\s+install\b|\buv\s+sync\b/.test(text)) {
    return 'Install what it needs';
  }
  if (/^(npm|pnpm|yarn|bun)\s+(run\s+)?build\b|^make\s+build\b|^cargo\s+build\b|^go\s+build\b/.test(text)) {
    return 'Build it';
  }
  if (/\bseed\b/.test(text)) {
    return 'Fill the database';
  }
  const sleep = /^sleep\s+(\d+)/.exec(text);
  if (sleep) {
    return `Wait ${sleep[1]} s`;
  }
  const cd = /^cd\s+(\S+)$/.exec(text);
  if (cd) {
    return `Go to ${cd[1]}`;
  }
  if (/^(npm|pnpm|yarn|bun)\s+(run\s+)?(start|dev|serve)\b/.test(text)) {
    return 'Start it';
  }
  return `Run ${text.length > 48 ? `${text.slice(0, 47)}…` : text}`;
}

/** The parts of a start, each with its rows: named by the recipe (Lead) where it names them, else from its command. */
export function stepsOf(recipe: Pick<RunRecipe, 'start' | 'steps'>): StartPart[] {
  return splitTop(recipe.start).map((command, index) => {
    const named = recipe.steps?.[index]?.trim();
    const compose = composeOf(command);
    const up = compose?.sub === 'up';
    if (named) {
      return { command, rows: [{ name: named, shown: shownOf(command), services: up }] };
    }
    if (compose && up && compose.rest.includes('--build')) {
      return {
        command,
        rows: [
          { name: 'Build its images', shown: null, services: false, phase: 'build' },
          { name: 'Start its services', shown: null, services: true, phase: 'up' },
        ],
      };
    }
    const name = !compose ? plainName(command) : up ? 'Start its services' : compose.sub === 'build' ? 'Build its images' : compose.sub === 'pull' ? 'Fetch its images' : compose.sub === 'down' || compose.sub === 'stop' ? 'Stop what was running' : compose.sub === 'run' || compose.sub === 'exec' ? plainName(innerOf(compose.rest)) : `Run docker compose ${compose.sub}`;
    return { command, rows: [{ name, shown: shownOf(command), services: up }] };
  });
}

/** The command shown beside a step's name: what a `docker compose run|exec` runs, or a short command; none for the rest. */
function shownOf(command: string): string | null {
  const compose = composeOf(command);
  const said = compose ? (compose.sub === 'run' || compose.sub === 'exec' ? innerOf(compose.rest) : '') : command.trim();
  return said && said.length <= 48 && !plainName(said).startsWith('Run ') ? said : null;
}

/** The rows of a start, all still to come, as its record keeps them. */
export function rowsOf(parts: StartPart[]): ProductStep[] {
  return parts.flatMap((part) => part.rows.map((row) => ({ name: row.name, shown: row.shown, state: 'ahead' as const, startedAt: null, endedAt: null, line: null, services: row.services })));
}

/** The marker printed between the parts, so the output says which part runs. */
export const STEP_MARK = '@@relay-step';

/** The start command with a marker before each part: the parts run in one shell, as written (a `cd` or an `export` still holds). */
export function markedCommand(parts: StartPart[]): string {
  return parts.map((part, index) => `printf '\\n${STEP_MARK} ${index}\\n' && ${part.command}`).join(' && ');
}

/** Docker Compose's output turns from building its images to starting its services. */
export const SERVICES_BEGIN = /^\s*(Container|Network|Volume)\s+\S+\s+(Creat|Recreat|Start|Running|Waiting|Healthy)/;

/** A line of output as a person reads it: colours and carriage returns taken off. */
export const plainLine = (line: string): string =>
  line
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/^.*\r(?=.)/, '')
    .replace(/\r/g, '')
    .trimEnd();

/** The output with the step markers taken out. */
export const withoutMarks = (text: string): string =>
  text
    .split('\n')
    .filter((line) => !line.startsWith(STEP_MARK))
    .join('\n')
    .replace(/^\n+/, '');

/** Docker Compose's services and what each waits on (`docker compose config --format json`), in the order they start. */
export function composeConfig(text: string): { name: string; dependsOn: { on: string; healthy: boolean; done: boolean }[] }[] | undefined {
  let parsed: { services?: Record<string, { depends_on?: Record<string, { condition?: string }> | string[] }> };
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    return undefined;
  }
  const services = Object.entries(parsed.services ?? {}).map(([name, service]) => {
    const depends = service.depends_on;
    const dependsOn = Array.isArray(depends) ? depends.map((on) => ({ on, healthy: false, done: false })) : Object.entries(depends ?? {}).map(([on, rule]) => ({ on, healthy: rule?.condition === 'service_healthy', done: rule?.condition === 'service_completed_successfully' }));
    return { name, dependsOn };
  });
  // (in the order they can start: those that wait on nothing first, then those that wait on them, by name within each)
  const level = new Map<string, number>();
  const levelOf = (name: string, seen: Set<string>): number => {
    if (level.has(name)) {
      return level.get(name) as number;
    }
    if (seen.has(name)) {
      return 0;
    }
    seen.add(name);
    const deps = services.find((service) => service.name === name)?.dependsOn ?? [];
    const found = deps.length ? Math.max(...deps.map((dep) => levelOf(dep.on, seen) + 1)) : 0;
    level.set(name, found);
    return found;
  };
  return services.sort((a, b) => levelOf(a.name, new Set()) - levelOf(b.name, new Set()) || a.name.localeCompare(b.name));
}

/** The last line each service printed, with when (`docker compose logs --no-color --timestamps --tail 1`). */
export function lastLines(text: string): Map<string, { line: string; at: number | null }> {
  const found = new Map<string, { line: string; at: number | null }>();
  for (const raw of text.split('\n')) {
    const match = /^(\S+?)\s*\|\s?(.*)$/.exec(plainLine(raw));
    if (!match) {
      continue;
    }
    const stamped = /^(\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:?\d\d))\s?(.*)$/.exec(match[2]);
    const at = stamped ? Date.parse(stamped[1]) : NaN;
    const line = (stamped ? stamped[2] : match[2]).trim();
    if (line) {
      found.set(match[1], { line: line.slice(0, 400), at: Number.isNaN(at) ? null : at });
    }
  }
  return found;
}

/** A row of `docker compose ps --all --format json`, as much of it as Relay reads. */
interface PsRow {
  Service?: string;
  Name?: string;
  State?: string;
  Health?: string;
  ExitCode?: number;
  Publishers?: { PublishedPort?: number }[];
}

/** `docker compose ps --format json`'s rows: a JSON array, or one object a line, by Docker's version. */
export function psRows(text: string): PsRow[] {
  const trimmed = text.trim();
  try {
    return trimmed.startsWith('[') ? (JSON.parse(trimmed) as PsRow[]) : trimmed.split('\n').filter((line) => line.trim().startsWith('{')).map((line) => JSON.parse(line) as PsRow);
  } catch {
    return [];
  }
}

/**
 * The product's services as Docker Compose lists them, each with its state, health, port and latest line. With its
 * config (`starting`: a start of Relay's own is under way, or failed), a service with no container yet, or one created
 * and not started, is waiting, with what it waits on.
 */
export function servicesOf(rows: PsRow[], lines: Map<string, { line: string; at: number | null }>, config?: ReturnType<typeof composeConfig>, starting = false): ProductService[] {
  const byName = new Map(rows.map((row) => [String(row.Service ?? row.Name ?? 'service'), row]));
  const names = config && starting ? [...config.map((service) => service.name), ...[...byName.keys()].filter((name) => !config.some((service) => service.name === name))] : config ? [...config.map((service) => service.name).filter((name) => byName.has(name)), ...[...byName.keys()].filter((name) => !config.some((service) => service.name === name))] : [...byName.keys()];
  const stateOf = (name: string): ProductService['state'] => {
    const said = String(byName.get(name)?.State ?? '').toLowerCase();
    return said === 'running' ? (String(byName.get(name)?.Health ?? '').toLowerCase() === 'starting' ? 'starting' : 'running') : said === 'exited' || said === 'dead' ? 'exited' : said === 'restarting' ? 'starting' : said === 'created' || (!said && starting) ? 'waiting' : said ? 'stopped' : 'unknown';
  };
  return names.map((name) => {
    const row = byName.get(name);
    const state = stateOf(name);
    const port = (Array.isArray(row?.Publishers) ? row.Publishers : []).map((one) => Number(one.PublishedPort)).find((number) => number > 0) ?? null;
    const health = String(row?.Health ?? '').toLowerCase();
    const said = lines.get(name) ?? lines.get(String(row?.Name ?? '')) ?? [...lines.entries()].find(([prefix]) => prefix.replace(/-\d+$/, '') === name)?.[1];
    // (what it waits on: the first service it depends on that is not yet as it needs it)
    const ready = (on: string, dep: { healthy: boolean; done: boolean }) => {
      const other = stateOf(on);
      return dep.done ? other === 'exited' && byName.get(on)?.ExitCode === 0 : dep.healthy ? other === 'running' && String(byName.get(on)?.Health ?? '').toLowerCase() !== 'unhealthy' && (String(byName.get(on)?.Health ?? '') === '' || String(byName.get(on)?.Health).toLowerCase() === 'healthy') : other === 'running' || other === 'exited';
    };
    const dep = state === 'waiting' ? config?.find((service) => service.name === name)?.dependsOn.find((one) => !ready(one.on, one)) : undefined;
    return {
      name,
      state,
      port,
      exitCode: typeof row?.ExitCode === 'number' && state === 'exited' ? row.ExitCode : null,
      health: health === 'healthy' || health === 'unhealthy' || health === 'starting' ? health : null,
      line: said?.line ?? null,
      lineAt: said?.at ?? null,
      waits: dep ? { on: dep.on, healthy: dep.healthy } : null,
    };
  });
}
