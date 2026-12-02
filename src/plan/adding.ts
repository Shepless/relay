import * as fs from 'node:fs';
import * as path from 'node:path';
import { getAgentConfigs } from '../config/AgentConfig';
import { taskOf, topicsIn, upkeepFinished } from '../host/knowledgeUpkeep';
import { withCheckCommand } from '../runtime/checks/projectCheck';
import { NodeGitRunner, type GitRunner } from '../runtime/git/Git';
import { GUESS_FAILED, runRecipeProblem } from '../runtime/product/ProductRuns';
import { recordsRoot } from '../runtime/records';
import type { Runtime } from '../runtime/Runtime';
import { didLines, nextStepOf } from '../shared/adding';
import type { AddingAction, AddingView, Look } from '../shared/contracts/adding';
import { createArea } from '../team/Knowledge';
import { lookAt, runAsk, runFoundIn, runOf } from './look';
import type { createPlan, PlanEnv } from './PlanService';

/** Where what Relay found and the owner's choices are kept: the project's state, never its folder. */
const KEY = 'relay.adding';
/** The note Relay leaves in the project's chat once the project is added and can be built: "What Relay did". */
export const ADDED_NOTE = 'added';
/** A guessed start that failed at a time, once Lead was asked to correct it. */
const GUESS_ASKED = 'relay.adding.guessAsked';

export interface AddingParts {
  env: Pick<PlanEnv, 'root' | 'state' | 'leadAgent' | 'showText' | 'onDispose'>;
  runtime: Runtime;
  plan: Pick<ReturnType<typeof createPlan>, 'get' | 'saveMilestone' | 'baseline' | 'buildWhenReady' | 'planMilestone' | 'planRoadmap' | 'runSetup'>;
  /** Tells the screens that adding moved on. */
  tell(): void;
  /** The main process takes the project off Relay's list, with its data (Cancel: nothing was written in the folder). */
  removeProject(said: string): void;
  log?: { info(event: string, facts?: unknown): void; warn(event: string, facts?: unknown): void };
  /** Git, as the look asks it (read only). */
  git?: GitRunner;
  /** The AI tools set up and the team (from the agents' settings, by default). */
  tools?(): string[];
  team?(): Look['team'];
  /** Builds one topic of its knowledge from its docs, to its end (a chat of its own, closed after; replaced in tests). */
  buildTopic?(topic: Look['docs']['topics'][number]): Promise<void>;
}

/**
 * Adding an existing project to Relay (the owner, 2026-11-30, docs/design/mockups/add-project.html). The engine of a
 * project the owner has just picked begins here: Relay looks at the folder (read only), shows what it found for the
 * owner to check, and once they say "Add" it saves what they checked in its own records, brings in the plan's
 * milestones, starts the first build of its knowledge, and proves the project can be built (its baseline). Then it
 * says what it did, as a note in the project's chat, with the one next step; or, when the tests fail, what Lead
 * found in their output, with buttons that do what they say. Relay acts, then tells; nothing is written in the
 * project's folder.
 */
export function addingHost(parts: AddingParts) {
  const { env, runtime, plan } = parts;
  const root = () => env.root() as string;
  // (the store's clock: what a baseline's time is measured on)
  const now = () => runtime.now();
  const get = (): AddingView | null => env.state.get<AddingView>(KEY) ?? null;
  const put = (next: AddingView | null): void => {
    env.state.set(KEY, next);
    parts.tell();
  };
  const change = (patch: Partial<AddingView>): AddingView | null => {
    const was = get();
    if (!was) {
      return null;
    }
    const next = { ...was, ...patch };
    put(next);
    return next;
  };
  const tools = parts.tools ?? (() => Object.entries(getAgentConfigs()).filter(([, config]) => !config.definition).map(([name]) => name));
  const team = parts.team ?? (() => Object.values(getAgentConfigs()).flatMap((config) => (config.definition && !config.definition.variantOf ? [{ name: config.definition.name, runner: config.definition.agent, model: config.definition.model ?? null }] : [])));

  // ---- Step 2: the look ----------------------------------------------------------------------------

  /**
   * Validates an auto-discovered or Lead-guessed run recipe through the SAME `checkRecipe` rule that `add()` uses
   * via `saveRecipe`. An unreadable recipe (e.g. a compose file missing a host-only `env_file`) is downgraded to
   * `needs` instead of falsely marked `found` and blowing up when the owner clicks Add.
   */
  const validateDraft = async (draft: Look extends never ? never : NonNullable<AddingView['run']>): Promise<NonNullable<AddingView['run']>> => {
    if (draft.state === 'needs') {
      return draft;
    }
    const checked = await runtime.product.checkRecipe(root(), { start: draft.start, stop: draft.stop, ...(draft.url ? { url: draft.url } : {}) });
    if (checked.problem) {
      parts.log?.info('adding.run_rejected', { start: draft.start, problem: checked.problem });
      return { state: 'needs', start: '', stop: '', url: draft.url, why: null, by: 'files', changed: false };
    }
    return draft;
  };

  let looking: Promise<void> | undefined;
  /** Relay looks at the folder, row by row, then (only when its files do not settle how it starts) asks Lead. */
  const look = (): Promise<void> => {
    looking ??= (async () => {
      const found = await lookAt(root(), { git: parts.git ?? new NodeGitRunner(), tools, team, report: (rows, partial) => void change({ rows, look: partial }) });
      let run = await validateDraft(runOf(found));
      if (run.state === 'needs') {
        const reply = await runtime.askLead(root(), runAsk()).catch(() => undefined);
        const guessed = reply ? runFoundIn(reply, run.url) : undefined;
        run = guessed ? await validateDraft(guessed) : run;
      }
      if (get()?.stage === 'looking') {
        change({ look: found, run, stage: 'found', knowledge: { topics: found.docs.topics.map((topic) => topic.name), done: 0 } });
      }
      parts.log?.info('adding.looked', { run: run.state, plan: !!found.docs.plan, topics: found.docs.topics.length });
    })().finally(() => (looking = undefined));
    return looking;
  };

  /** The engine of a project the owner has just picked: adding begins (once). */
  const begin = async (): Promise<void> => {
    if (get()) {
      return resume();
    }
    put({ stage: 'looking', name: path.basename(root()), root: root(), startedAt: now(), addedAt: null, rows: [], look: {}, run: null, plan: 'in', brought: null, knowledge: { topics: [], done: 0 }, lead: null, withoutTests: false });
    await look();
  };

  /** After a restart: what was under way carries on (the look, the first build of its knowledge, the proving). */
  const resume = async (): Promise<void> => {
    const view = get();
    if (view?.stage === 'looking') {
      await look();
    } else if (view?.stage === 'found' && view.run && view.run.state !== 'needs' && view.run.by !== 'owner') {
      // Re-validate any persisted auto-discovered/guessed run recipe after restart so stale guesses never block Add
      const verified = await validateDraft(view.run);
      if (verified !== view.run) {
        change({ run: verified });
      }
    } else if (view && (view.stage === 'proving' || view.stage === 'done') && view.knowledge.done < view.knowledge.topics.length) {
      void buildKnowledge();
    }
    if (view?.stage === 'proving') {
      afterBaseline();
    }
  };

  // ---- Knowledge: its first build, in the background ----------------------------------------------

  let building: Promise<void> | undefined;
  const buildTopic =
    parts.buildTopic ??
    (async (topic: Look['docs']['topics'][number]) => {
      const area = topicsIn(root()).find((one) => one.name === topic.name);
      if (!area) {
        return;
      }
      const task = taskOf({ topic: area.name, title: area.title, kind: 'deep', why: 'it is new: Relay builds it from what the project’s own docs say', items: topic.files.map((file) => `Read ${file}, and keep what it says that an agent working on this project needs.`) }, area, root(), []);
      if (!task) {
        return;
      }
      const ended = new Promise<void>((resolve) => {
        const timer = setTimeout(() => (stop.dispose(), resolve()), 45 * 60_000);
        const stop = upkeepFinished.event(({ task: done }) => (done.topic === topic.name ? (clearTimeout(timer), stop.dispose(), resolve()) : undefined));
      });
      const started = await runtime.request('knowledge.upkeep', { cwd: root(), task });
      if (!started.ok) {
        return;
      }
      // (its chat is closed once it has ended, by the one rule for a knowledge check's chat: `Upkeep`, the owner's morning)
      await ended;
    });
  /** The first build of its knowledge, from its docs: each topic made in Relay's records, then built in a chat of its own, one after another. */
  const buildKnowledge = (): Promise<void> => {
    building ??= (async () => {
      const topics = get()?.look.docs?.topics ?? [];
      const dir = path.join(recordsRoot(root()), 'knowledge');
      for (const topic of topics) {
        if (!topicsIn(root()).some((one) => one.name === topic.name)) {
          createArea(dir, topic.title, `What the project's own docs say of ${topic.title.toLowerCase()}: ${topic.files.slice(0, 3).join(', ')}${topic.files.length > 3 ? ` and ${topic.files.length - 3} more` : ''}.`, 'project', root());
        }
      }
      for (const [index, topic] of topics.entries()) {
        if (index < (get()?.knowledge.done ?? 0)) {
          continue;
        }
        await buildTopic(topic).catch((error: unknown) => parts.log?.warn('adding.topic_failed', { message: error instanceof Error ? error.message : String(error) }));
        const view = change({ knowledge: { topics: topics.map((one) => one.name), done: index + 1 } });
        if (view) {
          sayDone(view);
        }
      }
    })().finally(() => (building = undefined));
    return building;
  };

  // ---- Steps 4 to 6: proving it, and what is said after -------------------------------------------

  /** The note of what Relay did: left once it can be built; its knowledge line brought up to date as topics are built. */
  const sayDone = (view: AddingView): void => {
    if (view.stage !== 'done') {
      return;
    }
    const lines = didLines({ name: view.name, baseline: runtime.newCore.baselineOf(root()), plan: view.plan, planFile: view.look.docs?.plan?.file ?? null, brought: view.brought, knowledge: view.knowledge, withoutTests: view.withoutTests });
    if (!runtime.projectChats.revise(root(), ADDED_NOTE, lines)) {
      const next = nextStepOf(plan.get().milestones);
      runtime.projectChats.post(root(), { id: ADDED_NOTE, text: '', head: 'What Relay did', lines, actions: [{ id: next.kind === 'slice' ? 'startFirst' : 'planLead', label: next.label }], hint: next.hint }, env.leadAgent());
    }
  };

  /** Lead reads the failing output first (read only), and says what it found in one plain sentence. */
  const leadReads = async (): Promise<void> => {
    const baseline = runtime.newCore.baselineOf(root());
    const reply = await runtime
      .askLead(
        root(),
        [
          'Relay is adding this project. It made a fresh copy of the project’s main branch, installed it, and ran its tests, before changing anything. It did not pass.',
          `${baseline?.missing.join(' ') ?? ''}\n\nThe end of the output:\n\`\`\`\n${(baseline?.tail ?? '').trim().slice(-3000)}\n\`\`\``,
          'Read it, and the files it names if you need to. Change nothing. Then reply with ONE plain sentence for the owner, who does not read code: what fails, why, and whether it is the project itself or this computer. Nothing else.',
        ].join('\n\n'),
      )
      .catch(() => undefined);
    const sentence = reply?.trim().split(/\n\s*\n/)[0]?.replace(/\s+/g, ' ').trim();
    if (sentence && get()?.stage === 'failed') {
      change({ lead: sentence.length > 600 ? `${sentence.slice(0, 597)}…` : sentence });
    }
  };

  /** The check started by "Add" or "Add it anyway, without tests", while it runs. */
  let checking: Promise<unknown> | undefined;
  const check = (run: Promise<unknown> | undefined): void => {
    if (!run) {
      return;
    }
    const mine: Promise<unknown> = run.catch(() => undefined).finally(() => {
      if (checking === mine) {
        checking = undefined;
        afterBaseline();
      }
    });
    checking = mine;
  };

  /** The baseline moved on: once one that began after "Add" has finished, adding is done, or has failed. */
  const afterBaseline = (): void => {
    // (a check this Relay started is waited for itself: what was said of the one before it is not taken for its end)
    if (checking) {
      return;
    }
    const view = get();
    const baseline = runtime.newCore.baselineOf(root());
    if (view?.stage !== 'proving' || !baseline || baseline.running || baseline.state === 'none' || (baseline.at ?? 0) < (view.addedAt ?? 0)) {
      return;
    }
    if (baseline.state === 'failed') {
      change({ stage: 'failed', lead: null });
      void leadReads();
      return;
    }
    const done = change({ stage: 'done' });
    if (done) {
      sayDone(done);
    }
  };

  /** Lead is asked to correct a start Relay guessed that failed on its first Run (once for each failed start). */
  const afterRun = (): void => {
    const run = runtime.product.view(root()).run;
    if (run?.state !== 'failed' || !run.reason?.startsWith(GUESS_FAILED) || env.state.get<number>(GUESS_ASKED) === run.startedAt) {
      return;
    }
    env.state.set(GUESS_ASKED, run.startedAt);
    void plan.runSetup();
  };

  const watch = (): (() => void) => {
    const stop = runtime.onChange((event) => {
      if (event.table === 'baselines') {
        afterBaseline();
      } else if (event.table === 'product_runs') {
        afterRun();
      }
    });
    env.onDispose(stop);
    return stop;
  };

  // ---- What the owner does -------------------------------------------------------------------------

  const act = async (action: AddingAction, input: { start?: string; stop?: string; url?: string; command?: string } = {}): Promise<{ problem: string | null; said?: string }> => {
    const view = get();
    if (!view) {
      return { problem: 'This project is already added.' };
    }
    const stage = view.stage;
    if (action === 'run-ok' || action === 'run-save' || action === 'test-save' || action === 'plan-in' || action === 'plan-out' || action === 'add') {
      if (stage !== 'found') {
        return { problem: stage === 'looking' ? 'Relay is still looking.' : 'It is added already.' };
      }
    }
    if (action === 'run-ok' && view.run) {
      change({ run: { ...view.run, state: 'found', by: 'owner', changed: false, why: null } });
    } else if (action === 'run-save') {
      // Validated through THE single checkRecipe rule; saved into run.json when the owner clicks Add
      const next = { start: (input.start ?? '').trim(), stop: (input.stop ?? '').trim(), url: (input.url ?? '').trim() };
      if (!next.start && !next.stop && !next.url) {
        change({ run: { state: 'needs', start: '', stop: '', url: '', why: null, by: 'files', changed: false } });
        return { problem: null };
      }
      const quick = runRecipeProblem(next);
      if (quick) {
        return { problem: quick };
      }
      const checked = await runtime.product.checkRecipe(root(), { start: next.start, stop: next.stop, ...(next.url ? { url: next.url } : {}) });
      if (checked.problem) {
        return { problem: checked.problem };
      }
      const changed = !view.run || next.start !== view.run.start || next.stop !== view.run.stop || next.url !== view.run.url;
      change({ run: { ...next, state: 'found', by: 'owner', changed: changed || !!view.run?.changed, why: null } });
    } else if (action === 'test-save') {
      const cmd = (input.command ?? '').trim();
      if (/[\r\n]/.test(cmd)) {
        return { problem: 'The test command must be one line.' };
      }
      const rules = path.join(recordsRoot(root()), 'rules.md');
      fs.mkdirSync(path.dirname(rules), { recursive: true });
      const effective = cmd || 'none';
      fs.writeFileSync(rules, withCheckCommand(fs.existsSync(rules) ? fs.readFileSync(rules, 'utf8') : '', effective));
      const prev = view.look.test ?? { command: null, from: 'rules' as const, compose: null, config: [] };
      change({ look: { ...view.look, test: { ...prev, command: /^none$/i.test(effective) ? null : effective, from: 'rules' } } });
    } else if (action === 'plan-in' || action === 'plan-out') {
      change({ plan: action === 'plan-in' ? 'in' : 'out' });
    } else if (action === 'add') {
      return add(view);
    } else if (action === 'cancel') {
      if (stage !== 'looking' && stage !== 'found' && stage !== 'failed') {
        return { problem: 'It is added already: remove it from the project menu instead.' };
      }
      runtime.newCore.addingDone(root(), false);
      const said = `${view.name} was taken off Relay’s list. Nothing in its folder changed.`;
      put(null);
      parts.removeProject(said);
      return { problem: null, said };
    } else if (action === 'retry' || action === 'fix-slice' || action === 'no-tests' || action === 'output') {
      if (stage !== 'failed') {
        return { problem: 'Its check is not failing.' };
      }
      if (action === 'output') {
        await env.showText(runtime.newCore.baselineOf(root())?.tail ?? 'It printed nothing.', 'log');
        return { problem: null };
      }
      if (action === 'retry') {
        change({ stage: 'proving', lead: null, addedAt: now() });
        check(runtime.newCore.runBaseline(root()));
        return { problem: null };
      }
      if (action === 'fix-slice') {
        // (the one slice let through while the baseline fails: `NewCore.exempt`, through the existing "Ask Lead to fix it")
        const problem = await plan.baseline('fix');
        if (problem) {
          return { problem };
        }
        change({ stage: 'ended' });
        return { problem: null, said: 'Lead plans one slice that fixes it. It is the only slice built until the tests pass.' };
      }
      // Without tests: the rules' `check-command: none`, the owner's own word that there is nothing to run
      const rules = path.join(recordsRoot(root()), 'rules.md');
      fs.mkdirSync(path.dirname(rules), { recursive: true });
      fs.writeFileSync(rules, withCheckCommand(fs.existsSync(rules) ? fs.readFileSync(rules, 'utf8') : '', 'none'));
      change({ stage: 'proving', withoutTests: true, lead: null, addedAt: now() });
      check(runtime.newCore.runBaseline(root()));
      return { problem: null, said: 'Its builds are merged with no tests run, until you give it a test command (Settings › Tests).' };
    }
    return { problem: null };
  };

  /** "Add <name>": what the owner checked is saved in Relay's records, and the project is proved buildable. */
  const add = async (view: AddingView): Promise<{ problem: string | null; said?: string }> => {
    const run = view.run;
    if (run && run.state !== 'needs') {
      // (through the one check and save of a recipe, the Run page's; a guess is marked as one, for its first Run to prove)
      const saved = await runtime.product.saveRecipe(root(), { start: run.start, stop: run.stop, ...(run.url ? { url: run.url } : {}) });
      if (saved.problem) {
        return { problem: saved.problem };
      }
      runtime.product.markGuessed(root(), run.state === 'guessed');
    }
    // The plan's milestones only (the owner's ruling): titles and goals, never a slice per task. Slicing is Lead's, when asked
    let brought: number | null = null;
    const file = view.look.docs?.plan;
    if (view.plan === 'in' && file) {
      const first = file.milestones.findIndex((one) => !one.done);
      brought = 0;
      for (const [index, milestone] of file.milestones.entries()) {
        const saved = await plan.saveMilestone({ title: milestone.title, ...(milestone.goal ? { purpose: milestone.goal } : {}), status: milestone.done ? 'shipped' : index === first ? 'active' : 'scoped' }, 'Relay');
        if (saved.problem) {
          parts.log?.warn('adding.milestone_not_saved', { problem: saved.problem });
        } else {
          brought += 1;
        }
      }
    }
    const added = change({ stage: 'proving', addedAt: now(), brought });
    parts.log?.info('adding.added', { run: run?.state ?? 'none', milestones: brought ?? 0 });
    void buildKnowledge();
    if (runtime.newCore.on(root())) {
      check(runtime.newCore.addingDone(root()));
    } else {
      runtime.newCore.addingDone(root(), false);
      // (a project the new core is off for has no check to wait on: it is added as it is)
      if (added) {
        sayDone(change({ stage: 'done' }) as AddingView);
      }
    }
    return { problem: null };
  };

  /** The note's one button: the next step, decided again now by the one rule (`nextStepOf`). */
  const next = async (): Promise<string | null> => {
    const step = nextStepOf(plan.get().milestones);
    if (step.kind === 'slice') {
      return (await plan.buildWhenReady(step.specPath)).problem;
    }
    return step.milestone ? plan.planMilestone(step.milestone, step.title ?? step.milestone) : plan.planRoadmap();
  };

  return { begin, resume, get, act, next, watch, afterBaseline, buildKnowledge };
}

/** The screens' requests for adding a project (`host.adding.get`, `host.adding.act`), answered by its host. */
export function addingRequests(host: Pick<ReturnType<typeof addingHost>, 'get' | 'act'>) {
  return {
    'host.adding.get': async () => host.get(),
    'host.adding.act': async ({ action, start, stop, url, command }: { action: AddingAction; start?: string; stop?: string; url?: string; command?: string }) => ((done) => ({ problem: done.problem, said: done.said ?? null }))(await host.act(action, { start, stop, url, command })),
  };
}
