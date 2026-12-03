import * as fs from 'node:fs';
import * as path from 'node:path';
import { withCheckCommand } from '../runtime/checks/projectCheck';
import { recordsRoot } from '../runtime/records';
import type { Runtime } from '../runtime/Runtime';
import type { HostRequestName } from '../shared/contracts/webviewProtocol';
import type { RunRecipe } from '../shared/contracts/product';
import type { readSettings } from '../shared/settings';
import { dryRunSaid } from '../runtime/release/recipe';
import type { createPlan } from './PlanService';

type Plan = ReturnType<typeof createPlan>;
type Handler = (params: any) => Promise<unknown>;

/** What answering the plan's requests needs besides the plan itself, from wherever Relay runs. */
export interface PlanRequestDeps {
  runtime: Runtime;
  /** The project's main folder. */
  root(): string | undefined;
  /** Tells the screens the plan changed. */
  changed(): void;
  /** Clears cached project setup and tells the setup view when rules / test command change. */
  setupChanged?(): void;
  /** Saves a setting the owner chose on a screen. */
  writeSetting(key: 'tests.fullRunBudget' | 'review.effortFollowsSize' | 'release.byItself' | 'merge.pullRequests', value: string | number | boolean): Promise<void>;
  /** The settings as they are now, where the screens show a setting's value (Settings › Tests, Settings › Approvals). */
  settings?: Pick<ReturnType<typeof readSettings>, 'effortFollowsSize'> & Partial<Pick<ReturnType<typeof readSettings>, 'releaseByItself' | 'pullRequests'>>;
  /** The knowledge topics' names as the Knowledge screen shows them. */
  topicTitles(): Map<string, string>;
}

/**
 * The screens' plan and run requests (`host.plan.*`, `host.run.*`), answered the same way wherever Relay runs: the
 * VS Code extension (src/host/chatPanels.ts) and the app (src/app/engine). The contracts are in webviewProtocol.ts.
 */
export function planRequests(plan: Plan, deps: PlanRequestDeps) {
  const { runtime } = deps;
  return {
    'host.plan.get': async () => plan.get(),
    'host.plan.build': async ({ specPath }: { specPath: string }) => plan.build(specPath),
    'host.plan.reviewMilestone': async ({ id }: { id: string }) => ({ problem: await plan.reviewMilestone(id) }),
    'host.plan.refine': async ({ specPath }: { specPath: string }) => ({ problem: await plan.refine(specPath) }),
    'host.plan.buildReady': async ({ id }: { id: string }) => plan.buildReady(id),
    'host.plan.land': async ({ specPath }: { specPath: string }) => ({ problem: await plan.land(specPath) }),
    'host.plan.fixLanding': async ({ specPath }: { specPath: string }) => ({ problem: await plan.fixLanding(specPath) }),
    'host.run.get': async () => plan.runGet(),
    'host.run.start': async ({ target }: { target: string }) => ({ problem: await plan.runStart(target) }),
    'host.run.stop': async () => ({ problem: await plan.runStop() }),
    'host.run.open': async () => (await plan.runOpen(), {}),
    'host.run.log': async () => (await plan.runLog(), {}),
    'host.run.logText': async () => ({ log: await plan.runLogText() }),
    'host.run.setup': async () => ({ problem: await plan.runSetup() }),
    'host.run.fix': async () => ({ problem: await plan.runFix() }),
    'host.run.saveRecipe': async ({ recipe }: { recipe: RunRecipe }) => plan.runSaveRecipe(recipe),
    'host.run.restartNew': async () => ({ problem: await plan.runRestartNew() }),
    'host.run.services': async () => plan.runServices(),
    'host.run.serviceLog': async ({ name }: { name: string }) => ({ log: await plan.runServiceLog(name) }),
    'host.run.restart': async () => ({ problem: await plan.runRestart() }),
    'host.run.backup': async () => ({ problem: await plan.runBackup() }),
    'host.run.restore': async ({ id }: { id: string }) => plan.runRestore(id),
    'host.run.restartService': async ({ name }: { name: string }) => ({ problem: await plan.runRestartService(name) }),
    'host.plan.history': async ({ specPath }: { specPath: string }) => plan.history(specPath),
    'host.slice.steps': async ({ specPath }: { specPath: string }) => plan.steps(specPath),
    'host.file.history': async ({ path: file }: { path: string }) => plan.fileHistory(file),
    'host.plan.knowledge': async ({ specPath }: { specPath: string }) => {
      const root = deps.root();
      const given = root ? await runtime.request('slice.knowledge', { project: root, specPath }) : undefined;
      // (named as the Knowledge screen names it; one since removed keeps its own name and cannot be opened)
      const titles = deps.topicTitles();
      return given?.ok ? given.value.map((row) => ({ ...row, title: titles.get(row.topic) ?? row.topic, known: titles.has(row.topic) })) : [];
    },
    'host.plan.deleteSlice': async ({ specPath }: { specPath: string }) => ({ problem: await plan.deleteSlice(specPath) }),
    'host.plan.deleteMilestone': async ({ id }: { id: string }) => ({ problem: await plan.deleteMilestone(id) }),
    'host.plan.retry': async ({ specPath }: { specPath: string }) => ({ problem: await plan.retry(specPath) }),
    'host.plan.retryMilestone': async ({ id }: { id: string }) => ({ problem: await plan.retryMilestone(id) }),
    'host.plan.stop': async ({ specPath, ask }: { specPath: string; ask?: boolean }) => plan.stopSlice(specPath, ask),
    'host.plan.putBack': async ({ specPath }: { specPath: string }) => ({ problem: await plan.putBack(specPath) }),
    'host.plan.buildWhenReady': async ({ specPath }: { specPath: string }) => plan.buildWhenReady(specPath),
    'host.plan.unqueue': async ({ specPath }: { specPath: string }) => (plan.unqueue(specPath), {}),
    'host.plan.seen': async ({ specPath }: { specPath: string }) => (plan.seen(specPath), {}),
    'host.plan.revert': async ({ specPath, restore }: { specPath: string; restore: boolean }) => plan.revertDone(specPath, restore),
    'host.plan.changeDone': async ({ specPath, text }: { specPath: string; text: string }) => plan.changeDone(specPath, text),
    'host.slice.notes': async ({ specPath, text }: { specPath: string; text: string }) => plan.sliceNotes(specPath, text),
    'host.slice.changes': async ({ specPath }: { specPath: string }) => {
      const root = deps.root();
      const changes = root ? await runtime.request('slice.changes', { project: root, specPath }) : undefined;
      const go = plan.notesGo(specPath);
      return changes?.ok && changes.value ? { ...changes.value, notes: go ? { label: go.label, to: go.to } : null } : null;
    },
    'host.release.go': async ({ id }: { id: string }) => ({ problem: await plan.release(id) }),
    'host.release.notYet': async ({ id }: { id: string }) => ({ problem: await plan.releaseNotYet(id) }),
    'host.release.fix': async ({ id }: { id: string }) => ({ problem: await plan.releaseFix(id) }),
    // Settings › Approvals: release by itself, pull requests in place of merging, and how the project is released
    'host.release.settings': async () => {
      const root = deps.root();
      const recipe = root ? await runtime.request('release.recipe', { project: root }) : undefined;
      const saved = recipe?.ok ? recipe.value.saved : null;
      const suggestion = recipe?.ok ? recipe.value.suggestion : null;
      return {
        byItself: deps.settings?.releaseByItself?.() ?? false,
        pullRequests: deps.settings?.pullRequests?.() ?? false,
        recipe: !saved
          ? null
          : saved.recipe.kind === 'command'
            ? saved.recipe.command
            : saved.recipe.kind === 'tag'
              ? 'Tag and push'
              : saved.recipe.kind === 'registry'
                ? `Publish to ${saved.recipe.registry}/${saved.recipe.image}`
                : 'Not released',
        proved: saved ? dryRunSaid(saved.proved) : '',
        saved: saved?.recipe ?? null,
        suggestion: suggestion?.recipe ?? null,
      };
    },
    'host.release.set': async ({ byItself, pullRequests }: { byItself?: boolean; pullRequests?: boolean }) => {
      const root = deps.root();
      if (pullRequests === true) {
        // (it cannot be turned on while pull requests cannot be opened: said, with why)
        const cannot = root ? await runtime.request('pullRequests.cannot', { project: root }) : undefined;
        const problem = !root ? 'Open a project folder first.' : cannot?.ok ? cannot.value.problem : 'Relay could not check whether pull requests can be opened.';
        if (problem) {
          return { problem };
        }
      }
      if (byItself !== undefined) {
        await deps.writeSetting('release.byItself', byItself);
      }
      if (pullRequests !== undefined) {
        await deps.writeSetting('merge.pullRequests', pullRequests);
      }
      deps.changed();
      return { problem: null };
    },
    'host.plan.fixWithLead': async (target: { milestoneId?: string; specPath?: string }) => ({ problem: await plan.fixWithLead(target) }),
    // Settings › Tests (D.6, D.7): the full run against its budget, and whether effort follows the check's size
    'host.tests.get': async () => {
      const root = deps.root();
      const standing = root ? await runtime.request('tests.standing', { project: root }) : undefined;
      return { ...(standing?.ok ? standing.value : { last: null, budgetMinutes: 3, command: null, over: false }), effortFollowsSize: deps.settings?.effortFollowsSize() ?? true };
    },
    'host.tests.set': async ({ fullRunBudget, effortFollowsSize, command }: { fullRunBudget?: number; effortFollowsSize?: boolean; command?: string }) => {
      if (fullRunBudget !== undefined) {
        await deps.writeSetting('tests.fullRunBudget', fullRunBudget);
      }
      if (effortFollowsSize !== undefined) {
        await deps.writeSetting('review.effortFollowsSize', effortFollowsSize);
      }
      if (command !== undefined) {
        const root = deps.root();
        if (root) {
          const rules = path.join(recordsRoot(root), 'rules.md');
          fs.mkdirSync(path.dirname(rules), { recursive: true });
          fs.writeFileSync(rules, withCheckCommand(fs.existsSync(rules) ? fs.readFileSync(rules, 'utf8') : '', command.trim()));
          deps.setupChanged?.();
          if (runtime.newCore.on(root)) {
            void runtime.newCore.runBaseline(root).then(() => deps.changed(), () => deps.changed());
          }
        }
      }
      deps.changed();
      return {};
    },
    'host.plan.setUpTests': async ({ answer }: { answer: 'add' | 'not_now' }) => ({ problem: await plan.setUpTests(answer) }),
    'host.plan.baseline': async (asked: { do: 'run' | 'fix' }) => ({ problem: await plan.baseline(asked.do) }),
    'host.plan.replanWithLead': async ({ specPath }: { specPath: string }) => ({ problem: await plan.replanWithLead(specPath) }),
    'host.plan.settleFailure': async (target: { milestoneId?: string; specPath?: string; action: 'switch' | 'allow' }) => ({ problem: await plan.settleFailure(target) }),
    'host.plan.commitFirst': async () => ({ problem: await plan.commitFirst() }),
    'host.plan.setCheck': async () => ({ problem: await plan.setCheck() }),
    'host.plan.dismiss': async ({ specPath }: { specPath: string }) => (plan.dismiss(specPath), {}),
    'host.plan.tick': async ({ specPath, checked }: { specPath: string; checked: boolean }) => ({ problem: plan.tick(specPath, checked) }),
    'host.plan.milestone': async ({ id, title }: { id: string; title: string }) => ({ problem: await plan.planMilestone(id, title) }),
    'host.plan.roadmap': async () => ({ problem: await plan.planRoadmap() }),
    'host.plan.open': async ({ path: target }: { path: string }) => (await plan.open(target), {}),
    'host.plan.spec': async ({ path: target }: { path: string }) => ({ text: plan.spec(target) }),
  } satisfies Partial<Record<HostRequestName, Handler>>;
}
