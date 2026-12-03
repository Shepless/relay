import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { settings } from '../host/settings';
import { fixCopies, inspectProject, makeBranch, planDocument, suggestCheck } from '../host/projectSetup';
import { withCheckCommand } from '../runtime/checks/projectCheck';
import { recordsRoot } from '../runtime/records';
import { dryRunSaid, validateRegistryRecipe } from '../runtime/release/recipe';
import type { Runtime } from '../runtime/Runtime';
import { relativeInside } from '../shared/contracts/changes';
import { setupItemSchema, type SetupItem } from '../shared/contracts/projectSetup';
import type { Plan } from '../shared/contracts/plan';
import type { TopicEdit } from '../shared/contracts/knowledge';
import { keptSaid, notReadyNote, outsideSaid, putRightSaid, readySaid } from '../shared/core';
import type { NoteAction } from '../shared/notes';
import { milestoneProgress } from '../shared/needs';
import { SIDE_REQUESTS } from '../shared/contracts/slices';
import type { AgentSave, EditScope } from '../shared/contracts/team';
import type { HostRequestName, UpdateTopic } from '../shared/contracts/webviewProtocol';
import { agentDefinitionLayers, loadAgentDefinitions } from '../team/AgentDefinitions';
import { ADDED_NOTE, type addingHost } from './adding';
import type { healthHost } from './health';
import type { HostEnv } from './hostEnv';
import type { knowledgeHost } from './knowledge';
import { BASELINE_FIX, type createPlan } from './PlanService';
import type { subscriptionsHost } from './subscriptions';
import type { teamHost } from './team';

type Handler = (params: any) => Promise<unknown>;

export interface ScreenParts {
  env: HostEnv;
  runtime: Runtime;
  plan: ReturnType<typeof createPlan>;
  knowledge: ReturnType<typeof knowledgeHost>;
  team: ReturnType<typeof teamHost>;
  subs: ReturnType<typeof subscriptionsHost>;
  health: ReturnType<typeof healthHost>;
  /** Tells the screens that what they show under this topic changed. */
  tell(topic: UpdateTopic): void;
  /** Adding this project: the note "What Relay did" and its one button are its (src/plan/adding.ts). */
  adding?: Pick<ReturnType<typeof addingHost>, 'next'>;
}

/** The note that offers, once, to have a project's tests set up (D.8). */
const TESTS_NOTE = 'tests';
/** The note that asks how the project is released (docs/plans/relay-core.md, rule 7), once it has a milestone whose every slice is merged. */
const RELEASE_NOTE = 'release';
/** The note that says the project cannot be built yet (docs/plans/relay-core.md, rule 4): one for each thing found missing. */
const BASELINE_NOTE = 'baseline:';
/** The project-set-up things a note of `syncNotes` can be about: the first part of its id. */
const SETUP_IDS: readonly string[] = setupItemSchema.shape.id.options;

/** Global AI-subscription and agent-team handlers shared by both per-project engines and global-only server mode. */
export function globalScreenHandlers({
  env,
  subs,
  team,
}: {
  env: Pick<HostEnv, 'openToEdit'>;
  subs: ReturnType<typeof subscriptionsHost>;
  team: ReturnType<typeof teamHost>;
}) {
  return {
    'host.subs.get': async () => subs.get(),
    'host.subs.add': async () => ({ problem: await subs.add() }),
    'host.subs.update': async ({ name, version }: { name: string; version?: string }) => (void subs.update(name, version), {}),
    'host.subs.readModels': async ({ name }: { name?: string }) => (void subs.readModels(name), {}),
    'host.subs.remove': async ({ name }: { name: string }) => (await subs.remove(name), {}),
    'host.subs.edit': async () => (await subs.edit(), {}),
    'host.subs.signIn': async ({ name }: { name: string }) => (subs.signIn(name), {}),
    'host.team.get': async () => team.get(),
    'host.team.read': async ({ name, scope }: { name: string; scope: EditScope }) => team.read(name, scope),
    'host.team.save': async (save: AgentSave) => team.save(save),
    'host.team.remove': async ({ name, scope }: { name: string; scope: EditScope }) => team.remove(name, scope),
    'host.team.reset': async ({ name }: { name: string }) => team.reset(name),
    'host.team.openFile': async ({ name, scope }: { name: string; scope: EditScope }) => {
      const file = team.fileOf(name, scope);
      if (file) {
        // ("Edit the file": the one way into an agent's source)
        await env.openToEdit(file);
      }
      return {};
    },
  };
}

/**
 * Whether a note is one `syncNotes` owns, and so may settle: a set-up note, the tests, release and baseline notes.
 * Every other note (the "What Relay did" note of adding a project, a line said once) is settled by whoever posted it.
 */
export const syncOwns = (id: string): boolean => id === TESTS_NOTE || id === RELEASE_NOTE || id.startsWith(BASELINE_NOTE) || SETUP_IDS.includes(id.split(':')[0]);

/** What Relay did in the project folder by itself is said for this long after it happened, and not when it is found later than that. */
const SAID_FOR_MS = 2 * 24 * 60 * 60_000;
/** Buttons that ask the owner something first: cancelled, nothing was chosen. */
const ASKS_FIRST = new Set(['setCheck']);
/** What Relay did for a button, where how the project now stands does not say it. */
const DID: Record<string, string> = {
  setUpTests: 'Relay added "Set up tests for this project" to Side Requests.',
  roadmapFrom: 'Lead is making the roadmap in a chat of its own, under Earlier chats.',
  planRoadmap: 'Lead is planning the roadmap in a chat of its own, under Earlier chats.',
};

/** What the owner typed and sent in this project, kept for the message box's Up and Down. */
const SAID = 'relay.said';
const SETUP_HIDDEN = 'relay.setup.hidden';

/**
 * The screens' requests for knowledge, the team, the AI tools, Relay's health, git, project setup and the sent
 * messages, answered the same way wherever Relay runs: the VS Code extension (src/host/chatPanels.ts) and the app
 * (src/app/engine). What only a window can do (open a page, a tab, a file dialog) stays with each.
 */
export function screenRequests(parts: ScreenParts) {
  const { env, runtime, plan, knowledge, team, subs, health, tell } = parts;
  const root = () => env.root();

  // Project setup: what is left to set up, read at most every 20 seconds
  let setupOpen = false;
  let setupOpenedAt: number | null = null;
  let setupCache: { root: string; at: number; items: SetupItem[]; left: string; proved: string | undefined } | undefined;
  const setupOf = async (project: string): Promise<{ items: SetupItem[]; left: string }> => {
    // (the test command the new core proved: read afresh the moment it changes, as when a project is switched over)
    const proved = runtime.newCore.on(project) ? runtime.testCommandOf(project) : undefined;
    if (setupCache && setupCache.root === project && setupCache.proved === proved && Date.now() - setupCache.at < 20_000) {
      return setupCache;
    }
    // (only this project's own agent files: a problem in the shared ones is not this project's to set up)
    const own = path.join(recordsRoot(project), 'agents');
    const agentErrors = loadAgentDefinitions(agentDefinitionLayers([project])).errors.filter((error) => error.includes(own));
    const items = await inspectProject(project, { agentErrors, buildAtOnce: settings.buildAtOnce(), proved });
    setupCache = { root: project, at: Date.now(), items, left: items.filter((item) => item.state === 'todo').map((item) => item.id).join(','), proved };
    return setupCache;
  };

  /** Does one thing from the project's set-up (always the owner's click); a problem says why it did not happen. */
  const fix = async (id: string): Promise<string | null> => {
    const project = root();
    if (!project) {
      return 'Open a project folder first.';
    }
    let problem: string | null = null;
    if (id === 'useCheck') {
      const suggested = suggestCheck(project);
      const rules = path.join(recordsRoot(project), 'rules.md');
      if (suggested) {
        fs.mkdirSync(path.dirname(rules), { recursive: true });
        fs.writeFileSync(rules, withCheckCommand(fs.existsSync(rules) ? fs.readFileSync(rules, 'utf8') : '', suggested));
      }
    } else if (id === 'setCheck') {
      problem = await plan.setCheck();
    } else if (id === 'writeCopies') {
      await fixCopies(project);
    } else if (id === 'roadmapFrom') {
      const file = planDocument(project);
      problem = file ? await plan.planRoadmapFrom(file) : 'The plan document is no longer there.';
    } else if (id === 'planRoadmap') {
      problem = await plan.planRoadmap();
    } else if (id === 'setUpTests') {
      problem = await plan.setUpTests('add');
    } else if (id === 'scm') {
      await env.showGit();
    } else if (id === 'branch') {
      const name = await env.ask({ title: 'Make a branch', prompt: 'Relay adds finished work to this branch. Your uncommitted changes come along.', value: 'chore/relay-setup' });
      problem = !name?.trim() ? null : /^[\w./-]+$/.test(name.trim()) ? await makeBranch(project, name.trim()) : 'A branch name may have letters, numbers, / . - and _ only.';
    } else if (id === 'done') {
      setupOpen = false;
    }
    setupCache = undefined;
    tell('setup');
    return problem;
  };

  // Relay's notes (the owner, 2026-11-29): what is left to set up is a quiet note in the project's own chat, with its
  // buttons and "Not now", never a card or a count. Which notes there are is decided here, from the one reading of
  // the project's set-up; the engine keeps them (`ProjectChats`), each written once.
  /** What Relay would suggest now, by the id each note is kept under. */
  /**
   * How the project is released, as the owner settles it (from the note, or from Settings › Approvals): what Relay
   * found, a tag that is pushed, a command they type, or not at all. Saved with a dry run, and said. A typed command
   * that was cancelled says nothing, and nothing is saved.
   */
  const setRelease = async (
    project: string,
    action: string,
    registryInput?: { registry?: string; image?: string; dockerfile?: string },
  ): Promise<{ problem: string | null; said?: string }> => {
    const found = await runtime.request('release.recipe', { project });
    const suggestion = found.ok ? found.value.suggestion : null;
    let recipe: NonNullable<typeof suggestion>['recipe'] | undefined;
    let from = 'you said so';
    if (action === 'releaseFound' && suggestion) {
      recipe = suggestion.recipe;
      from = suggestion.why;
    } else if (action === 'releaseTag') {
      recipe = { kind: 'tag' };
    } else if (action === 'releaseNone') {
      recipe = { kind: 'none' };
    } else if (action === 'releaseRegistry') {
      const checked = validateRegistryRecipe(project, registryInput ?? {});
      if ('problem' in checked) {
        return { problem: checked.problem };
      }
      recipe = checked.recipe;
    } else if (action === 'releaseOther') {
      const typed = await env.ask({ title: `How is ${path.basename(project)} released?`, prompt: 'The command Relay runs in the project’s folder to release it, as you would type it in a terminal.', value: suggestion?.recipe.kind === 'command' ? suggestion.recipe.command : '' });
      if (!typed?.trim()) {
        return { problem: null };
      }
      recipe = { kind: 'command', command: typed.trim() };
    }
    if (!recipe) {
      return { problem: 'Relay does not know that way of releasing.' };
    }
    const saved = await runtime.request('release.saveRecipe', { project, recipe, from });
    if (!saved.ok) {
      return { problem: 'How it is released could not be saved.' };
    }
    tell('plan');
    const how =
      recipe.kind === 'command'
        ? `Relay releases it with \`${recipe.command}\`.`
        : recipe.kind === 'registry'
          ? `Relay tags the version and publishes \`${recipe.registry}/${recipe.image}\`.`
          : 'Relay releases it by tagging the version and pushing.';
    return { problem: null, said: recipe.kind === 'none' ? 'Relay will not offer to release this project. It can be changed in Settings, under Approvals.' : `${how} ${dryRunSaid(saved.value.proved)} Nothing was published.`.replace(/\s+/g, ' ') };
  };
  const suggested = async (project: string, currentPlan: Plan): Promise<Map<string, { text: string; actions: NoteAction[]; item: SetupItem['id'] }>> => {
    const { items } = await setupOf(project);
    const out = new Map<string, { text: string; actions: NoteAction[]; item: SetupItem['id'] }>();
    // How the project is released: asked once it has a milestone whose every slice is merged, and nobody has said
    const recipe = await runtime.request('release.recipe', { project });
    if (recipe.ok && !recipe.value.saved && currentPlan.milestones.some((milestone) => milestone.id !== SIDE_REQUESTS.id && milestone.slices.length > 0 && milestoneProgress(milestone).done === milestone.slices.length)) {
      const found = recipe.value.suggestion;
      const name = path.basename(project);
      const foundLabel = found
        ? found.recipe.kind === 'command'
          ? `Use \`${found.recipe.command}\``
          : found.recipe.kind === 'registry'
            ? `Publish to \`${found.recipe.registry}/${found.recipe.image}\``
            : 'Tag the version and push'
        : 'Tag the version and push';
      out.set(RELEASE_NOTE, {
        text: found ? `How is ${name} released? Relay looked: ${found.why}.` : `How is ${name} released? Relay found no release script and no version tags in it.`,
        actions: [
          ...(found ? [{ id: 'releaseFound', label: foundLabel }] : [{ id: 'releaseTag', label: 'Tag the version and push' }]),
          { id: 'releaseOther', label: 'Something else…' },
          { id: 'releaseNone', label: 'This project is not released' },
        ],
        item: 'release' as SetupItem['id'],
      });
    }
    // The project cannot be built yet (the new core's baseline failed): said once for each thing found missing, with
    // the two things that can be done about it. Not a card in "Needs you": nothing is asked, and Relay can have it fixed
    const core = currentPlan.core;
    const notReady = notReadyNote(core);
    if (notReady) {
      out.set(`${BASELINE_NOTE}${createHash('sha1').update((core?.need?.missing ?? []).join('\n')).digest('hex').slice(0, 8)}`, { text: notReady, actions: [{ id: 'baselineFix', label: 'Ask Lead to fix it' }, { id: 'baselineRun', label: 'Check again' }], item: 'baseline' as SetupItem['id'] });
    }
    for (const item of items.filter((candidate) => candidate.state === 'todo')) {
      // (how it is tested is not asked while Relay is moving the project to its new core: the check under way answers it)
      if (item.id === 'check' && runtime.newCore.switching(project)) {
        continue;
      }
      if (item.id === 'check' && !suggestCheck(project)) {
        // (no command, and none that looks like one: the project has no tests Relay can run. Offered once, with the
        // way to have them set up; "Not now" is never asked again)
        if (currentPlan.offerTests) {
          out.set(TESTS_NOTE, { text: 'Relay found no command that runs this project\'s tests. Until there are some, its slices are "not proven by tests" and each gets a reviewer. Relay can add a Side Request that sets them up.', actions: [{ id: 'setUpTests', label: 'Set up tests' }, { id: 'setCheck', label: 'Set the test command' }], item: 'check' });
        }
        continue;
      }
      // (agent files that cannot be read: a new set of them is a new suggestion)
      out.set(item.id === 'agents' ? `agents:${createHash('sha1').update(item.detail).digest('hex').slice(0, 8)}` : item.id, { text: item.detail, actions: item.actions, item: item.id });
    }
    return out;
  };
  /** How the thing a note was about stands now, in a sentence: said when the owner chose a button, and when it went away by itself. */
  const standsNow = async (project: string, item: SetupItem['id'], currentCore?: Plan['core']): Promise<string | undefined> => {
    if ((item as string) === 'baseline') {
      const ready = readySaid(currentCore ?? runtime.newCore.view(project), Date.now());
      return ready?.state === 'ready' ? `${ready.text}.` : undefined;
    }
    const now = (await setupOf(project)).items.find((candidate) => candidate.id === item);
    return now && now.state !== 'todo' ? now.detail : undefined;
  };
  const itemOfNote = (id: string): SetupItem['id'] => (id === TESTS_NOTE ? 'check' : (id.split(':')[0] as SetupItem['id']));
  /**
   * What Relay did in the project folder by itself, said afterwards as notes with no buttons (rule 1: it acts, then
   * tells): what was changed there outside Relay and committed, once for each such commit, and when the folder had
   * to be put right (another branch checked out, a merge left half way). Oldest first, as they happened.
   */
  const sayFolder = (project: string, currentCore: Plan['core']): void => {
    const since = Date.now() - SAID_FOR_MS;
    const said: { id: string; at: number; text: string }[] = (currentCore?.outside ?? []).map((change) => ({ id: `outside:${change.commit ?? change.at}`, at: change.at, text: outsideSaid(change) }));
    let folder = project;
    try {
      folder = fs.realpathSync(project);
    } catch {
      // (the folder is gone: nothing was done in it)
    }
    if (runtime.newCore.on(project)) {
      said.push(...runtime.git.list(folder, 200).filter((action) => action.kind === 'folder_put_right').slice(0, 5).map((action) => ({ id: `putright:${action.id}`, at: action.at, text: putRightSaid(action) })));
    }
    // (and, for any project, when its old .relay folder went and held something the records did not)
    said.push(...runtime.git.list(folder, 200).filter((action) => action.kind === 'relay_folder_kept').slice(0, 5).map((action) => ({ id: `kept:${action.id}`, at: action.at, text: keptSaid(action) })));
    for (const note of said.filter((candidate) => candidate.at >= since).sort((a, b) => a.at - b.at)) {
      if (runtime.projectChats.post(project, { id: note.id, text: note.text, actions: [] }, env.leadAgent())) {
        runtime.projectChats.settle(project, note.id, { state: 'done' });
      }
    }
  };
  let syncing: Promise<void> = Promise.resolve();
  /**
   * Brings Relay's notes in the project's chat up to date: each new suggestion is left once; a waiting note whose
   * reason went away by itself says so and closes. One at a time.
   */
  const syncNotes = (): Promise<void> => {
    const next = syncing.then(async () => {
      const project = root();
      if (!project || runtime.newCore.adding(project)) {
        return;
      }
      // (a plan kept in Relay's store: a page of it somebody changed by hand is written again from the store, and said)
      plan.checkPlanPages();
      const currentPlan = plan.get();
      const wanted = await suggested(project, currentPlan);
      sayFolder(project, currentPlan.core);
      for (const [id, note] of wanted) {
        runtime.projectChats.post(project, { id, text: note.text, actions: note.actions }, env.leadAgent());
      }
      // (only its own: a note another part of Relay posted is that part's to settle)
      for (const note of runtime.projectChats.notes(project).filter((candidate) => candidate.state === 'open' && syncOwns(candidate.id) && !wanted.has(candidate.id))) {
        runtime.projectChats.settle(project, note.id, { state: 'gone', did: await standsNow(project, itemOfNote(note.id), currentPlan.core) });
      }
    });
    syncing = next.catch(() => undefined);
    return next;
  };

  const handlers = {
    /** The project's own chat with the agent in charge, made when there is none yet. */
    'host.project.chat': async () => {
      const project = root();
      const chat = project ? await runtime.request('project.chat', { cwd: project, ...(env.leadAgent() ? { agentName: env.leadAgent() } : {}) }) : undefined;
      return { sessionId: chat?.ok ? chat.value.id : null, agent: chat?.ok ? chat.value.agentName : null, problem: chat && !chat.ok ? (chat.error.issues[0] ?? 'The chat could not be made.') : null };
    },
    /** The owner pressed a button of one of Relay's notes: one of its own (it is done, and the note says what Relay did), or "Not now". */
    'host.note.act': async ({ id, action }: { id: string; action: string }) => {
      const project = root();
      const note = project ? runtime.projectChats.notes(project).find((candidate) => candidate.id === id && candidate.state === 'open') : undefined;
      if (!project || !note) {
        return { problem: 'That note is no longer waiting.' };
      }
      if (action === 'not_now') {
        // (the one-time offer to have tests set up remembers it as it always did: never offered again)
        if (id === TESTS_NOTE) {
          await plan.setUpTests('not_now');
        }
        runtime.projectChats.settle(project, id, { state: 'not_now' });
        return { problem: null };
      }
      const chosen = note.actions.find((candidate) => candidate.id === action);
      if (!chosen) {
        return { problem: 'That note has no such button.' };
      }
      // (the note of what Relay did when the project was added: its one button is the next step, decided again now)
      if (id === ADDED_NOTE && parts.adding) {
        const problem = await parts.adding.next();
        if (!problem) {
          runtime.projectChats.settle(project, id, { state: 'done', chose: chosen.label });
        }
        return { problem };
      }
      // (how the project is released: saved with a dry run, which is what the note then says)
      if (id === RELEASE_NOTE) {
        const set = await setRelease(project, action);
        if (set.problem || !set.said) {
          return { problem: set.problem };
        }
        runtime.projectChats.settle(project, id, { state: 'done', chose: chosen.label.replace(/`/g, ''), did: set.said });
        return { problem: null };
      }
      // (the project cannot be built yet. "Check again" leaves the note waiting: it closes by itself once the project
      // can be built, and stays while the same thing is missing. "Ask Lead to fix it" is the slice that puts it right)
      if (id.startsWith(BASELINE_NOTE)) {
        const problem = await plan.baseline(action === 'baselineRun' ? 'run' : 'fix');
        if (!problem && action === 'baselineFix') {
          runtime.projectChats.settle(project, id, { state: 'done', chose: chosen.label, did: `Relay added "${BASELINE_FIX}" to Side Requests, and it is built first: it is the one slice that may build until the project can be.` });
        }
        return { problem };
      }
      const problem = await fix(action);
      const stands = await standsNow(project, itemOfNote(id));
      // (a button that asks first, the test command say, and was cancelled: nothing was chosen, and the note waits)
      if (problem || (!stands && ASKS_FIRST.has(action))) {
        return { problem };
      }
      runtime.projectChats.settle(project, id, { state: 'done', chose: chosen.label, did: stands ?? DID[action] });
      return { problem: null };
    },
    // (the same choice, from Settings › Approvals: a note about it that still waits closes by itself)
    'host.release.recipe': async ({ action, registry, image, dockerfile }: { action: string; registry?: string; image?: string; dockerfile?: string }) => {
      const project = root();
      const set = project ? await setRelease(project, action, { registry, image, dockerfile }) : { problem: 'Open a project folder first.' };
      await syncNotes().catch(() => undefined);
      return { problem: set.problem, said: ('said' in set ? set.said : undefined) ?? null };
    },
    'host.knowledge.get': async () => knowledge.get(),
    'host.knowledge.read': async ({ name }: { name: string }) => knowledge.read(name),
    'host.knowledge.save': async ({ name, settings: chosen }: { name: string; settings: TopicEdit['settings'] }) => knowledge.save(name, chosen),
    'host.knowledge.links': async ({ name, rel, hrefs }: { name: string; rel: string; hrefs: string[] }) => ({ links: knowledge.links(name, rel, hrefs) }),
    'host.knowledge.openFile': async ({ name, rel }: { name: string; rel: string }) => (await knowledge.openFile(name, rel), {}),
    'host.knowledge.addFile': async ({ name }: { name: string }) => ({ problem: await knowledge.addFile(name) }),
    'host.knowledge.remove': async ({ name }: { name: string }) => ({ removed: await knowledge.remove(name) }),
    'host.knowledge.check': async () => (void knowledge.check(), {}),
    'host.knowledge.refresh': async ({ name, kind }: { name: string; kind: 'quick' | 'deep' }) => knowledge.refresh(name, kind),
    'host.knowledge.settings': async () => (await knowledge.settings(), {}),
    'host.knowledge.create': async () => ({ name: await knowledge.create() }),
    'host.knowledge.everyone': async ({ name, on }: { name: string; on: boolean }) => (knowledge.everyone(name, on), {}),
    'host.knowledge.open': async ({ name }: { name: string }) => (await knowledge.open(name), {}),
    ...globalScreenHandlers({ env, subs, team }),
    'host.health.get': async () => health.get(),
    'host.health.look': async () => health.look(),
    'host.health.copy': async () => (await health.copy(), {}),
    'host.health.clear': async () => (health.clear(), {}),
    'host.git.get': async () => {
      const cwd = root();
      const view = cwd ? await runtime.request('git.view', { cwd }) : undefined;
      return view?.ok ? view.value : { repoRoot: null, branch: null, leftovers: [], actions: [] };
    },
    'host.git.commit': async ({ hash }: { hash: string }) => {
      const cwd = root();
      const detail = cwd ? await runtime.request('git.commit', { cwd, hash }) : undefined;
      return detail?.ok ? detail.value : undefined;
    },
    'host.git.graph': async () => {
      const cwd = root();
      const graph = cwd ? await runtime.request('git.graph', { cwd }) : undefined;
      return graph?.ok ? graph.value : [];
    },
    'host.git.preview': async () => {
      const cwd = root();
      const previews = cwd ? await runtime.request('git.preview', { cwd }) : undefined;
      return previews?.ok ? previews.value : [];
    },
    'host.git.job': async ({ runId }: { runId: string }) => {
      const job = await runtime.request('git.job', { runId });
      return job.ok && job.value ? { ...job.value, core: runtime.newCore.on(root()) } : null;
    },
    'host.git.showOverlap': async ({ worktreeId, path: file }: { worktreeId: string; path: string }) => {
      const copies = await runtime.request('worktrees.list', {});
      const copy = copies.ok ? copies.value.find((candidate) => candidate.id === worktreeId) : undefined;
      if (!copy || copy.state !== 'ready') {
        return { problem: 'That job\'s copy is gone.' };
      }
      const inside = relativeInside(copy.path, file);
      if (!inside) {
        return { problem: 'That path is outside the job\'s copy.' };
      }
      // (the job's version on the left, yours on the right: yours is the one you edit)
      await env.showDiff(path.join(copy.path, inside), path.join(copy.repoRoot, inside), `${path.basename(inside)}: the job's ↔ yours`);
      return { problem: null };
    },
    'host.git.drop': async ({ stash }: { stash: string }) => {
      const cwd = root();
      if (!cwd) {
        return { problem: 'Open a project folder first.' };
      }
      if (!(await env.confirm({ message: `Drop the changes Relay put aside as ${stash}?`, detail: 'They cannot be got back.', action: 'Drop' }))) {
        return { problem: null };
      }
      const dropped = await runtime.request('git.drop', { cwd, stash });
      return { problem: dropped.ok ? dropped.value.problem : (dropped.error.issues[0] ?? 'It could not be dropped.') };
    },
    'host.git.compare': async ({ stash }: { stash: string }) => {
      const cwd = root();
      const read = cwd ? await runtime.request('git.patch', { cwd, stash }) : undefined;
      if (!read?.ok || read.value.patch === null) {
        return { problem: 'That stash is gone, or it is not one Relay made.' };
      }
      await env.showText(read.value.patch, 'diff');
      return { problem: null };
    },
    'host.git.removeCopy': async ({ worktreeId }: { worktreeId: string }) => {
      const removed = await runtime.request('worktree.remove', { worktreeId });
      if (removed.ok) {
        return { problem: null };
      }
      // (it still holds work that was never added: thrown away only once the user says so)
      if (!(await env.confirm({ message: 'This copy still holds work that was never added to your project. Throw it away?', detail: 'Its branch and folder are removed. This cannot be undone.', action: 'Throw away' }))) {
        return { problem: null };
      }
      const discarded = await runtime.request('worktree.remove', { worktreeId, discard: true });
      return { problem: discarded.ok ? null : (discarded.error.issues[0] ?? 'It could not be removed.') };
    },
    'host.said.get': async () => ({ messages: env.state.get<string[]>(SAID) ?? [] }),
    'host.said.add': async ({ text }: { text: string }) => {
      const said = env.state.get<string[]>(SAID) ?? [];
      // (the same message twice in a row is one; the last 200 are kept)
      if (said.at(-1) !== text) {
        env.state.set(SAID, [...said, text.slice(0, 20_000)].slice(-200));
      }
      return {};
    },
    'host.setup.get': async () => {
      const project = root() ?? null;
      if (!project) {
        return { root: project, items: [], open: setupOpen, openedAt: setupOpenedAt, hidden: false };
      }
      const { items, left } = await setupOf(project);
      return { root: project, items, open: setupOpen, openedAt: setupOpenedAt, hidden: !!left && env.state.get<string>(SETUP_HIDDEN) === left };
    },
    'host.setup.fix': async ({ id }: { id: string }) => {
      const problem = await fix(id);
      // (set from Settings: a note about the same thing closes by itself)
      void syncNotes().catch(() => undefined);
      return { problem };
    },
    'host.setup.hide': async () => {
      const project = root();
      // (the same reading the card was shown from, so "Not now" matches it)
      const left = project ? (await setupOf(project)).left : '';
      setupOpen = false;
      env.state.set(SETUP_HIDDEN, left);
      tell('setup');
      return {};
    },
    'host.folders': async () => ({ folders: env.folders().map((folder) => ({ name: path.basename(folder), path: folder })) }),
  } satisfies Partial<Record<HostRequestName, Handler>>;

  return {
    handlers,
    syncNotes,
    /**
     * Keeps Relay's notes up to date for as long as Relay runs: a moment after the start, then every half minute (what
     * a project needs changes with no word to Relay: a `.env` written, packages installed).
     */
    watchNotes(): void {
      const look = () => void syncNotes().catch(() => undefined);
      const first = setTimeout(look, 4000);
      const timer = setInterval(look, 30_000);
      first.unref();
      timer.unref();
      env.onDispose(() => (clearTimeout(first), clearInterval(timer)));
    },
    /** Clears cached project setup so the next read re-inspects the project. */
    invalidateSetup(): void {
      setupCache = undefined;
    },
    /** Opens the project setup card (asked for from a command or a link). */
    openSetup(): void {
      setupOpen = true;
      setupOpenedAt = Date.now();
      setupCache = undefined;
      tell('setup');
    },
  };
}
