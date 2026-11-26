import * as fs from 'node:fs';
import * as path from 'node:path';
import { settings } from '../host/settings';
import { fixCopies, inspectProject, makeBranch, planDocument, suggestCheck } from '../host/projectSetup';
import { withCheckCommand } from '../runtime/checks/projectCheck';
import { recordsRoot } from '../runtime/records';
import type { Runtime } from '../runtime/Runtime';
import type { SetupItem } from '../shared/contracts/projectSetup';
import type { TopicEdit } from '../shared/contracts/knowledge';
import type { AgentSave, EditScope } from '../shared/contracts/team';
import type { HostRequestName, UpdateTopic } from '../shared/contracts/webviewProtocol';
import { agentDefinitionLayers, loadAgentDefinitions } from '../team/AgentDefinitions';
import type { healthHost } from './health';
import type { HostEnv } from './hostEnv';
import type { knowledgeHost } from './knowledge';
import type { createPlan } from './PlanService';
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
}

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
  let setupCache: { root: string; at: number; items: SetupItem[]; left: string } | undefined;
  const setupOf = async (project: string): Promise<{ items: SetupItem[]; left: string }> => {
    if (setupCache && setupCache.root === project && Date.now() - setupCache.at < 20_000) {
      return setupCache;
    }
    // (only this project's own agent files: a problem in the shared ones is not this project's to set up)
    const own = path.join(recordsRoot(project), 'agents');
    const agentErrors = loadAgentDefinitions(agentDefinitionLayers([project])).errors.filter((error) => error.includes(own));
    const items = await inspectProject(project, { agentErrors, buildAtOnce: settings.buildAtOnce() });
    setupCache = { root: project, at: Date.now(), items, left: items.filter((item) => item.state === 'todo').map((item) => item.id).join(',') };
    return setupCache;
  };

  const handlers = {
    'host.knowledge.get': async () => knowledge.get(),
    'host.knowledge.read': async ({ name }: { name: string }) => knowledge.read(name),
    'host.knowledge.save': async ({ name, settings: chosen }: { name: string; settings: TopicEdit['settings'] }) => knowledge.save(name, chosen),
    'host.knowledge.openFile': async ({ name, rel }: { name: string; rel: string }) => (await knowledge.openFile(name, rel), {}),
    'host.knowledge.addFile': async ({ name }: { name: string }) => ({ problem: await knowledge.addFile(name) }),
    'host.knowledge.remove': async ({ name }: { name: string }) => ({ removed: await knowledge.remove(name) }),
    'host.knowledge.check': async () => (void knowledge.check(), {}),
    'host.knowledge.refresh': async ({ name, kind }: { name: string; kind: 'quick' | 'deep' }) => knowledge.refresh(name, kind),
    'host.knowledge.settings': async () => (await knowledge.settings(), {}),
    'host.knowledge.create': async () => ({ name: await knowledge.create() }),
    'host.knowledge.everyone': async ({ name, on }: { name: string; on: boolean }) => (knowledge.everyone(name, on), {}),
    'host.knowledge.open': async ({ name }: { name: string }) => (await knowledge.open(name), {}),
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
      return job.ok ? job.value : null;
    },
    'host.git.showOverlap': async ({ worktreeId, path: file }: { worktreeId: string; path: string }) => {
      const copies = await runtime.request('worktrees.list', {});
      const copy = copies.ok ? copies.value.find((candidate) => candidate.id === worktreeId) : undefined;
      if (!copy || copy.state !== 'ready') {
        return { problem: 'That job\'s copy is gone.' };
      }
      // (the job's version on the left, yours on the right: yours is the one you edit)
      await env.showDiff(path.join(copy.path, file), path.join(copy.repoRoot, file), `${path.basename(file)}: the job's ↔ yours`);
      return { problem: null };
    },
    'host.git.drop': async ({ stash }: { stash: string }) => {
      const cwd = root();
      const dropped = cwd ? await runtime.request('git.drop', { cwd, stash }) : undefined;
      return { problem: !dropped ? 'Open a project folder first.' : dropped.ok ? dropped.value.problem : (dropped.error.issues[0] ?? 'It could not be dropped.') };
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
      const project = root();
      if (!project) {
        return { problem: 'Open a project folder first.' };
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
    /** Opens the project setup card (asked for from a command or a link). */
    openSetup(): void {
      setupOpen = true;
      setupOpenedAt = Date.now();
      setupCache = undefined;
      tell('setup');
    },
  };
}
