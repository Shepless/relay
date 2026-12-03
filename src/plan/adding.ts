import * as path from 'node:path';
import { NodeGitRunner, type GitRunner } from '../runtime/git/Git';
import type { Runtime } from '../runtime/Runtime';
import { nextStepOf } from '../shared/adding';
import type { AddingAction, AddingView, Look } from '../shared/contracts/adding';
import { gitOf } from './look';
import type { createPlan, PlanEnv } from './PlanService';

/** Where adding state is kept: the project's state, never its folder. */
const KEY = 'relay.adding';
/** Legacy note ID preserved for backwards-compatible note ownership checks (`screenRequests.ts`). */
export const ADDED_NOTE = 'added';

export interface AddingParts {
  env: Pick<PlanEnv, 'root' | 'state' | 'leadAgent' | 'showText' | 'onDispose'>;
  runtime: Runtime;
  plan: Pick<ReturnType<typeof createPlan>, 'get' | 'saveMilestone' | 'baseline' | 'buildWhenReady' | 'planMilestone' | 'planRoadmap' | 'runSetup'>;
  /** Tells the screens that adding moved on. */
  tell(): void;
  /** The main process takes an unconfirmed project off Relay's list (only permitted BEFORE the owner confirms Add). */
  removeProject(said: string): void;
  log?: { info(event: string, facts?: unknown): void; warn(event: string, facts?: unknown): void };
  /** Git, read only (`GIT_OPTIONAL_LOCKS=0`). */
  git?: GitRunner;
  /** Optional legacy hooks kept for signature compatibility with tests. */
  tools?(): string[];
  team?(): Look['team'];
  buildTopic?(topic: Look['docs']['topics'][number]): Promise<void>;
}

/**
 * The serial onboarding prompt sent straight to Lead's project chat once the owner confirms Add.
 * Strictly serial (1 -> 2 -> 3): Lead finishes and saves each step before moving to the next,
 * so the owner can watch, steer, or skip at any point right inside the conversation.
 */
export function onboardingPrompt(view: Pick<AddingView, 'name' | 'root'>): string {
  return [
    `I just added **${view.name}** (\`${view.root}\`) to Relay.`,
    'Please onboard this project **strictly one step at a time, in serial order** — finish and save each step before starting the next. Do NOT run these steps in parallel, and do NOT spawn background helpers until the previous step is complete. Use your built-in file reader (`read_file`) to inspect files (avoid `node -e`, `python`, or mutating shell commands) and Relay’s tools to save each step:',
    '1. **How to run the project:** Inspect the repo (package.json, Makefile, Docker/compose files, README, etc.) to learn how the app starts, stops, and previews. Save the run setup using `run_recipe_save` (or briefly note if this is a CLI/library/desktop app with no dev server). If anything is genuinely unclear, ask me once before moving on.',
    '2. **How to test the project (and verify tests pass):** Inspect the test scripts, configs, and CI to pick the right install and test command, then save and verify it using `build_recipe_save` (which runs the baseline check). If tests fail or take too long, summarize what failed right here and ask me whether to fix it as a first slice, adjust the test command, or skip tests for now — do not start Step 3 until Step 2 is settled.',
    '3. **Project knowledge:** Read the project’s key docs (README, docs/, architecture and conventions) and save focused, concise knowledge topics one at a time using `topic_save` and `topic_write` so the team has what it needs.',
    'Give a brief 1–2 line update as you finish each step, then wrap up with a short summary so we are ready to plan or build.',
  ].join('\n\n');
}

/**
 * Adding a project to Relay — fast, instant 1-card confirm -> serial onboarding in Lead's project chat:
 *
 * 1. `begin()` runs a pure read-only git check (<100ms, zero LLM calls) and immediately opens the 1-card confirm screen (`found`).
 * 2. Clicking `Cancel` BEFORE confirming removes the unconfirmed project (nothing started, nothing written in its folder).
 * 3. Clicking `Add <name>` immediately marks adding `ended` (so the Project page opens and is NEVER hijacked back to Adding),
 *    clears `NewCore`'s adding gate without launching a parallel background baseline, and sends `onboardingPrompt` directly
 *    into Lead's project chat so Lead learns how to run, how to test (+ runs tests), and builds knowledge strictly in serial order.
 */
export function addingHost(parts: AddingParts) {
  const { env, runtime, plan } = parts;
  const root = () => env.root() as string;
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

  let looking: Promise<void> | undefined;
  /** Instant read-only git summary (~30ms, zero LLM calls, zero file writes). */
  const look = (): Promise<void> => {
    looking ??= (async () => {
      const git = await gitOf(parts.git ?? new NodeGitRunner(), root()).catch(() => ({
        repo: false,
        branch: null,
        changed: 0,
        remote: null,
        remoteUrl: null,
        ahead: null,
        behind: null,
      }));
      if (get()?.stage === 'looking') {
        change({ look: { git }, stage: 'found' });
      }
      parts.log?.info('adding.looked', { repo: git.repo, branch: git.branch, changed: git.changed });
    })().finally(() => (looking = undefined));
    return looking;
  };

  /** Begins the instant 1-card setup for a newly picked/cloned project. */
  const begin = async (): Promise<void> => {
    if (get()) {
      return resume();
    }
    put({
      stage: 'looking',
      name: path.basename(root()),
      root: root(),
      startedAt: now(),
      addedAt: null,
      rows: [],
      look: {},
      run: null,
      plan: 'out',
      brought: null,
      knowledge: { topics: [], done: 0 },
      lead: null,
      withoutTests: false,
    });
    await look();
  };

  /** After a restart: finish an interrupted fast git check, or clear any legacy proving/failed trap to `ended`. */
  const resume = async (): Promise<void> => {
    const view = get();
    if (!view) {
      return;
    }
    if (view.stage === 'looking') {
      await look();
    } else if (view.stage === 'proving' || view.stage === 'failed' || view.stage === 'done') {
      // Never trap an already-added project on a legacy onboarding/failure screen after upgrade or restart.
      change({ stage: 'ended' });
    }
  };

  /** No-op watcher kept for engine lifecycle compatibility (onboarding never hijacks the Project page after Add). */
  const watch = (): (() => void) => () => undefined;

  /** Starts Lead's serial onboarding turn directly in the project's Lead chat (non-fatal if no AI tool is ready yet). */
  const startLeadOnboarding = async (view: AddingView): Promise<void> => {
    const project = root();
    const agentName = env.leadAgent();
    const opened = await runtime.request('project.chat', { cwd: project, ...(agentName ? { agentName } : {}) });
    if (!opened.ok) {
      parts.log?.warn('adding.chat_open_failed', { issues: opened.error.issues });
      return;
    }
    const sent = await runtime.request('session.send', { sessionId: opened.value.id, text: onboardingPrompt(view) });
    if (!sent.ok) {
      parts.log?.warn('adding.chat_send_failed', { issues: sent.error.issues });
    }
  };

  /** Confirms Add: closes onboarding immediately, opens Lead's project chat, and kicks off serial onboarding (1 -> 2 -> 3). */
  const add = async (view: AddingView): Promise<{ problem: string | null; said?: string }> => {
    // Clear NewCore's adding gate WITHOUT launching a surprise parallel background baseline:
    // Lead will learn how to test the project and run/verify tests in Step 2 of serial onboarding.
    runtime.newCore.addingDone(root(), false);
    const ended = change({ stage: 'ended', addedAt: now() }) ?? { ...view, stage: 'ended' as const, addedAt: now() };
    parts.log?.info('adding.added', { name: view.name, root: view.root });
    void startLeadOnboarding(ended).catch((error: unknown) =>
      parts.log?.warn('adding.lead_start_failed', { message: error instanceof Error ? error.message : String(error) }),
    );
    return { problem: null };
  };

  const act = async (action: AddingAction, _input: { start?: string; stop?: string; url?: string; command?: string } = {}): Promise<{ problem: string | null; said?: string }> => {
    const view = get();
    if (!view) {
      return { problem: 'This project is already added.' };
    }
    const stage = view.stage;
    if (action === 'add') {
      if (stage !== 'found') {
        return { problem: stage === 'looking' ? 'Relay is still checking the folder.' : 'This project is already added.' };
      }
      return add(view);
    }
    if (action === 'cancel') {
      // Strictly pre-confirm ONLY: once a project has been added, Cancel can NEVER delete or remove it.
      if (stage !== 'looking' && stage !== 'found') {
        return { problem: 'This project is already added: remove it from the project menu instead.' };
      }
      runtime.newCore.addingDone(root(), false);
      const said = `${view.name} was not added. Nothing in its folder changed.`;
      put(null);
      parts.removeProject(said);
      return { problem: null, said };
    }
    return { problem: 'This project is already added.' };
  };

  /** Legacy helper for "What Relay did" note's next-step button (kept for existing projects). */
  const next = async (): Promise<string | null> => {
    const step = nextStepOf(plan.get().milestones);
    if (step.kind === 'slice') {
      return (await plan.buildWhenReady(step.specPath)).problem;
    }
    return step.milestone ? plan.planMilestone(step.milestone, step.title ?? step.milestone) : plan.planRoadmap();
  };

  return { begin, resume, get, act, next, watch };
}

/** The screens' requests for adding a project (`host.adding.get`, `host.adding.act`), answered by its host. */
export function addingRequests(host: Pick<ReturnType<typeof addingHost>, 'get' | 'act'>) {
  return {
    'host.adding.get': async () => host.get(),
    'host.adding.act': async ({ action, start, stop, url, command }: { action: AddingAction; start?: string; stop?: string; url?: string; command?: string }) =>
      ((done) => ({ problem: done.problem, said: done.said ?? null }))(await host.act(action, { start, stop, url, command })),
  };
}
