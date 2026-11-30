import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { relativeInside } from '../../shared/contracts/changes';
import type { Recipe } from '../../shared/contracts/core';
import { runRecipeSchema } from '../../shared/contracts/product';
import { worktreeSettingsSchema } from '../../shared/contracts/worktrees';
import { resolveProjectCheck } from '../checks/projectCheck';
import type { GitRunner } from '../git/Git';
import { recordsRoot } from '../records';
import { cloneTree } from './clone';

/**
 * A project's recipe (docs/plans/relay-core.md, rule 4): how it is installed and tested in a copy of it. Worked out
 * here from the project's own files, with no agent: what was spread over the rules (`check-command:`), the records'
 * `worktrees.json` (what a copy is linked and given, its setup command) and `run.json` (the product's address and
 * data) is brought together as one thing, which the baseline runs and saves.
 */

/** Folders a copy of the project borrows from it (installed packages), and files it is given (settings git does not keep). */
export async function copiesNeeded(git: GitRunner, root: string): Promise<{ link: string[]; copy: string[] }> {
  const listed = await git.run(root, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory'], { timeoutMs: 10_000 });
  const entries = (listed.code === 0 ? listed.stdout : '').split('\n').map((line) => line.trim()).filter(Boolean);
  const link = new Set<string>();
  const copy = new Set<string>();
  for (const entry of entries) {
    const clean = entry.replace(/\/$/, '');
    const name = path.posix.basename(clean);
    if (/^(node_modules|\.venv|venv)$/.test(name) && entry.endsWith('/')) {
      link.add(clean);
    } else if (/^\.env(\.[\w-]+)?$/.test(name) && !/\.(example|sample|template)$/.test(name) && !entry.endsWith('/')) {
      copy.add(clean);
    }
  }
  return { link: [...link].sort(), copy: [...copy].sort() };
}

const read = (file: string): string => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};

const json = (file: string): unknown => {
  try {
    return JSON.parse(read(file));
  } catch {
    return undefined;
  }
};

/** The parts of a project that may have a manifest of their own: its top, and each plain folder in it. */
export function parts(project: string): string[] {
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(project, { withFileTypes: true });
  } catch {
    // (an unreadable folder has no parts)
  }
  return ['', ...entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !/^(node_modules|venv|dist|build|out|target)$/.test(entry.name) && /^[\w.-]+$/.test(entry.name)).map((entry) => entry.name).sort()];
}

/** How a part with a `package.json` is installed, from its lockfile: the exact install when there is one. */
function nodeInstall(project: string, part: string): string | undefined {
  const at = (name: string) => fs.existsSync(path.join(project, part, name));
  if (!at('package.json')) {
    return undefined;
  }
  const inPart = (npm: string, other: string) => (part ? other : npm);
  if (at('pnpm-lock.yaml')) {
    return inPart('pnpm install --frozen-lockfile', `pnpm --dir ${part} install --frozen-lockfile`);
  }
  if (at('yarn.lock')) {
    return inPart('yarn install --frozen-lockfile', `yarn --cwd ${part} install --frozen-lockfile`);
  }
  if (at('bun.lockb') || at('bun.lock')) {
    return inPart('bun install --frozen-lockfile', `bun install --frozen-lockfile --cwd ${part}`);
  }
  const pkg = json(path.join(project, part, 'package.json')) as { dependencies?: object; devDependencies?: object } | undefined;
  const needs = Object.keys(pkg?.dependencies ?? {}).length + Object.keys(pkg?.devDependencies ?? {}).length > 0;
  if (at('package-lock.json')) {
    return inPart('npm ci', `npm --prefix ${part} ci`);
  }
  // (a package that depends on nothing has nothing to install)
  return needs ? inPart('npm install', `npm --prefix ${part} install`) : undefined;
}

/**
 * The test command of a project whose tests are behind its Makefile: `make test`, when the Makefile at its top has a
 * `test` target. Asked only when nothing else names one (the rules' `check-command:`, a manifest): such a project
 * was taken for one with no tests, and its slices were merged with none run (tiktok, 2026-11-29: its tests are
 * `make test`, in containers).
 */
export function makeTest(project: string): string | undefined {
  const makefile = ['Makefile', 'makefile', 'GNUmakefile'].map((name) => read(path.join(project, name))).find(Boolean) ?? '';
  return /^test[ \t]*:(?!=)/m.test(makefile) ? 'make test' : undefined;
}

/**
 * The test command a project's own files give: `check-command:` in its rules, else what its manifests imply
 * (`resolveProjectCheck`), else `make test` when its Makefile has that target (`makeTest`). Null when there is none,
 * or when the rules say `check-command: none` (the owner's own word that there is nothing to run). THE rule: the
 * recipe and the look at a project being added (`core/look.ts`) both ask it.
 */
export function testFromFiles(project: string): { command: string | null; from: 'rules' | 'manifests' | 'makefile' | 'none' } {
  const check = resolveProjectCheck(project);
  if (check.command) {
    return { command: check.command, from: check.source === 'rules' ? 'rules' : 'manifests' };
  }
  const make = check.source === 'none' ? makeTest(project) : undefined;
  return make ? { command: make, from: 'makefile' } : { command: null, from: 'none' };
}

/** How each part of a project with a `package.json` is installed in a copy, from its lockfile, in the parts' order. */
export function installsOf(project: string): { part: string; command: string }[] {
  return parts(project).flatMap((part) => ((command) => (command ? [{ part, command }] : []))(nodeInstall(project, part)));
}

/** The files a recipe is worked out from, by name: the manifests and lockfiles of each part. */
export const MANIFESTS = ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock', 'pyproject.toml', 'requirements.txt', 'pytest.ini', 'Makefile', 'Cargo.toml', 'Cargo.lock', 'go.mod', 'go.sum'];
/** And the records that say how the project is run and tested. */
const RECORDS = ['rules.md', 'worktrees.json', 'run.json'];

/**
 * A fingerprint of everything a project's recipe is worked out from: its manifests and lockfiles (as the project
 * folder has them, which is what is merged) and the records that name commands. When it changes the baseline is run
 * again.
 */
export function recipeInputs(project: string): string {
  const hash = createHash('sha1');
  for (const part of parts(project)) {
    for (const name of MANIFESTS) {
      const file = path.join(project, part, name);
      if (fs.existsSync(file)) {
        hash.update(`${part}/${name}\0`).update(fs.readFileSync(file)).update('\0');
      }
    }
  }
  for (const name of RECORDS) {
    hash.update(`records/${name}\0`).update(read(path.join(recordsRoot(project), name))).update('\0');
  }
  return hash.digest('hex');
}

/** The name a copy's own port for the running product is given under: the product's address in `run.json` names a port, and no setting. */
export const PRODUCT_PORT = 'RELAY_PRODUCT_PORT';

/** A setting that holds a port, as a line of an env file: `PORT=3000`, `API_PORT="8080"`. */
const PORT_LINE = /^(?:export\s+)?((?:[A-Za-z_][A-Za-z0-9_]*)?PORT[A-Za-z0-9_]*)\s*=\s*["']?(\d{2,5})["']?\s*$/;

/**
 * The recipe a project's own files give, with no agent:
 *
 * - the test command: `check-command:` in its rules, else what its manifests imply (`resolveProjectCheck`), else
 *   `make test` when its Makefile has that target (`makeTest`);
 * - what is installed in a copy: the records' setup command, and for each part with a `package.json`, its
 *   lockfile's own install (`npm ci`, `pnpm install --frozen-lockfile`, …);
 * - what a copy is linked and given: the records' `worktrees.json`, and every other installed-packages folder
 *   (a Python `.venv`) and env file git ignores (`copiesNeeded`). Never the `node_modules` of a part it installs;
 * - its ports: the product's address in `run.json`, and each `…PORT=` line of the env files a copy is given;
 * - its data: `content` in `run.json`.
 */
export async function recipeFromManifests(git: GitRunner, project: string): Promise<Recipe> {
  const settings = worktreeSettingsSchema.safeParse(json(path.join(recordsRoot(project), 'worktrees.json')) ?? {});
  const kept = settings.success ? settings.data : { link: [], copy: [], setup: undefined };
  const needed = await copiesNeeded(git, project);
  const inside = (entries: string[]) => [...new Set(entries.map((entry) => relativeInside(project, entry)).filter((entry): entry is string => !!entry))];
  // Each part with a `package.json` is installed in the copy itself, never lent the project folder's packages: nobody
  // installs in the project folder (only the merge writes there), so its packages fall behind what is merged, and a
  // link to them is shared by every copy (one build's install would change another's)
  const install: string[] = kept.setup ? [kept.setup] : [];
  const own = new Set<string>();
  for (const { part, command } of installsOf(project)) {
    own.add(path.posix.join(part, 'node_modules'));
    if (!install.includes(command)) {
      install.push(command);
    }
  }
  const link = inside([...kept.link, ...needed.link]).filter((entry) => !own.has(entry) && fs.existsSync(path.join(project, entry)));
  const copy = inside([...kept.copy, ...needed.copy]).filter((entry) => fs.existsSync(path.join(project, entry)));
  const run = runRecipeSchema.safeParse(json(path.join(recordsRoot(project), 'run.json')));
  const ports: Recipe['ports'] = [];
  const address = run.success && run.data.url ? /:(\d{2,5})(?:\/|$)/.exec(run.data.url.replace(/^\w+:\/\//, '')) : null;
  if (address) {
    // (the address names no setting: a copy's port for the product is given under Relay's own name for it)
    ports.push({ name: PRODUCT_PORT, port: Number(address[1]) });
  }
  for (const file of copy) {
    for (const line of read(path.join(project, file)).split(/\r?\n/)) {
      const found = PORT_LINE.exec(line.trim());
      if (found && !ports.some((port) => port.name === found[1])) {
        ports.push({ name: found[1], port: Number(found[2]) });
      }
    }
  }
  // (the rules saying `check-command: none` is the owner's own word that there is nothing to run)
  return { install, test: testFromFiles(project).command, link, copy, ports, data: run.success ? inside(run.data.content ?? []) : [], source: 'manifests' };
}

/** A port nothing listens on, on this computer. */
function free(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

/** How many ports a copy's range holds: more than any recipe names. */
const RANGE = 20;

/**
 * A copy's own ports: a range of 20 that is its alone, found from the copy's path (so it is the same every time it is
 * asked) and moved on while anything listens at its start. Each port the recipe names gets one of them, in order.
 * Given to everything Relay runs in the copy as settings: `RELAY_PORT_BASE`, and each name the recipe has (`PORT`,
 * `API_PORT`, …) set to the copy's port for it. Empty when the recipe names no port.
 */
export async function portsFor(copy: string, recipe: Pick<Recipe, 'ports'>): Promise<Record<string, string>> {
  if (!recipe.ports.length) {
    return {};
  }
  const slots = 1500;
  let slot = parseInt(createHash('sha1').update(copy).digest('hex').slice(0, 8), 16) % slots;
  for (let tries = 0; tries < 25 && !(await free(20000 + slot * RANGE)); tries++) {
    slot = (slot + 1) % slots;
  }
  const base = 20000 + slot * RANGE;
  const env: Record<string, string> = { RELAY_PORT_BASE: String(base) };
  recipe.ports.slice(0, RANGE).forEach((port, index) => (env[port.name] = String(base + index)));
  return env;
}

/**
 * Makes a fresh copy self-contained (rule 4), from the recipe: the folders it borrows are linked, the files it is
 * given are copied (each port they hold changed to the copy's own), and the data the recipe lists is cloned (`cloneTree`). Only
 * something git ignores is ever linked or given: what is tracked is in the copy already. What is there already is
 * left as it is, so this can be run again.
 */
export async function furnish(git: GitRunner, project: string, copy: string, recipe: Pick<Recipe, 'link' | 'copy' | 'data' | 'ports'>, ports: Record<string, string> = {}): Promise<void> {
  const ignored = async (inside: string) => (await git.run(project, ['check-ignore', '-q', '--', inside])).code === 0;
  for (const entry of recipe.link) {
    const inside = relativeInside(project, entry);
    const source = inside && path.join(project, inside);
    if (inside && source && fs.existsSync(source) && !fs.existsSync(path.join(copy, inside)) && (await ignored(inside))) {
      await fs.promises.mkdir(path.dirname(path.join(copy, inside)), { recursive: true });
      await fs.promises.symlink(source, path.join(copy, inside), fs.statSync(source).isDirectory() ? 'dir' : 'file').catch(() => undefined);
    }
  }
  for (const entry of recipe.copy) {
    const inside = relativeInside(project, entry);
    const source = inside && path.join(project, inside);
    if (inside && source && fs.existsSync(source) && fs.statSync(source).isFile() && !fs.existsSync(path.join(copy, inside)) && (await ignored(inside))) {
      await fs.promises.mkdir(path.dirname(path.join(copy, inside)), { recursive: true });
      const lines = read(source).split('\n').map((line) => {
        const found = PORT_LINE.exec(line.trim());
        return found && ports[found[1]] ? `${found[1]}=${ports[found[1]]}` : line;
      });
      await fs.promises.writeFile(path.join(copy, inside), lines.join('\n')).catch(() => undefined);
    }
  }
  // (each piece of data at the same time: a database and its two side files are one wait, not three)
  await Promise.all(
    recipe.data.map(async (entry) => {
      const inside = relativeInside(project, entry);
      const source = inside && path.join(project, inside);
      if (inside && source && fs.existsSync(source) && !fs.existsSync(path.join(copy, inside))) {
        // (cloned copy-on-write where the volume can: never byte by byte when it need not be, and never hard links, since data is changed in place)
        await cloneTree(source, path.join(copy, inside), ['clone', 'copy']).catch(() => undefined);
      }
    }),
  );
}

/** The project's git hooks that are switched on (a file that can be run, not a sample), by name. */
export async function hooksOf(git: GitRunner, project: string): Promise<string[]> {
  const at = (await git.run(project, ['rev-parse', '--git-path', 'hooks'])).stdout.trim();
  const dir = at ? path.resolve(project, at) : '';
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => !name.endsWith('.sample') && !name.startsWith('.') && !name.startsWith('_'))
    .filter((name) => {
      try {
        fs.accessSync(path.join(dir, name), fs.constants.X_OK);
        return fs.statSync(path.join(dir, name)).isFile();
      } catch {
        return false;
      }
    })
    .sort();
}

/** What an agent is asked when the project's own files did not give a recipe that passes: to work one out in the copy, and report the commands. */
export function recipeAsk(tried: Recipe, failed: { command: string; output: string } | undefined): string {
  return [
    'Relay is checking that this project can be installed and tested from a fresh copy of it, before anything is built. You are in that copy: a git worktree made from its main branch, where files git ignores are missing. The environment variable RELAY_PROJECT is set to the project folder itself.',
    failed ? `What Relay worked out from the project's own files did not pass. \`${failed.command}\` ended like this:\n\`\`\`\n${failed.output.trim().slice(-1500)}\n\`\`\`` : `Relay found no command that runs this project's tests (it tried: install ${tried.install.length ? tried.install.map((command) => `\`${command}\``).join(', ') : 'nothing'}).`,
    "Work out how this project's developers install it and run its tests on this computer: read its README, AGENTS.md, Makefile, package scripts and CI settings, and try the commands here in the copy until the tests run. Use only what this computer has. Do not change any file the project keeps in git.",
    'Reply with these lines and nothing else:',
    'install: <a command that installs what it needs, run from the top of a fresh copy; one line per command, in order; or none>',
    'test: <the one command that runs its tests, from the top of the copy; or none when the project has no tests>',
    'link: <git-ignored folders of the project folder a copy must have linked inside it, comma separated, or none>',
  ].join('\n\n');
}

/** The recipe in an agent's reply to `recipeAsk`; undefined when it names nothing. Relay then runs it itself to confirm: an agent's word is never the proof. */
export function recipeFoundIn(reply: string, from: Recipe): Recipe | undefined {
  const clean = (value: string) => value.trim().replace(/^[`"']+|[`"']+$/g, '').trim();
  const none = (value: string) => !value || /^none\.?$/i.test(value);
  // (the question's own blanks, said back, are not an answer)
  const values = (key: string) => [...reply.matchAll(new RegExp(`^\\W*${key}\\s*:\\s*(.+)$`, 'gim'))].map((found) => clean(found[1])).filter((value) => !/^<.*>$/.test(value));
  const install = values('install').filter((value) => !none(value));
  const said = values('test').at(-1);
  if (said === undefined && !install.length) {
    return undefined;
  }
  const link = (values('link').at(-1) ?? '').split(',').map((entry) => clean(entry).replace(/\/+$/, '')).filter((entry) => !none(entry));
  return { ...from, install, test: said === undefined || none(said) ? null : said, link: [...new Set([...from.link, ...link])], source: 'agent' };
}
