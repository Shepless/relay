import * as fs from 'node:fs';
import * as path from 'node:path';
import { planDocument } from '../host/projectSetup';
import type { GitRunner } from '../runtime/git/Git';
import { copiesNeeded, installsOf, parts, testFromFiles } from '../runtime/core/recipe';
import { isLocalDevCompose } from '../shared/adding';
import { LOOK_ROWS, type Look, type LookRow, type LookRowId, type PlanFile, type RunDraft } from '../shared/contracts/adding';

/**
 * The look at a project being added (the owner, 2026-11-30, docs/design/mockups/add-project.html, step 2): one pass
 * over its folder that only reads, never writes. How it runs (compose files, Makefile, package scripts), how it is
 * tested, what a build copy is given, its git state, its CI, its docs and plan, and the AI tools and team that would
 * work on it. Each part is a row that reports as soon as it is done.
 *
 * What it decides it asks of the rules that already decide it: the test command (`testFromFiles`), the installs
 * (`installsOf`), what a copy is given (`copiesNeeded`), the plan file (`planDocument`). An env file is named, never
 * read. Git is asked with optional locks off, so not even its index is refreshed.
 */

export interface LookDeps {
  git: GitRunner;
  /** The AI tools set up on this computer (Subscriptions), by name. */
  tools(): string[];
  /** The agents that would work on it: each with what it runs on. */
  team(): Look['team'];
  /** Told after every change of a row or of what was found. */
  report(rows: LookRow[], look: Partial<Look>): void;
}

const read = (file: string): string => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};

const isFile = (file: string): boolean => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

const list = (dir: string): fs.Dirent[] => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};

/** Runs the whole look, row by row, and gives what it found. */
export async function lookAt(root: string, deps: LookDeps): Promise<Look> {
  const rows: LookRow[] = LOOK_ROWS.map((id) => ({ id, state: 'ahead', since: null, ms: null, reading: null }));
  const look: Partial<Look> = {};
  const row = (id: LookRowId) => rows.find((one) => one.id === id) as LookRow;
  const step = async <K extends keyof Look>(id: LookRowId, keys: K[], work: (reading: (file: string) => void) => Promise<Pick<Look, K>>) => {
    const one = row(id);
    one.state = 'now';
    one.since = Date.now();
    deps.report(rows.map((r) => ({ ...r })), { ...look });
    let said = 0;
    const found = await work((file) => {
      one.reading = file;
      // (said at most every 150 ms: a folder of a thousand docs is not a thousand screens)
      if (Date.now() - said > 150) {
        said = Date.now();
        deps.report(rows.map((r) => ({ ...r })), { ...look });
      }
    });
    for (const key of keys) {
      look[key] = found[key];
    }
    one.state = 'done';
    one.ms = Date.now() - (one.since ?? Date.now());
    one.reading = null;
    deps.report(rows.map((r) => ({ ...r })), { ...look });
  };
  await step('run', ['compose', 'make', 'makeNotes', 'scripts', 'env'], async () => ({ ...runFiles(root), env: (await copiesNeeded(deps.git, root)).copy }));
  await step('test', ['test', 'copies'], async () => {
    const needed = await copiesNeeded(deps.git, root);
    return { test: testOf(root, look.compose ?? []), copies: { copy: needed.copy, link: needed.link.filter((entry) => !/(^|\/)node_modules$/.test(entry)), install: installsOf(root).map((one) => one.command) } };
  });
  await step('git', ['git'], async () => ({ git: await gitOf(deps.git, root) }));
  await step('ci', ['ci'], async () => ({ ci: ciOf(root) }));
  await step('docs', ['docs'], async (reading) => ({ docs: await docsOf(root, reading) }));
  await step('tools', ['tools', 'team'], async () => ({ tools: deps.tools(), team: deps.team() }));
  return look as Look;
}

// ---- How it runs -------------------------------------------------------------------------------

const COMPOSE_NAMES = /^(docker-)?compose(\.[\w-]+)?\.ya?ml$/;
const DATA_IMAGE = /(^|\/)(postgres|postgis|mysql|mariadb|mongo)(:|$)/;

/** A compose file read line by line: its `name:`, its services with the ports they publish, its secrets' files, a database service. */
export function composeOf(file: string, text: string): Look['compose'][number] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let top = '';
  let service = '';
  let inPorts = false;
  let secret = '';
  const out: Look['compose'][number] = { file, name: null, services: [], ports: [], secrets: [], data: null };
  for (const raw of lines) {
    if (!raw.trim() || raw.trim().startsWith('#')) {
      continue;
    }
    const indent = raw.length - raw.trimStart().length;
    const line = raw.trim();
    if (indent === 0) {
      top = line.replace(/:.*$/, '');
      const name = /^name:\s*["']?([^"'\s#]+)/.exec(line);
      if (name) {
        out.name = name[1];
      }
      service = '';
      continue;
    }
    if (top === 'services') {
      if (indent <= 2 && /^[\w.-]+:\s*$/.test(line)) {
        service = line.slice(0, -1);
        out.services.push(service);
        inPorts = false;
        continue;
      }
      if (/^ports:\s*$/.test(line)) {
        inPorts = true;
        continue;
      }
      if (/^[\w-]+:/.test(line)) {
        inPorts = false;
        const image = /^image:\s*["']?([^"'\s]+)/.exec(line);
        if (image && DATA_IMAGE.test(image[1]) && !out.data) {
          out.data = service;
        }
        continue;
      }
      if (inPorts && line.startsWith('-')) {
        const value = line.replace(/^-\s*/, '').replace(/^["']|["']$/g, '');
        const port = /^(?:[\d.]+:)?(?:\$\{(\w+)(?::?-(\d+))?\}|(\d+)):\d+/.exec(value);
        const number = port ? Number(port[2] ?? port[3]) : NaN;
        if (port && number) {
          out.ports.push({ service, port: number, variable: port[1] ?? null });
        }
      }
    } else if (top === 'secrets') {
      if (indent <= 2 && /^[\w.-]+:\s*$/.test(line)) {
        secret = line.slice(0, -1);
        continue;
      }
      const from = /^file:\s*["']?([^"'\s]+)/.exec(line);
      if (from && secret) {
        out.secrets.push(from[1].replace(/^\.\//, ''));
      }
    }
  }
  return out;
}

/** A Makefile's targets, in its order, with the help it gives each (`target: ## help`, or a `##` line just above). */
export function makeOf(text: string): { targets: Look['make']; notes: string[] } {
  const targets: Look['make'] = [];
  const notes: string[] = [];
  let above: string | null = null;
  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    const target = /^([A-Za-z0-9][\w.-]*)\s*:(?!=)[^#\n]*(?:##\s*(.*))?$/.exec(raw);
    if (target && target[1] !== '.PHONY' && !target[1].includes('%')) {
      if (!targets.some((one) => one.name === target[1])) {
        targets.push({ name: target[1], help: target[2]?.trim() || above });
      }
      above = null;
      continue;
    }
    const help = /^##\s*(.+)$/.exec(raw.trim());
    above = help ? help[1].trim() : null;
    // (a line that says an order to do things in: what the owner is told a guess was made from)
    const said = raw.replace(/^\s*@?(echo|printf)\s+/, '').replace(/^\s*#+\s*/, '').replace(/^["']|["']$/g, '').trim();
    if (/\bfirst\b/i.test(said) && /\bthen\b/i.test(said) && said.length < 200 && !notes.includes(said)) {
      notes.push(said);
    }
  }
  return { targets, notes };
}

/** What says how the project runs: its compose files, its Makefile, its parts' package scripts. */
function runFiles(root: string): Pick<Look, 'compose' | 'make' | 'makeNotes' | 'scripts'> {
  const compose = list(root)
    .filter((entry) => entry.isFile() && COMPOSE_NAMES.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => Number(!isLocalDevCompose(a)) - Number(!isLocalDevCompose(b)) || a.length - b.length || a.localeCompare(b))
    .map((name) => composeOf(name, read(path.join(root, name))));
  const make = makeOf(['Makefile', 'makefile', 'GNUmakefile'].map((name) => read(path.join(root, name))).find(Boolean) ?? '');
  const scripts: Look['scripts'] = [];
  for (const part of parts(root)) {
    try {
      const pkg = JSON.parse(read(path.join(root, part, 'package.json')) || 'null') as { scripts?: Record<string, unknown> } | null;
      for (const [name, command] of Object.entries(pkg?.scripts ?? {})) {
        if (typeof command === 'string') {
          scripts.push({ part, name, command });
        }
      }
    } catch {
      // (a package.json that cannot be read gives no scripts)
    }
  }
  return { compose, make: make.targets, makeNotes: make.notes, scripts };
}

/** How it is tested: the one rule's command, the compose file its tests run in, and its test configs, by name. */
function testOf(root: string, compose: Look['compose']): Look['test'] {
  const found = testFromFiles(root);
  const config: string[] = [];
  for (const part of parts(root)) {
    for (const entry of list(path.join(root, part))) {
      if (entry.isFile() && /^(vitest|jest|playwright|karma|cypress)\.config\.[cm]?[jt]s$|^pytest\.ini$|^tox\.ini$|^\.mocharc\.(json|js|cjs|ya?ml)$/.test(entry.name)) {
        config.push(path.posix.join(part, entry.name));
      }
    }
  }
  const testCompose = compose.find((one) => /test/.test(one.file))?.file ?? null;
  return { command: found.command, from: found.from, compose: testCompose, config };
}

/**
 * How the product is started, stopped and opened, as its files say it: `found` when one start and its stop are
 * there to be read; `guessed` when Relay put it together (two of a Makefile's targets); `needs` when its files do
 * not say. An agent may then be asked; what it says is `guessed` too.
 */
export function runOf(look: Pick<Look, 'compose' | 'make' | 'makeNotes'>): RunDraft {
  const has = (name: string) => look.make.some((target) => target.name === name);
  const main = look.compose.find((one) => isLocalDevCompose(one.file));
  const front = main?.ports.find((port) => /front|web|ui|client|app/i.test(port.service)) ?? main?.ports[0];
  const url = front ? `http://localhost:${front.port}` : '';
  const up = ['dev', 'up', 'start', 'run', 'serve'].find(has);
  const down = up ? [`${up}-down`, `${up}-stop`, 'down', 'stop'].find(has) : undefined;
  if (up && down) {
    const note = look.makeNotes.find((said) => /migrat/i.test(said));
    if (has('migrate') && note) {
      return { state: 'guessed', start: `make ${up} && make migrate`, stop: `make ${down}`, url, why: `its Makefile says “${note}”, so the start is two of its targets put together.`, by: 'files', changed: false };
    }
    return { state: 'found', start: `make ${up}`, stop: `make ${down}`, url, why: null, by: 'files', changed: false };
  }
  if (main) {
    const file = /^(docker-)?compose\.ya?ml$/.test(main.file) ? '' : ` -f ${main.file}`;
    return { state: 'found', start: `docker compose${file} up -d`, stop: `docker compose${file} down`, url, why: null, by: 'files', changed: false };
  }
  return { state: 'needs', start: '', stop: '', url, why: null, by: 'files', changed: false };
}

/** What an agent is asked when the project's files do not say how its product is started: its answer is a guess, marked so. */
export function runAsk(): string {
  return [
    'Relay is adding this project and could not tell from its files how its product is started. Read what the project has (Docker and compose files, package scripts, a Makefile, the README) and work out how its developers start it on this computer. Do not start, stop, install or change anything.',
    'Reply with these lines and nothing else:',
    'start: <one command that starts the product and returns once it is up, run from the top of the project>',
    'stop: <the command that stops what start started>',
    'url: <the address it is opened at, or none>',
  ].join('\n\n');
}

/** The run in an agent's reply to `runAsk`, marked as a guess; undefined when it names no start and stop. */
export function runFoundIn(reply: string, url: string): RunDraft | undefined {
  const value = (key: string) => [...reply.matchAll(new RegExp(`^\\W*${key}\\s*:\\s*(.+)$`, 'gim'))].map((found) => found[1].trim().replace(/^[`"']+|[`"']+$/g, '').trim()).filter((said) => !/^<.*>$/.test(said)).at(-1);
  const start = value('start');
  const stop = value('stop');
  const said = value('url');
  if (!start || !stop || /^none\.?$/i.test(start) || /^none\.?$/i.test(stop)) {
    return undefined;
  }
  return { state: 'guessed', start, stop, url: said && !/^none\.?$/i.test(said) ? said : url, why: 'its files do not say how it starts, so Lead read them and suggests this.', by: 'agent', changed: false };
}

// ---- Git ----------------------------------------------------------------------------------------

/** Its git state, asked with optional locks off: nothing of git's own is written either. */
export async function gitOf(git: GitRunner, root: string): Promise<Look['git']> {
  const env = { GIT_OPTIONAL_LOCKS: '0' };
  const said = async (args: string[]) => ((result) => (result.code === 0 ? result.stdout.trim() : undefined))(await git.run(root, args, { env, timeoutMs: 10_000 }));
  if ((await said(['rev-parse', '--is-inside-work-tree'])) !== 'true') {
    return { repo: false, branch: null, changed: 0, remote: null, remoteUrl: null, ahead: null, behind: null };
  }
  const branch = (await said(['branch', '--show-current'])) || null;
  const changed = ((await said(['status', '--porcelain'])) ?? '').split('\n').filter((line) => line.trim()).length;
  const upstream = await said(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  const remote = upstream?.split('/')[0] ?? ((await said(['remote'])) ?? '').split('\n').find(Boolean) ?? null;
  const url = remote ? await said(['remote', 'get-url', remote]) : undefined;
  const counts = upstream ? (await said(['rev-list', '--left-right', '--count', '@{u}...HEAD']))?.split(/\s+/).map(Number) : undefined;
  return { repo: true, branch, changed, remote, remoteUrl: url ? url.replace(/^\w+:\/\//, '').replace(/^[^@/]+@/, '').replace(/:(?!\d)/, '/').replace(/\.git$/, '') : null, ahead: counts ? counts[1] : null, behind: counts ? counts[0] : null };
}

// ---- CI -----------------------------------------------------------------------------------------

/** Its CI workflows: each file, its name, and the commands it runs (`run:` lines). */
function ciOf(root: string): Look['ci'] {
  const files = [
    ...list(path.join(root, '.github', 'workflows'))
      .filter((entry) => entry.isFile() && /\.ya?ml$/.test(entry.name))
      .map((entry) => `.github/workflows/${entry.name}`)
      .sort(),
    ...['.gitlab-ci.yml', '.circleci/config.yml', 'bitbucket-pipelines.yml', 'azure-pipelines.yml'].filter((file) => isFile(path.join(root, file))),
  ];
  return files.map((file) => {
    const text = read(path.join(root, file));
    const name = /^name:\s*["']?(.+?)["']?\s*$/m.exec(text)?.[1] ?? null;
    const runs = [...text.matchAll(/^\s*(?:-\s*)?run:[ \t]+(.+)$/gm)]
      .map((found) => found[1].trim().replace(/^["']|["']$/g, '').trim())
      .filter((command) => command && !/^[|>][-+]?\d*(?:\s*#.*)?$/.test(command) && command.length < 120);
    return { file, name, runs: [...new Set(runs)].slice(0, 6) };
  });
}

// ---- Docs and plans -----------------------------------------------------------------------------

const TOP_DOCS = /^(README|AGENTS|CLAUDE|CONTRIBUTING|ARCHITECTURE|DESIGN)\.md$/i;

/** Its docs (Markdown at its top that says what it is, and everything under `docs/`), its plan file, and the topics its knowledge is first built as. */
async function docsOf(root: string, reading: (file: string) => void): Promise<Look['docs']> {
  const files: string[] = list(root)
    .filter((entry) => entry.isFile() && (TOP_DOCS.test(entry.name) || entry.name === planDocument(root)))
    .map((entry) => entry.name)
    .sort();
  const walk = async (dir: string, depth: number) => {
    for (const entry of list(path.join(root, dir)).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = path.posix.join(dir, entry.name);
      if (entry.isDirectory() && depth < 4 && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
        await walk(rel, depth + 1);
      } else if (entry.isFile() && /\.(md|mdx|txt)$/i.test(entry.name) && files.length < 500) {
        files.push(rel);
        reading(rel);
        // (a row that reports as it goes: the window is given a moment between files)
        if (files.length % 20 === 0) {
          await new Promise((resolve) => setImmediate(resolve));
        }
      }
    }
  };
  await walk('docs', 0);
  const plan = planDocument(root);
  const planFile = plan ? planFileOf(plan, read(path.join(root, plan))) : null;
  return { files, plan: planFile && planFile.milestones.length ? planFile : null, topics: topicsOf(files) };
}

/** Whether a heading names a part of a plan that is not in force: an earlier plan, one superseded, an archive. */
const LEFT_OUT = /supersed|archiv|obsolete|deprecated|old plan|earlier plan|previous plan/i;
/** A heading that names a phase of the plan ("Phase 2: Worker split", "M3 — Media on disk", "Milestone 4"). */
const PHASE = /^(phase|milestone|stage|part|step|sprint|m)\s*\d+\b|^\d+[.)]\s/i;

/**
 * A plan file read as milestones (the owner's ruling, 2026-11-30: the milestones only, never one slice per task):
 * the headings of its phases in order, each with its goal (a "Goal:" line, else its first line of prose) and how many
 * tasks it lists. Parts of the file under a heading that says they are superseded are left out.
 */
export function planFileOf(file: string, text: string): PlanFile {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const headings = lines.map((line, at) => ({ at, match: /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line) })).filter((one): one is { at: number; match: RegExpExecArray } => !!one.match).map(({ at, match }) => ({ at, level: match[1].length, title: match[2].trim() }));
  // (what is under a heading that says it is superseded, up to the next heading of its level or above, is left out)
  const left: string[] = [];
  const out = new Set<number>();
  headings.forEach((heading, index) => {
    if (LEFT_OUT.test(heading.title)) {
      left.push(heading.title);
      const end = headings.slice(index + 1).find((next) => next.level <= heading.level)?.at ?? lines.length;
      for (let at = heading.at; at < end; at++) {
        out.add(at);
      }
    }
  });
  const kept = headings.filter((heading) => !out.has(heading.at));
  const sectionOf = (heading: (typeof kept)[number]) => {
    const end = headings.find((next) => next.at > heading.at && next.level <= heading.level)?.at ?? lines.length;
    return lines.slice(heading.at + 1, end).filter((_line, offset) => !out.has(heading.at + 1 + offset));
  };
  const tasksIn = (section: string[]) => section.filter((line) => /^\s*[-*]\s+\[[ xX]\]\s+/.test(line));
  // The level the phases are at: the one with the most headings that look like phases, else the one whose headings hold the tasks
  const levels = [...new Set(kept.map((heading) => heading.level))].sort();
  const phased = levels.map((level) => ({ level, n: kept.filter((heading) => heading.level === level && PHASE.test(heading.title)).length })).sort((a, b) => b.n - a.n)[0];
  const tasked = levels.find((level) => level > 1 && kept.filter((heading) => heading.level === level && tasksIn(sectionOf(heading)).length).length >= 2);
  const level = phased && phased.n >= 2 ? phased.level : tasked;
  if (level === undefined) {
    return { file, milestones: [], tasks: 0, left };
  }
  const milestones = kept
    .filter((heading) => heading.level === level && (!phased || phased.n < 2 || PHASE.test(heading.title)))
    .map((heading) => {
      const section = sectionOf(heading);
      const tasks = tasksIn(section);
      const goalLine = section.find((line) => /^\s*(\*\*)?(goal|aim|outcome|purpose)s?(\*\*)?\s*:/i.test(line));
      const prose = section.find((line) => line.trim() && !/^\s*([-*+]|\d+[.)]|#|>|\||```|<!--)/.test(line));
      const goal = (goalLine ? goalLine.replace(/^\s*(\*\*)?\w+(\*\*)?\s*:\s*(\*\*)?\s*/i, '') : prose ?? '').replace(/\*\*/g, '').trim();
      return {
        title: heading.title.replace(/^(phase|milestone|stage|part|step|sprint|m)\s*\d+\s*[:.)\-–—]*\s*/i, '').replace(/^\d+[.)]\s*/, '').replace(/[*_`]/g, '').trim() || heading.title,
        goal: goal ? (goal.length > 220 ? `${goal.slice(0, 217).trimEnd()}…` : goal) : null,
        tasks: tasks.length,
        done: tasks.length > 0 && tasks.every((line) => /\[[xX]\]/.test(line)),
      };
    });
  return { file, milestones, tasks: milestones.reduce((sum, one) => sum + one.tasks, 0), left };
}

/** The topics a first build of its knowledge is made as: the project itself (its top docs, its plan, loose docs), then one for each folder of `docs/`; eight at most. */
export function topicsOf(files: string[]): Look['docs']['topics'] {
  const folders = new Map<string, string[]>();
  const project: string[] = [];
  for (const file of files) {
    const folder = /^docs\/([^/]+)\//.exec(file)?.[1];
    if (folder) {
      folders.set(folder, [...(folders.get(folder) ?? []), file]);
    } else {
      project.push(file);
    }
  }
  const named = [...folders.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  const kept = named.slice(0, 7);
  project.push(...named.slice(7).flatMap(([, more]) => more));
  const title = (name: string) => ((words) => words.charAt(0).toUpperCase() + words.slice(1))(name.replace(/[-_]+/g, ' ').trim());
  const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'topic';
  return [...(project.length ? [{ name: 'project', title: 'Project', files: project }] : []), ...kept.sort((a, b) => a[0].localeCompare(b[0])).map(([name, more]) => ({ name: slug(name), title: title(name), files: more }))];
}
