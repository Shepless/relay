import { git, gitText } from '../runtime/git/Git';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveProjectCheck } from '../runtime/checks/projectCheck';
import { recordsInProject, recordsRoot } from '../runtime/records';
import type { SetupItem } from '../shared/contracts/projectSetup';

/**
 * What Relay checks when it starts working in a project (an existing one, or one used with an older
 * Relay): how its builds are tested, what a job's own copy of it needs, whether its agents can be read,
 * whether it has a roadmap, and what about its git state is worth knowing before building. It only
 * looks; every change is made by `fix…` functions, from a click.
 */
export async function inspectProject(root: string, facts: { agentErrors: string[]; buildAtOnce: number }): Promise<SetupItem[]> {
  const git = await isGit(root);
  const items: SetupItem[] = [checkItem(root)];
  if (git) {
    items.push(await copiesItem(root));
  }
  if (facts.agentErrors.length) {
    items.push({ id: 'agents', state: 'todo', title: `${facts.agentErrors.length === 1 ? 'An agent file' : `${facts.agentErrors.length} agent files`} could not be read`, detail: facts.agentErrors.join(' '), actions: [{ id: 'team', label: 'Open the Team tab' }] });
  } else {
    items.push({ id: 'agents', state: 'ok', title: 'Agents', detail: 'Every agent file in this project can be read.', actions: [] });
  }
  items.push(roadmapItem(root));
  items.push(
    git
      ? { id: 'parallel', state: 'ok', title: 'Building at the same time', detail: `This project is in git, so slices that change different files can be built at the same time (up to ${facts.buildAtOnce}), each in its own copy.`, actions: [] }
      : { id: 'parallel', state: 'note', title: 'Not in git', detail: 'Slices are built one at a time, in the project folder itself. In git, Relay builds each in its own copy and several at once.', actions: [] },
  );
  if (git) {
    const dirty = await changedFiles(root);
    if (dirty) {
      items.push({ id: 'changes', state: 'note', title: `${dirty} uncommitted change${dirty === 1 ? '' : 's'}`, detail: 'Commit or put them aside before building: adding a build\'s work to the project stops if your own changes are in the way. Relay never commits your work for you.', actions: [{ id: 'scm', label: 'Open Source Control' }] });
    }
    const branch = await currentBranch(root);
    if (branch && /^(main|master|trunk|develop)$/.test(branch) && wantsBranches(root)) {
      items.push({ id: 'branch', state: 'note', title: `On ${branch}`, detail: `This project's rules ask for a branch per change, and Relay adds finished work to the branch that is checked out. Make a branch first if you do not want it on ${branch}.`, actions: [{ id: 'branch', label: 'Make a branch' }] });
    }
  }
  return items;
}

// ---- How builds are tested --------------------------------------------------------------------

function checkItem(root: string): SetupItem {
  const known = resolveProjectCheck(root);
  if (known.command) {
    return { id: 'check', state: 'ok', title: 'Tests', detail: `Relay tests each build with \`${known.command}\`${known.source === 'rules' ? (recordsInProject(root) ? ' (from .relay/rules.md)' : ' (from this project\'s rules)') : ' (found in the project\'s files)'}.`, actions: [] };
  }
  const suggested = suggestCheck(root);
  return suggested
    ? { id: 'check', state: 'todo', title: 'Tests', detail: `Relay does not know how to test this project's builds. It looks like \`${suggested}\` does.`, actions: [{ id: 'useCheck', label: `Use ${suggested}` }, { id: 'setCheck', label: 'Something else…' }] }
    : { id: 'check', state: 'todo', title: 'Tests', detail: 'Relay does not know how to test this project\'s builds, so they are not tested until you say how.', actions: [{ id: 'setCheck', label: 'Set the test command' }] };
}

/** A command that looks like it checks the project, for one Relay could not find by itself: the project's own check script, a make target, or its parts' test scripts. */
export function suggestCheck(root: string): string | undefined {
  // The project's own "everything must pass" script
  for (const folder of ['scripts', path.join('scripts', 'dev'), path.join('scripts', 'ci'), 'bin']) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(path.join(root, folder));
    } catch {
      continue;
    }
    const script = names.sort().find((name) => /^(ship-checks?|checks?|ci|verify|pre-?push|test|tests)\.(sh|bash|mjs|js)$/i.test(name));
    if (script) {
      const rel = path.posix.join(...folder.split(path.sep), script);
      return /\.(mjs|js)$/.test(script) ? `node ${rel}` : rel;
    }
  }
  const makefile = read(path.join(root, 'Makefile'));
  for (const target of ['check', 'test']) {
    if (new RegExp(`^${target}\\s*:`, 'm').test(makefile)) {
      return `make ${target}`;
    }
  }
  // Parts of the project with test scripts of their own (a frontend and a backend, say)
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    // (an unreadable folder suggests nothing)
  }
  const parts = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules' && /^[\w.-]+$/.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .filter((name) => {
      try {
        const test = (JSON.parse(read(path.join(root, name, 'package.json')) || '{}') as { scripts?: Record<string, string> }).scripts?.test;
        return typeof test === 'string' && !/no test specified/i.test(test);
      } catch {
        return false;
      }
    });
  return parts.length ? parts.map((name) => `npm --prefix ${name} test`).join(' && ') : undefined;
}

// ---- What a job's own copy needs ----------------------------------------------------------------

/** Folders a copy of the project borrows from it (installed packages), and files it is given (settings git does not keep). */
export async function copiesNeeded(root: string): Promise<{ link: string[]; copy: string[] }> {
  const listed = await gitText(root, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory']);
  const entries = (listed ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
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

function readCopies(root: string): { link: string[]; copy: string[]; rest: Record<string, unknown> } {
  try {
    const parsed = JSON.parse(read(path.join(recordsRoot(root), 'worktrees.json')) || '{}') as Record<string, unknown>;
    const list = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
    return { link: list(parsed.link), copy: list(parsed.copy), rest: parsed };
  } catch {
    return { link: [], copy: [], rest: {} };
  }
}

async function copiesItem(root: string): Promise<SetupItem> {
  const needed = await copiesNeeded(root);
  const have = readCopies(root);
  const missing = [...needed.link.filter((item) => !have.link.includes(item)), ...needed.copy.filter((item) => !have.copy.includes(item))];
  const all = [...needed.link, ...needed.copy];
  if (!all.length) {
    return { id: 'copies', state: 'ok', title: 'Copies for builds', detail: 'A build\'s own copy of this project needs nothing git does not keep.', actions: [] };
  }
  if (!missing.length) {
    return { id: 'copies', state: 'ok', title: 'Copies for builds', detail: `A build's own copy gets ${list(all)}.`, actions: [] };
  }
  return { id: 'copies', state: 'todo', title: 'Copies for builds', detail: `Each build works in its own copy of the project, made from git, so it would be missing ${list(missing)}. Without ${missing.length === 1 ? 'it' : 'them'} its tests cannot run.`, actions: [{ id: 'writeCopies', label: 'Give copies what they need' }] };
}

/** Writes what a copy needs into the records' `worktrees.json` (wherever the records are kept), keeping what is there already. */
export async function fixCopies(root: string): Promise<void> {
  const needed = await copiesNeeded(root);
  const have = readCopies(root);
  const next = { ...have.rest, link: [...new Set([...have.link, ...needed.link])], copy: [...new Set([...have.copy, ...needed.copy])] };
  fs.mkdirSync(recordsRoot(root), { recursive: true });
  fs.writeFileSync(path.join(recordsRoot(root), 'worktrees.json'), `${JSON.stringify(next, null, 2)}\n`);
}

// ---- A roadmap ----------------------------------------------------------------------------------

const PLAN_FILES = ['IMPLEMENTATION_PLAN.md', 'ROADMAP.md', 'PLAN.md', 'docs/IMPLEMENTATION_PLAN.md', 'docs/ROADMAP.md', 'docs/roadmap.md', 'docs/PLAN.md', 'docs/plan.md'];

/** A plan the project already keeps, outside Relay, that a roadmap could be made from. */
export function planDocument(root: string): string | undefined {
  return PLAN_FILES.find((file) => fs.existsSync(path.join(root, file)));
}

function roadmapItem(root: string): SetupItem {
  // (the records: in the app they are kept outside the project, and its own `.relay/` says nothing)
  if (fs.existsSync(path.join(recordsRoot(root), 'roadmap.md'))) {
    return { id: 'roadmap', state: 'ok', title: 'Roadmap', detail: 'Relay\'s Roadmap shows this project\'s roadmap.', actions: [] };
  }
  const plan = planDocument(root);
  return plan
    ? { id: 'roadmap', state: 'todo', title: 'Roadmap', detail: `There is no Relay roadmap yet, but the project keeps a plan in ${plan}. Lead can turn it into milestones for Relay's Roadmap, to plan into slices from there; nothing is built until you say so.`, actions: [{ id: 'roadmapFrom', label: `Make a roadmap from ${path.basename(plan)}` }] }
    : { id: 'roadmap', state: 'note', title: 'No roadmap', detail: 'Chats work without one. For planned work built slice by slice, plan a roadmap with Lead.', actions: [{ id: 'planRoadmap', label: 'Plan a roadmap with Lead' }] };
}

// ---- Git ----------------------------------------------------------------------------------------

function gitOut(root: string, args: string[]): Promise<string | undefined> {
  return gitText(root, args);
}

async function isGit(root: string): Promise<boolean> {
  return (await gitOut(root, ['rev-parse', '--verify', 'HEAD'])) !== undefined;
}

async function changedFiles(root: string): Promise<number> {
  return ((await gitOut(root, ['status', '--porcelain'])) ?? '').split('\n').filter((line) => line.trim()).length;
}

async function currentBranch(root: string): Promise<string | undefined> {
  return (await gitOut(root, ['branch', '--show-current']))?.trim() || undefined;
}

/** The project's rules ask for each change on a branch of its own. */
function wantsBranches(root: string): boolean {
  return /(own|separate|new|feature) branch|branch per (change|task|feature)|every change on (its|a)/i.test(read(path.join(recordsRoot(root), 'rules.md')));
}

/** Makes a branch from where the project is, and checks it out (the user's own changes come along). */
export async function makeBranch(root: string, name: string): Promise<string | null> {
  const result = await git.run(root, ['checkout', '-b', name], { timeoutMs: 10_000 });
  return result.code === 0 ? null : (result.stderr.trim().split('\n').at(-1) || 'The branch could not be made.');
}

// ---- Helpers ------------------------------------------------------------------------------------

function read(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function list(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}
