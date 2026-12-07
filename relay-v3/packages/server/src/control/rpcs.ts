import { DEFAULT_WORKFLOW_TEMPLATES, type RpcHandler, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { basename } from 'node:path';
import { pushAgents, pushQuota, pushTo, pushWorkflows, type ActiveEngines } from './engines';
import { checkRepository, initRepository, listFolder, makeFolder } from './projects';
import { subscriptionOf, type QuotaPoller } from './quota';

/** The `global.*` procedures this server answers straight from `global.db`, without waking an engine. */
type GlobalName =
  | 'global.workflows.list'
  | 'global.workflows.change'
  | 'global.workflows.replaceModel'
  | 'global.projects.add'
  | 'global.projects.browse'
  | 'global.projects.remove'
  | 'global.agents.list'
  | 'global.agents.read'
  | 'global.agents.change'
  | 'global.settings.get'
  | 'global.settings.set'
  | 'global.subscriptions.list'
  | 'global.subscriptions.change'
  | 'global.subscriptions.probe';

type GlobalHandlers = { readonly [N in GlobalName]: RpcHandler<N> };

interface ControlPlane {
  readonly store: GlobalStore;
  readonly engines: ActiveEngines;
  readonly quota: QuotaPoller;
}

const DONE = { ok: true } as const;

/** Every `global.*` handler over one control plane. A change pushes the matching snapshot to the engines it affects. */
export function globalHandlers(plane: ControlPlane): GlobalHandlers {
  return { ...workflowHandlers(plane), ...projectHandlers(plane), ...agentHandlers(plane), ...settingsHandlers(plane), ...subscriptionHandlers(plane) };
}

function workflowHandlers({ store, engines, quota }: ControlPlane) {
  const push = (projectId?: string): void => pushWorkflows(store, engines, quota.catalog(), projectId);
  return {
    'global.workflows.list': async ({ projectId }: RpcInput<'global.workflows.list'>) => ({ workflows: store.workflows.list(projectId) }),
    'global.workflows.change': async (input: RpcInput<'global.workflows.change'>) => {
      if (input.op === 'save') store.workflows.save(input.workflow, input.projectId);
      else if (input.op === 'remove') store.workflows.remove(input.slug, input.projectId);
      else resetWorkflow(store, input.slug, input.projectId);
      push(input.projectId);
      return DONE;
    },
    /** One transaction across the host's workflows and every override: cold projects read the result when they wake. */
    'global.workflows.replaceModel': async ({ from, to, projectId }: RpcInput<'global.workflows.replaceModel'>) => {
      const replaced = store.workflows.replaceModel(from, to, projectId);
      if (replaced.updatedSlots > 0) push(projectId);
      return replaced;
    },
  };
}

/** A project's override is dropped (it runs the host's again); a built-in host workflow goes back to its template. */
function resetWorkflow(store: GlobalStore, slug: string, projectId: string | undefined): void {
  if (projectId !== undefined) {
    store.workflows.remove(slug, projectId);
    return;
  }
  const template = Object.hasOwn(DEFAULT_WORKFLOW_TEMPLATES, slug) ? DEFAULT_WORKFLOW_TEMPLATES[slug as keyof typeof DEFAULT_WORKFLOW_TEMPLATES] : undefined;
  if (!template) throw new Error(`Workflow ${slug} is not built in: it has no defaults to reset to`);
  store.workflows.save(template);
}

function projectHandlers({ store, engines }: ControlPlane) {
  const register = (path: string, name: string): RpcOutput<'global.projects.add'> => {
    const projectId = randomUUID();
    // TODO(storage): the store picks MAX(position) + 1 in the INSERT once the storage lane allows it
    const last = store.projects.list().at(-1);
    store.projects.add({ id: projectId, name, path, position: last === undefined ? 0 : last.position + 1 });
    return { projectId, said: `Added ${name}` };
  };
  return {
    'global.projects.add': async (input: RpcInput<'global.projects.add'>) => {
      if (input.op === 'folder') {
        const top = await checkRepository(input.path);
        return register(top, basename(top));
      }
      if (input.op === 'init') {
        await initRepository(input.path);
        return register(input.path, input.name ?? basename(input.path));
      }
      throw new Error(`Adding a project by ${input.op} is not served yet`);
    },
    'global.projects.browse': async (input: RpcInput<'global.projects.browse'>) => {
      if (input.op === 'mkdir') await makeFolder(input.path);
      return { path: input.path, entries: await listFolder(input.path) };
    },
    'global.projects.remove': async ({ projectId, deleteFiles }: RpcInput<'global.projects.remove'>) => {
      const project = store.projects.get(projectId);
      if (!project) throw new Error(`No project ${projectId}`);
      if (engines.active().includes(projectId)) throw new Error(`${project.name} is running: stop its engine before removing it`);
      store.projects.remove(projectId);
      if (deleteFiles) await rm(project.path, { recursive: true, force: true });
      return DONE;
    },
  };
}

function agentHandlers({ store, engines }: ControlPlane) {
  return {
    'global.agents.list': async () => ({ agents: store.agents.list() }),
    'global.agents.read': async ({ name }: RpcInput<'global.agents.read'>) => {
      const agent = store.agents.read(name);
      if (!agent) throw new Error(`No agent ${name}`);
      return agent;
    },
    'global.agents.change': async (input: RpcInput<'global.agents.change'>) => {
      const stored = store.agents.read(input.name);
      if (input.op === 'save') store.agents.save(agentToSave(input, stored));
      else if (input.op === 'remove') removeAgent(store, input.name, stored);
      // the stored row is a built-in agent's only definition: there are no defaults yet to put it back to
      else throw new Error(`${input.name} cannot be reset: built-in agent defaults are not served yet`);
      pushAgents(store, engines);
      return DONE;
    },
  };
}

type Agent = RpcOutput<'global.agents.read'>;

/** Only a custom agent can be removed: a built-in one is part of every workflow. */
function removeAgent(store: GlobalStore, name: string, stored: Agent | undefined): void {
  if (!stored) throw new Error(`No agent ${name}`);
  if (!stored.custom) throw new Error(`${name} cannot be removed: it is built in`);
  store.agents.remove(name);
}

/** The saved agent: what the change gives, the stored definition for what it leaves out, and plain defaults for a new one. */
function agentToSave(input: Extract<RpcInput<'global.agents.change'>, { op: 'save' }>, stored: Agent | undefined): Agent {
  const base = stored ?? { role: input.name, readOnly: false, tools: [], knowledgePacks: [], custom: true };
  return {
    name: input.name,
    role: input.role ?? base.role,
    instructions: input.instructions,
    readOnly: input.readOnly ?? base.readOnly,
    tools: input.tools ?? base.tools,
    knowledgePacks: input.knowledgePacks ?? base.knowledgePacks,
    custom: base.custom,
  };
}

function settingsHandlers({ store, engines }: ControlPlane) {
  return {
    'global.settings.get': async () => ({ settings: store.settings.get() }),
    'global.settings.set': async ({ changes }: RpcInput<'global.settings.set'>) => {
      store.settings.set(changes);
      const config = { settings: store.settings.get() };
      pushTo(engines, undefined, () => ({ type: 'snapshot.config', config }));
      return DONE;
    },
  };
}

/** Renames a subscription; changing its provider or launch is served with the subscription service. */
function editSubscription(store: GlobalStore, input: Extract<RpcInput<'global.subscriptions.change'>, { op: 'edit' }>): void {
  const existing = subscriptionOf(store, input.id);
  if ((input.providerKey !== undefined && input.providerKey !== existing.providerKey) || input.launch !== undefined) {
    throw new Error('Changing a subscription\'s provider or launch command is not served yet');
  }
  store.subscriptions.save({ ...existing, label: input.label ?? existing.label });
}

/** Adds a subscription under a fresh id, or the one asked for when it is free: a built-in provider's as storage defines it, any other launched by its provider's own program. */
function addSubscription(store: GlobalStore, input: Extract<RpcInput<'global.subscriptions.change'>, { op: 'add' }>): void {
  if (input.launch !== undefined) throw new Error('Choosing a subscription\'s launch command is not served yet');
  if (input.id !== undefined && store.subscriptions.get(input.id)) throw new Error(`A subscription ${input.id} already exists`);
  const { providerKey, label } = input;
  const builtIn = store.subscriptions.builtIn(providerKey);
  const id = input.id ?? randomUUID();
  store.subscriptions.save(builtIn ? { ...builtIn, id, label } : { id, providerKey, label, launch: { command: providerKey, args: [], env: {} } });
}

function subscriptionHandlers({ store, engines, quota }: ControlPlane) {
  return {
    'global.subscriptions.list': async () => ({ subscriptions: store.subscriptions.list() }),
    'global.subscriptions.change': async (input: RpcInput<'global.subscriptions.change'>) => {
      if (input.op === 'refreshUsage') {
        await quota.poll();
        return DONE;
      }
      if (input.op === 'add') addSubscription(store, input);
      else if (input.op === 'edit') editSubscription(store, input);
      else if (input.op === 'remove') store.subscriptions.remove(input.id);
      else throw new Error(`${input.op} on a subscription is not served yet`);
      pushQuota(store, engines);
      return DONE;
    },
    'global.subscriptions.probe': async ({ id }: RpcInput<'global.subscriptions.probe'>) => {
      // probing reads models only, so the subscriptions it answers are the rows already read
      const subscriptions = id === undefined ? store.subscriptions.list() : [subscriptionOf(store, id)];
      return { models: await quota.probe(subscriptions), subscriptions };
    },
  };
}
