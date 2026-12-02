import type { AddingView, Look, LookRow, LookRowId } from './contracts/adding';
import type { Baseline, BaselineStep } from './contracts/core';
import { SIDE_REQUESTS } from './contracts/slices';
import { tookSaid } from './core';

/**
 * Adding an existing project, as the owner is told it (the owner, 2026-11-30, docs/design/mockups/add-project.html):
 * THE sentences and words for each step, read by the adding screen, the note Relay leaves when it is done and the
 * engine. No screen works any of these out for itself. Text uses `backticks` for code and **stars** for what stands
 * out (`said` in webview/app/kit/Steps.tsx draws both).
 */

/** The three words for what was found (the owner's ruling: "Guessed" is the word, and a project can be added with a guess). */
export type FoundState = 'found' | 'guessed' | 'needs';
export const FOUND_WORD: Record<FoundState, string> = { found: 'Found', guessed: 'Guessed', needs: 'Needs you' };

export interface FoundItem {
  id: 'run' | 'test' | 'copies' | 'git' | 'plan' | 'knowledge' | 'team';
  state: FoundState;
  title: string;
  /** Its paragraphs. */
  text: string[];
  /** Why it is a guess, when it is one. */
  why: string | null;
}

const code = (text: string) => `\`${text}\``;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const and = (items: string[]) => (items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);
const host = (url: string) => url.replace(/^\w+:\/\//, '').replace(/\/$/, '');
const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1).replace(/\.$/, '');

/** Whether a compose file is for running the project locally (not tests, CI, override, or production/server deploy). */
export const isLocalDevCompose = (file: string): boolean => !/\.(test|ci|prod|production|deploy|staging|server|release|override)\./i.test(file);

/** The compose file the product runs from (not its tests' or deployment's). */
const mainCompose = (look: Partial<Look>) => look.compose?.find((one) => isLocalDevCompose(one.file));

/** What a `make` target does, in the owner's words: its help text, else what its name says. */
function targetSaid(look: Partial<Look>, name: string, role: 'start' | 'stop' | 'other'): string {
  const help = look.make?.find((target) => target.name === name)?.help;
  if (help) {
    return lower(help);
  }
  const services = mainCompose(look)?.services.length;
  return role === 'start' ? (services ? `starts its ${plural(services, 'service')}` : 'starts it') : role === 'stop' ? 'stops it' : /migrat/.test(name) ? 'updates the database' : `runs ${name}`;
}

/** The product's address and data, in a sentence, from what was found. */
function whereSaid(look: Partial<Look>, url: string): string[] {
  const out: string[] = [];
  if (url) {
    const port = Number(/:(\d+)/.exec(url)?.[1]);
    const variable = mainCompose(look)?.ports.find((one) => one.port === port)?.variable;
    const file = look.env?.includes('.env') ? ` in ${code('.env')}` : '';
    out.push(`It answers at **${host(url)}**${variable ? ` (${code(variable)}${file})` : ''}.`);
  }
  const data = mainCompose(look)?.data;
  if (data) {
    out.push(`Its data is in the **${data}** service.`);
  }
  return out;
}

/**
 * What Relay found, item by item, each Found, Guessed or Needs you: THE one rule for it (the adding screen's list and
 * its counts read it; nothing else decides).
 */
export function foundOf(view: Pick<AddingView, 'look' | 'run' | 'plan' | 'name'>): FoundItem[] {
  const { look, run } = view;
  const items: FoundItem[] = [];
  // How it runs
  if (run) {
    const where = whereSaid(look, run.url);
    if (run.by === 'owner') {
      items.push({ id: 'run', state: 'found', title: 'How it runs', text: [`Starts with ${code(run.start)}, stops with ${code(run.stop)}${run.url ? `, at **${host(run.url)}**` : ''}.${where.slice(1).map((line) => ` ${line}`).join('')}`, run.changed ? 'Changed by you.' : 'Checked by you.'], why: null });
    } else if (run.state === 'needs') {
      items.push({ id: 'run', state: 'needs', title: 'How it runs', text: ['Relay could not tell from its files how it is started. Say how, or add it as it is: Run asks Lead when you first start it.'], why: null });
    } else {
      const makes = [...run.start.matchAll(/make ([\w.-]+)/g)].map((found) => found[1]);
      const stop = /^make ([\w.-]+)$/.exec(run.stop)?.[1];
      const from = makes.length && stop ? `From its Makefile: ${and([...makes.map((name, index) => `${code(`make ${name}`)} ${targetSaid(look, name, index === 0 ? 'start' : 'other')}`), `${code(`make ${stop}`)} ${targetSaid(look, stop, 'stop')}`])}.` : `Starts with ${code(run.start)}, stops with ${code(run.stop)}.`;
      items.push({ id: 'run', state: run.state, title: 'How it runs', text: [[from, ...where].join(' ')], why: run.state === 'guessed' && run.why ? `Guessed: ${run.why}` : null });
    }
  }
  // How it's tested
  if (look.test) {
    const ci = [...new Set(look.ci?.flatMap((one) => one.runs) ?? [])].slice(0, 2);
    const runs = ci.length ? ` Its CI runs ${ci.map(code).join(', then ')}.` : '';
    items.push(
      look.test.command
        ? { id: 'test', state: 'found', title: 'How it’s tested', text: [`${code(look.test.command)} runs its tests${look.test.compose ? ` in containers (${code(look.test.compose)})` : ''}.${runs}`], why: null }
        : { id: 'test', state: 'needs', title: 'How it’s tested', text: ['Relay found no command that runs its tests. It can be added without them: its builds are then merged with no tests run, and Relay offers to set them up.'], why: null },
    );
  }
  // What a build copy needs
  if (look.copies) {
    const { copy, link, install } = look.copies;
    const given = [...(copy.length ? [`is given ${and(copy.map(code))} (its ports changed to the copy’s own)`] : []), ...(link.length ? [`is linked to ${and(link.map(code))}`] : []), ...(install.length ? [`installs with ${and(install.map(code))}`] : [])];
    items.push({ id: 'copies', state: 'found', title: 'What a build copy needs', text: [given.length ? `Each build works in its own copy. It ${and(given)}.` : 'Each build works in its own copy, which needs nothing git does not keep.'], why: null });
  }
  // Main branch
  if (look.git) {
    const git = look.git;
    if (!git.repo || !git.branch) {
      items.push({ id: 'git', state: 'needs', title: 'Main branch', text: [git.repo ? 'No branch is checked out. Check one out, and Relay merges finished work into it.' : 'It is not in git. Relay builds each slice in a copy made with git: commit its files once, then add it again.'], why: null });
    } else {
      const changed = git.changed ? `${plural(git.changed, 'uncommitted change')}: Relay commits ${git.changed === 1 ? 'it' : 'them'} as changes made outside Relay before its first merge` : 'nothing uncommitted';
      const remote = git.remote ? (git.ahead ? ` ${plural(git.ahead, 'commit is', 'commits are')} not on ${code(git.remote)}${git.remoteUrl ? ` (${git.remoteUrl})` : ''} yet.` : ` It is up to date with ${code(git.remote)}${git.remoteUrl ? ` (${git.remoteUrl})` : ''}.`) : '';
      items.push({ id: 'git', state: 'found', title: 'Main branch', text: [`**${git.branch}**, with ${changed}.${remote} Finished work is merged into ${git.branch}; Relay pushes nothing.`], why: null });
    }
  }
  // Its plan, and its knowledge
  if (look.docs) {
    const plan = look.docs.plan;
    if (plan) {
      const n = plan.milestones.length;
      const what = `${plural(n, 'phase')}${plan.tasks ? ` and ${plural(plan.tasks, 'task')}` : ''}`;
      const left = plan.left.length ? ` ${and(plan.left.map((title) => `“${title}”`))} ${plan.left.length === 1 ? 'is' : 'are'} left out.` : '';
      items.push({ id: 'plan', state: 'found', title: 'Its plan', text: [view.plan === 'in' ? `Bring in ${code(plan.file)} as the roadmap? It has **${what}**: they become ${plural(n, 'milestone')}, none started; Lead plans each into slices when you ask.${left} The file stays as it is.` : `${code(plan.file)} is left out. The roadmap starts empty; Lead can bring it in later.`], why: null });
    } else {
      items.push({ id: 'plan', state: 'found', title: 'Its plan', text: ['It keeps no plan file. The roadmap starts empty: plan it with Lead.'], why: null });
    }
    const docs = look.docs.files;
    const top = docs.filter((file) => !file.startsWith('docs/'));
    const inDocs = docs.length - top.length;
    const topics = look.docs.topics;
    items.push({
      id: 'knowledge',
      state: 'found',
      title: 'Its knowledge',
      text: [docs.length ? `Built from ${plural(docs.length, 'doc')}: ${and([...top.map(code), ...(inDocs ? [`the ${inDocs} in ${code('docs/')}`] : [])])}, as ${plural(topics.length, 'topic')}: ${topics.map((topic) => topic.name).join(', ')}. In the background, after adding; kept in Relay, not in the folder.` : 'It has no docs to build knowledge from: topics are made as work is done.'],
      why: null,
    });
  }
  // Who works on it
  if (look.team) {
    const roles: [string, string][] = [['Lead', 'plans'], ['Coder', 'builds'], ['Reviewer', 'reviews']];
    const named = roles.flatMap(([name, does]) => ((one) => (one ? [`**${name}** ${does}, on ${[one.runner, one.model].filter(Boolean).join(' · ')}`] : []))(look.team?.find((agent) => agent.name === name)));
    items.push(look.team.length ? { id: 'team', state: 'found', title: 'Who works on it', text: [`Relay’s ${plural(look.team.length, 'agent')}.${named.length ? ` ${named.join('; ')}.` : ''}`], why: null } : { id: 'team', state: 'needs', title: 'Who works on it', text: ['Relay has no agents yet. Add one under Agents.'], why: null });
  }
  return items;
}

/** What was found, counted, for the top of the list: "6 found, 1 guessed, nothing needs you". */
export function countsSaid(items: FoundItem[]): string {
  const n = (state: FoundState) => items.filter((item) => item.state === state).length;
  const needs = n('needs');
  return [`${n('found')} found`, ...(n('guessed') ? [`${n('guessed')} guessed`] : []), needs ? `${needs} need${needs === 1 ? 's' : ''} you` : 'nothing needs you'].join(', ');
}

/** The name of each row of the look. */
export const LOOK_NAME: Record<LookRowId, string> = { run: 'How it runs', test: 'How it’s tested', git: 'Its git state', ci: 'CI', docs: 'Its docs and plans', tools: 'The AI tools on this Mac' };

/** What a row of the look found, in a line (or, while it is under way, what it is doing). */
export function lookLine(row: LookRow, look: Partial<Look>): string {
  if (row.state === 'now') {
    return row.id === 'docs' ? 'reading its docs and plans' : 'looking';
  }
  if (row.state !== 'done') {
    return '';
  }
  if (row.id === 'run') {
    const main = mainCompose(look);
    const targets = (look.make ?? []).map((target) => target.name).filter((name) => /^(dev|up|start|run|serve|stop|down|migrate)(-[\w]+)?$/.test(name)).slice(0, 4);
    const ports = [...new Set((main?.ports ?? []).map((one) => one.port))];
    const secrets = main?.secrets ?? [];
    const folders = [...new Set(secrets.map((file) => (file.includes('/') ? `${file.split('/')[0]}/` : file)))];
    const needs = [...(look.env ?? []), ...folders];
    const parts = [
      ...(main ? [`${code(main.file)} ${plural(main.services.length, 'service')}`] : []),
      ...(targets.length ? [`${code('Makefile')} ${targets.join(', ')}`] : []),
      ...(!main && !targets.length ? (look.scripts ?? []).filter((one) => /^(dev|start|serve)$/.test(one.name)).slice(0, 2).map((one) => `${code(`${one.part ? `${one.part}/` : ''}package.json`)} ${one.name}`) : []),
      ...(ports.length ? [`${ports.length === 1 ? 'port' : 'ports'} ${ports.join(', ')}`] : []),
      ...(needs.length ? [`needs ${and(needs.map(code))}${secrets.length ? ` (${plural(secrets.length, 'file')})` : ''}`] : []),
    ];
    return parts.join(' · ') || 'nothing that starts it: no compose file, Makefile target or package script';
  }
  if (row.id === 'test') {
    const test = look.test;
    const scripts = (look.scripts ?? []).filter((one) => one.name === 'test' && one.part).map((one) => `${code(`${one.part}/package.json`)} ${one.command.split(/\s+/)[0]}`);
    return [test?.command ? `${code(test.command)}${test.compose ? ' in containers' : ''}` : 'no test command', ...(test?.compose ? [code(test.compose)] : []), ...scripts.slice(0, 2)].join(' · ');
  }
  if (row.id === 'git') {
    const git = look.git;
    if (!git?.repo) {
      return 'not in git';
    }
    return [git.branch ?? 'no branch checked out', git.changed ? `${plural(git.changed, 'uncommitted change')}` : 'nothing uncommitted', ...(git.remote ? [git.ahead ? `${plural(git.ahead, 'commit')} not on ${git.remote}${git.remoteUrl ? ` (${git.remoteUrl})` : ''}` : `up to date with ${git.remote}`] : ['no remote'])].join(' · ');
  }
  if (row.id === 'ci') {
    return (look.ci ?? []).map((one) => `${code(one.file)}${one.name ? ` “${one.name}”` : ''}${one.runs.length ? `: ${one.runs.slice(0, 3).join(', ')}` : ''}`).join(' · ') || 'none';
  }
  if (row.id === 'docs') {
    const docs = look.docs;
    return [plural(docs?.files.length ?? 0, 'doc'), ...(docs?.plan ? [`plan: ${code(docs.plan.file)} (${plural(docs.plan.milestones.length, 'phase')})`] : [])].join(' · ');
  }
  const tools = look.tools ?? [];
  return [tools.length ? tools.join(', ') : 'no AI tool set up', plural(look.team?.length ?? 0, 'agent')].join(' · ');
}

/** A step's time: "3 s" once done in under a minute, else "1:07"; "0:52" while under way. */
export function stepTime(ms: number | null, running = false): string {
  if (ms === null) {
    return '';
  }
  const seconds = Math.max(0, Math.round(ms / 1000));
  return !running && seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** The clock at the top of a page under way: "0:24". */
export const clockSaid = (since: number, now: number): string => stepTime(Math.max(0, now - since), true);

export interface ProvingRow {
  step: BaselineStep;
  state: 'ahead' | 'now' | 'done' | 'bad';
  name: string;
  /** The command it runs, beside its name (as the Run page's steps say it: `shown`). */
  shown: string | null;
  time: string;
  /** What it did, or the latest line of its output. */
  sub: string | null;
  /** The latest line, as a line of output (monospaced, cut short). */
  line: string | null;
  /** Said under it while it is under way. */
  wait: string | null;
}

/** The steps of the check that a project can be built, as rows (step 4 and step 6 of adding). */
export function provingSteps(baseline: Baseline | null | undefined, now: number): ProvingRow[] {
  const steps = baseline?.steps ?? [];
  const recipe = baseline?.recipe;
  const of = (step: BaselineStep) => steps.find((one) => one.step === step);
  const given = [...(recipe?.copy ?? []).map((file) => `${code(file)} copied with the copy’s own ports`), ...(recipe?.link ?? []).map((entry) => `${code(entry)} linked`)].join(' · ') || 'nothing git does not keep';
  const rows: [BaselineStep, string, string | null][] = [
    ['copy', 'Make a fresh copy of main', null],
    ['give', 'Give it what it needs', null],
    ['install', 'Install', recipe?.install.length ? recipe.install.join(' && ') : null],
    ['test', 'Run its tests', recipe?.test ?? null],
  ];
  return rows.map(([step, name, shown]) => {
    const one = of(step);
    const state = one?.state ?? 'ahead';
    const running = state === 'now';
    const ms = running && one?.since ? now - one.since : (one?.ms ?? null);
    const sub = step === 'copy' ? (state === 'done' && baseline?.commit ? `at ${baseline.commit} · outside the project folder, which is not touched` : null) : step === 'give' ? (state === 'done' ? given : null) : step === 'install' && state === 'done' && !one?.line ? (shown ? 'installed' : 'nothing to install') : null;
    const line = step === 'install' || step === 'test' ? (one?.line ?? null) : null;
    const wait = running ? (step === 'test' ? 'its tests are running' : step === 'install' ? 'installing what it needs' : step === 'give' ? 'giving it its files' : 'making the copy') : null;
    return { step, state, name, shown, time: state === 'ahead' ? '' : stepTime(ms, running), sub, line, wait };
  });
}

/**
 * What to do next once a project is added (the owner's ruling, 2026-11-30): "Start the first slice" when its first
 * milestone already has slices, else "Plan with Lead" (that milestone into slices; with no milestone at all, a
 * roadmap). THE rule: the note that says what Relay did offers it, and its button does it.
 */
export function nextStepOf(milestones: { id: string; title: string; tag?: string; status?: string; slices: { specPath: string; title: string }[] }[]): { kind: 'slice'; label: string; hint: string; specPath: string } | { kind: 'plan'; label: string; hint: string; milestone: string | null; title: string | null } {
  const first = milestones.find((one) => one.id !== SIDE_REQUESTS.id && !/^(shipped|done)$/i.test(one.status ?? ''));
  if (first?.slices.length) {
    return { kind: 'slice', label: 'Start the first slice', hint: `Relay builds ${first.tag ? `${first.tag} ` : ''}${first.title}’s first slice, ${first.slices[0].title}.`, specPath: first.slices[0].specPath };
  }
  return first ? { kind: 'plan', label: 'Plan with Lead', hint: `Lead plans ${first.tag ? `${first.tag} ` : ''}${first.title} into slices you can build.`, milestone: first.id, title: first.title } : { kind: 'plan', label: 'Plan a roadmap with Lead', hint: '', milestone: null, title: null };
}

export interface DidLine {
  text: string;
  /** Still under way (a spinner), or done (a tick). */
  working: boolean;
}

/** The lines of the note "What Relay did", once a project is added and can be built. */
export function didLines(input: { name: string; baseline: Baseline | null | undefined; plan: 'in' | 'out'; planFile: string | null; brought: number | null; knowledge: { topics: string[]; done: number }; withoutTests: boolean }): DidLine[] {
  const { baseline } = input;
  const lines: DidLine[] = [{ text: `Added ${input.name}. Nothing was written in its folder.`, working: false }];
  if (baseline?.state === 'passed') {
    lines.push({ text: `It can be built: installs and its tests pass in ${tookSaid(baseline.tookMs ?? 0)}${baseline.recipe?.test ? ` (${code(baseline.recipe.test)}${baseline.commit ? `, on main at ${baseline.commit}` : ''})` : ''}.`, working: false });
  } else if (baseline?.state === 'no_tests') {
    lines.push({ text: input.withoutTests ? 'It can be built, without tests: its builds are merged with no tests run, until you give it a test command.' : `It can be built: it installs in ${tookSaid(baseline.tookMs ?? 0)}; it has no tests.`, working: false });
  }
  const { topics, done } = input.knowledge;
  if (topics.length) {
    lines.push(done < topics.length ? { text: `Knowledge is being built in the background: ${done} of ${plural(topics.length, 'topic')}.`, working: true } : { text: `Knowledge was built from its docs: ${plural(topics.length, 'topic')}.`, working: false });
  }
  if (input.planFile) {
    lines.push({ text: input.plan === 'in' && input.brought !== null ? `Plan brought in from ${code(input.planFile)}: ${plural(input.brought, 'milestone')}, none started.` : `Plan left out: ${code(input.planFile)} can be brought in later.`, working: false });
  }
  return lines;
}

/** Whether the adding screen is shown in place of the Project page: while Relay looks, waits on the owner, proves it (until they leave), or shows what failed. */
export function addingShown(view: Pick<AddingView, 'stage'> | null | undefined, left: boolean): boolean {
  return !!view && (view.stage === 'looking' || view.stage === 'found' || view.stage === 'failed' || (view.stage === 'proving' && !left));
}
