// Lead's tools whose data the host owns: the preview and running product, the product's backups, its run and build
// recipes, its settings (the project's own in `project.db`, the host's over the bridge), the host's agents, and the
// host's AI tools and workflows. Reads of what the host last pushed come from the snapshots at once; everything else
// goes over `HostBridge`, so the engine never opens `global.db` or touches Docker.
import { launchConfigProblems, RPC_CATALOG, type LaunchConfig, type RpcHandlerMap } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { settingsHandlers } from '../views/settings-handlers';
import type { Snapshots } from '../views/session';
import { agentNamed, sentAgents, type Agent } from './agents';
import type { HostBridge, HostInput } from './preview';
import type { ToolParts } from './actions';
import type { ToolHandler } from './server';

type Args = Readonly<Record<string, unknown>>;
const fail = (message: string): never => { throw new Error(message); };
type PreviewStatus = { services: { name: string }[]; targets: { branch: string | null; path: string }[] } & Record<string, unknown>;
type SettingsChanges = HostInput<'global.settings.set'>['changes'];
type AgentSave = Omit<Extract<HostInput<'global.agents.change'>, { op: 'save' }>, 'op'>;
type Workflow = Extract<HostInput<'global.workflows.change'>, { op: 'save' }>['workflow'];
type WorkflowStep = Workflow['steps'][number];
type SubscriptionChange = HostInput<'global.subscriptions.change'>;
type Subscriptions = NonNullable<Snapshots['quota']>['subscriptions'];

interface HostToolPlaces {
  readonly conn: SqlConnection;
  readonly bridge: HostBridge;
  /** The project this engine serves: the one its workflow overrides are of. */
  readonly projectId: string;
  /** The project's repository, where a release's pull requests are checked; without it they cannot be. */
  readonly repoDir?: string;
  /** The host's latest pushes (`EngineSession.snapshots`). */
  readonly snapshots: () => Readonly<Snapshots>;
  /** The pipeline procedures playbook runs and A/B tests are started, read, settled and stopped through, as the owner's window calls them. */
  readonly pipeline: Pick<RpcHandlerMap, 'pipeline.runWorkflow' | 'pipeline.abTest' | 'pipeline.stop'>;
  /** The trigger procedures `workflow`'s trigger actions run through, as the owner's window calls them. */
  readonly triggers: Pick<RpcHandlerMap, 'triggers.list' | 'triggers.save' | 'triggers.remove' | 'triggers.toggle' | 'triggers.test' | 'triggers.runs' | 'triggers.markRead'>;
  readonly now?: () => number;
}

/** Recipes kept whole in `standing_consents`, beside the one field the host or the pipeline runs on. */
const RECIPE = { run: 'recipe:run', build: 'recipe:build' } as const;
const READ_CONSENT = 'SELECT value FROM standing_consents WHERE key = ?';
const WRITE_CONSENT = `INSERT INTO standing_consents (key, label, value, created_at) VALUES (?, ?, ?, ?)
  ON CONFLICT (key) DO UPDATE SET label = excluded.label, value = excluded.value`;

/** The project's own settings held in `project_settings` as they are; how each value is read from its text. */
const PROJECT_COLUMNS: Readonly<Record<string, (value: string) => string | number | null>> = {
  lead_runner: (value) => orNone(value),
  lead_model: (value) => orNone(value),
  lead_effort: (value) => orNone(value),
  worker_retention_days: (value) => wholeNumber(value, 1),
  inline_payload_max_bytes: (value) => wholeNumber(value, 1),
};
/** The host's settings, each as its value is read from text; the contract checks it before it is sent. */
const HOST_SETTINGS: Readonly<Record<string, (value: string) => SettingsChanges>> = {
  theme: (value) => ({ theme: value.trim() as NonNullable<SettingsChanges['theme']> }),
  highlight: (value) => ({ highlight: value.trim() as NonNullable<SettingsChanges['highlight']> }),
  notify: (value) => ({ notify: onOff(value) }),
  spillWatermarkPercent: (value) => ({ spillWatermarkPercent: wholeNumber(value, 1) }),
  leadDefault: (value) => ({ leadDefault: JSON.parse(value) as NonNullable<SettingsChanges['leadDefault']> | null }),
  governorReservedCores: (value) => ({ governorReservedCores: autoOr(value, 0) }),
  governorTestSlots: (value) => ({ governorTestSlots: autoOr(value, 1) }),
  governorCoresPerTest: (value) => ({ governorCoresPerTest: autoOr(value, 1) }),
  updateConnectionId: (value) => ({ updateConnectionId: orNone(value) }),
};
/** Every setting the project keeps in `project_settings`. */
const PROJECT_SETTINGS = new Set(['check_command', 'release_by_itself', 'merge_pull_requests', ...Object.keys(PROJECT_COLUMNS)]);
const NOTIFY_EVENT = /^notifyEvents\.(\w+)$/;

function text(args: Args, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${key} must be a non-empty string`);
  return value;
}

/** `value` as an on/off switch. */
/** `args[key]` when given; it must then be a non-empty string. */
const optionalString = (args: Args, key: string): string | undefined => (args[key] === undefined ? undefined : text(args, key));

function onOff(value: string): boolean {
  if (/^(on|yes|true|1)$/i.test(value.trim())) return true;
  if (/^(off|no|false|0)$/i.test(value.trim())) return false;
  throw new Error(`"${value}" is not on or off`);
}

function wholeNumber(value: string, least: number): number {
  const number = Number(value.trim());
  if (value.trim() === '' || !Number.isInteger(number) || number < least) throw new Error(`"${value}" is not a whole number of at least ${least}`);
  return number;
}

/** A whole number of at least `least`; "auto", "none" or nothing clears it, so the host sizes it itself. */
const autoOr = (value: string, least: number): number | null => (/^(auto|none|)$/i.test(value.trim()) ? null : wholeNumber(value, least));

/** A text setting; "none" or nothing clears it. */
const orNone = (value: string): string | null => (/^(none|)$/i.test(value.trim()) ? null : value.trim());

/** `fields` without the ones left out, so an optional field is not sent as `undefined`. */
function defined<T extends Record<string, unknown>>(fields: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> };
}

/** The agent `agent` `save` names, if it is there, refusing a new agent that is or an existing one that is not. */
function agentToSave(args: Args, agents: readonly Agent[]): { name: string; existing: Agent | undefined } {
  const name = text(args, 'name').trim();
  const existing = agentNamed(agents, name);
  if (args.new !== true) return existing ? { name, existing } : fail(`No agent ${name} (pass new: true to add one)`);
  if (args.renameTo !== undefined) fail('a new agent is added under its name: renameTo is for an existing one');
  return existing ? fail(`There is already an agent ${existing.name}`) : { name, existing };
}

/** The name `agent` `save` saves under: `current`, or a custom agent's new name that no other agent has, ignoring case. */
function savedName(args: Args, agents: readonly Agent[], existing: Agent | undefined, current: string): string {
  const renameTo = args.renameTo === undefined ? current : text(args, 'renameTo').trim();
  if (renameTo === current) return renameTo;
  if (existing && !existing.custom) fail(`${existing.name} is built in, so it cannot be renamed`);
  const taken = agentNamed(agents, renameTo);
  if (taken && taken === existing) fail(`${current} cannot be renamed to ${renameTo}: agent names ignore case`);
  return taken ? fail(`There is already an agent ${taken.name}`) : renameTo;
}

/**
 * What `agent` `save` saves, checked in full before anything is sent: the agent `args` names (`existing`, absent for a new
 * one) with what `args` change, under its new name when renamed, and the name to remove once saved. A built-in agent
 * keeps its name, so a rename never leaves a duplicate of it behind.
 */
function agentSave(args: Args, agents: readonly Agent[]): { save: AgentSave; replaces?: string } {
  const { name, existing } = agentToSave(args, agents);
  const role = args.role === undefined ? undefined : text(args, 'role').trim();
  const current = existing?.name ?? name;
  const renameTo = savedName(args, agents, existing, current);
  const instructions = (args.instructions as string | undefined) ?? existing?.instructions;
  if (instructions === undefined) throw new Error('a new agent needs its instructions');
  // Whether an agent is custom is the host's to keep, so it is not sent back.
  const kept = existing && { role: existing.role, tools: existing.tools };
  const save = { ...kept, name: renameTo, instructions, ...defined({ role }) };
  return renameTo === current ? { save } : { save, replaces: current };
}

/** The preview target a `preview` `target` names, by its branch or its folder. */
function targetOf(status: PreviewStatus, target: string): { branch: string | null; path: string } {
  const found = status.targets.find((each) => each.branch === target || each.path === target);
  if (!found) throw new Error(`"${target}" cannot be run. What can: ${status.targets.map((each) => each.branch ?? each.path).join(', ') || 'nothing yet'}`);
  return found;
}

export function hostTools(places: HostToolPlaces): ToolParts {
  const { conn, bridge, projectId } = places;
  const now = places.now ?? Date.now;
  const settings = settingsHandlers(conn, places.repoDir);
  const status = async (): Promise<PreviewStatus> => (await bridge.preview('status', {})) as PreviewStatus;
  const recipe = (key: string): Record<string, unknown> => {
    const row = conn.prepare(READ_CONSENT).get(key) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as Record<string, unknown>) : {};
  };
  const keepRecipe = (key: string, label: string, value: Record<string, unknown>): void => {
    conn.transaction(() => {
      conn.prepare(WRITE_CONSENT).run(key, label, JSON.stringify(value), now());
      conn.changed('standing_consents', key);
    });
  };
  const setProject = (setting: string, value: string): Promise<unknown> | unknown => {
    if (setting === 'check_command') return settings['pipeline.tests']({ op: 'set', command: text({ value }, 'value') });
    if (setting === 'release_by_itself') return settings['release.settings']({ op: 'set', changes: { byItself: onOff(value) } });
    if (setting === 'merge_pull_requests') return settings['release.settings']({ op: 'set', changes: { pullRequests: onOff(value) } });
    const read = PROJECT_COLUMNS[setting] as (typeof PROJECT_COLUMNS)[string];
    const next = read(value);
    conn.transaction(() => {
      conn.prepare(`UPDATE project_settings SET ${setting} = ? WHERE id = 1`).run(next);
      conn.changed('project_settings', 1);
    });
    return { [setting]: next };
  };
  const hostChanges = (setting: string, value: string): SettingsChanges | null => {
    if (Object.hasOwn(HOST_SETTINGS, setting)) return (HOST_SETTINGS[setting] as (typeof HOST_SETTINGS)[string])(value);
    const event = NOTIFY_EVENT.exec(setting)?.[1];
    return event === undefined ? null : ({ notifyEvents: { [event]: onOff(value) } } as SettingsChanges);
  };

  /** Starts or restarts the product, on `target` (a branch or folder it can show) when given. */
  const run = (action: 'start' | 'restart'): ToolHandler => async (args) => {
    const target = optionalString(args, 'target');
    return bridge.preview('control', { action, ...(target === undefined ? {} : { target: targetOf(await status(), target) }) });
  };

  return {
    preview_read: {
      status: async (args) => {
        const { includeTargets, service } = args as { includeTargets?: boolean; service?: string };
        const { targets, ...shown } = await status();
        const services = service === undefined ? shown.services : shown.services.filter((each) => each.name === service);
        return { ...shown, services, ...(includeTargets === false ? {} : { targets }) };
      },
      logs: (args) => bridge.preview('logs', args),
      snapshot: (args) => bridge.preview('snapshot', args),
    },
    preview: {
      start: run('start'),
      restart: run('restart'),
      stop: () => bridge.preview('control', { action: 'stop' }),
      refresh: () => bridge.preview('control', { action: 'refresh' }),
      pin: () => bridge.preview('control', { action: 'pin', pinned: true }),
      unpin: () => bridge.preview('control', { action: 'pin', pinned: false }),
      restart_service: (args) => bridge.preview('control', { action: 'restartService', service: text(args, 'service') }),
      exec: (args) => bridge.preview('exec', args),
      backup: () => bridge.host('preview.backup', { op: 'backup' }),
    },
    recipe: {
      /** Keeps the whole run recipe in the project's records and gives the host the command the preview starts with. */
      run: async (args) => {
        const { prove, ...given } = args as { prove?: boolean } & Record<string, unknown>;
        if (Object.keys(given).length === 0) throw new Error('say what changes: start, stop, url, content, backup or restore');
        const next = { ...recipe(RECIPE.run), ...given };
        if (typeof next.start !== 'string' || next.start.trim() === '') throw new Error('Relay does not know how to run this project yet, so give its start command');
        await bridge.host('preview.saveRecipe', { recipe: next.start, startNew: prove === true });
        keepRecipe(RECIPE.run, 'Run recipe', next);
        return { saved: Object.keys(given), started: prove === true };
      },
      /** Keeps the whole build recipe in the project's records; its test command becomes the project check. */
      build: async (args) => {
        if (Object.keys(args).length === 0) throw new Error('say what changes: install, test, link, copy, ports or data');
        if (args.test !== undefined) await settings['pipeline.tests']({ op: 'set', command: text(args, 'test') });
        keepRecipe(RECIPE.build, 'Build recipe', { ...recipe(RECIPE.build), ...args });
        return { saved: Object.keys(args) };
      },
    },
    project: {
      set_setting: async (args) => {
        const setting = text(args, 'setting');
        const value = args.value as string;
        if (PROJECT_SETTINGS.has(setting)) return { set: setting, value: await setProject(setting, value) };
        const changes = hostChanges(setting, value);
        if (changes === null) throw new Error(`There is no setting "${setting}"`);
        await bridge.host('global.settings.set', { changes });
        return { set: setting };
      },
    },
    agent: {
      /** Adds an agent or changes one, keeping what it is not told; a rename saves the new name, then removes the old. */
      save: async (args) => {
        const { save, replaces } = agentSave(args, sentAgents(places.snapshots().agents));
        await bridge.host('global.agents.change', { op: 'save', ...save });
        if (replaces !== undefined) await bridge.host('global.agents.change', { op: 'remove', name: replaces });
        return { saved: save.name };
      },
    },
    /**
     * The host's subscriptions, workflows and agents as it last pushed them (`agentName`: one agent in full); what a
     * subscription can be added from, and the host's live settings (never pushed to engines), only when asked.
     */
    ai_tools: async (args) => {
      const agentName = optionalString(args, 'agentName');
      const include = (args.include as readonly string[] | undefined) ?? (agentName === undefined ? ['subscriptions', 'workflows'] : []);
      const fromHost = include.includes('presets') || include.includes('registry') ? await bridge.host('global.subscriptions.registry', {}) : null;
      const hostSettings = include.includes('settings') ? await bridge.host('global.settings.get', {}) : null;
      const agents = sentAgents(places.snapshots().agents);
      const parts: Record<string, unknown> = {
        ...listed(places.snapshots()), agents: agents.map(({ name, role, custom }) => ({ name, role, custom })), ...fromHost, ...hostSettings,
      };
      return {
        ...Object.fromEntries(include.map((part) => [part, parts[part]])), ...(fromHost === null ? {} : { fetchedAt: fromHost.fetchedAt }),
        ...(agentName === undefined ? {} : { agent: agentNamed(agents, agentName) ?? fail(`No agent ${agentName.trim()}`) }),
      };
    },
    workflow: {
      /** Saves a whole workflow, held to the efforts its subscriptions offer. */
      save: async (args) => {
        const workflow = withNulls(args.workflow as Workflow);
        const { quota } = places.snapshots();
        const problems = effortProblems(workflow, quota?.subscriptions ?? []);
        if (problems.length > 0) throw new Error(problems.join('; '));
        return bridge.host('global.workflows.change', { op: 'save', workflow, ...scopeOf(args, projectId) });
      },
      // Resetting a project override removes it, which only the owner may approve.
      reset: (args) => {
        if (args.projectScoped === true) throw new Error('A project override is reset by removing it: use workflow remove with projectScoped');
        return bridge.host('global.workflows.change', { op: 'reset', slug: text(args, 'slug') });
      },
      /** Runs a playbook on the objective, its card in the caller's chat; Lead started it, so Lead is mailed how it ends. */
      run: (args, caller) => places.pipeline['pipeline.runWorkflow'](RPC_CATALOG['pipeline.runWorkflow'].input.parse({
        slug: text(args, 'slug'), objective: text(args, 'objective'), sessionId: caller.sessionId, initiatedBy: 'lead',
      })),
      stop: (args) => places.pipeline['pipeline.stop'](RPC_CATALOG['pipeline.stop'].input.parse({ target: 'run', runId: text(args, 'runId'), actor: 'lead' })),
      ...abTestActions(places.pipeline['pipeline.abTest']),
      ...triggerActions(places.triggers),
    },
    subscription: subscriptionActions(bridge),
    integration: { ...integrationActions(bridge), ...bindingActions(settings['integrations.bindings']) },
  };
}

/**
 * `workflow`'s A/B test actions, each one `pipeline.abTest` op as the owner's window sends it; Lead starts a run in its
 * own chat, so Lead is mailed how it ends.
 */
function abTestActions(abTest: RpcHandlerMap['pipeline.abTest']): Record<string, ToolHandler> {
  const call = (input: Record<string, unknown>) => abTest(RPC_CATALOG['pipeline.abTest'].input.parse(defined(input)));
  return {
    abtest_candidates: (args) => call({ op: 'candidates', workflowSlug: text(args, 'slug'), stepName: args.stepName }),
    abtest_start: (args, caller) => call({
      op: 'start', workflowSlug: text(args, 'slug'), stepName: args.stepName, challenger: args.challenger, sliceIds: args.sliceIds, count: args.count,
      sessionId: caller.sessionId, initiatedBy: 'lead',
    }),
    abtest_status: (args) => call({ op: 'status', runId: text(args, 'runId') }),
    abtest_apply: (args) => call({ op: 'apply', runId: text(args, 'runId'), target: args.target }),
  };
}

/** `workflow`'s trigger actions, each one `triggers.*` procedure as the owner's window sends it. */
function triggerActions(triggers: HostToolPlaces['triggers']): Record<string, ToolHandler> {
  const withId = <N extends 'triggers.remove' | 'triggers.test' | 'triggers.markRead'>(name: N) =>
    (args: Args) => triggers[name](RPC_CATALOG[name].input.parse({ triggerId: args.triggerId }) as never);
  return {
    list_triggers: () => triggers['triggers.list']({}),
    save_trigger: (args) => {
      if ((args.eventKind === undefined) === (args.cron === undefined)) throw new Error('give exactly one of eventKind or cron');
      const when = args.cron === undefined ? { on: 'event', eventKind: args.eventKind } : { on: 'cron', cron: args.cron };
      return triggers['triggers.save'](RPC_CATALOG['triggers.save'].input.parse(defined({
        ...when, triggerId: args.triggerId, name: args.name, workflowSlug: text(args, 'slug'), objective: text(args, 'objective'), enabled: args.enabled, cooldownMs: args.cooldownMs,
      })));
    },
    remove_trigger: withId('triggers.remove'),
    toggle_trigger: (args) => triggers['triggers.toggle'](RPC_CATALOG['triggers.toggle'].input.parse({ triggerId: args.triggerId, enabled: args.enabled })),
    test_trigger: withId('triggers.test'),
    trigger_runs: (args) => triggers['triggers.runs'](RPC_CATALOG['triggers.runs'].input.parse(defined({ triggerId: args.triggerId, limit: args.limit }))),
    mark_trigger_read: withId('triggers.markRead'),
  };
}

/** A workflow change's scope: this project's override when asked, else the host's own. */
export const scopeOf = (args: Args, projectId: string): { projectId?: string } => (args.projectScoped === true ? { projectId } : {});

/**
 * `workflow` as the host takes it: a step's role, adapter or idle limit left out is none (null), and a model's effort
 * `default` (the runner's own) is stored as none, as the workflow editor stores it.
 */
function withNulls(workflow: Workflow): Workflow {
  const slot = ({ effort, ...rest }: WorkflowStep['models'][number]) => (effort === undefined || effort === 'default' ? rest : { ...rest, effort });
  const step = (each: Partial<WorkflowStep> & Omit<WorkflowStep, 'role' | 'adapter' | 'idle_timeout_ms'>): WorkflowStep =>
    ({ ...each, models: each.models.map(slot), role: each.role ?? null, adapter: each.adapter ?? null, idle_timeout_ms: each.idle_timeout_ms ?? null });
  return { ...workflow, steps: workflow.steps.map(step) };
}

/**
 * Each slot whose effort its subscription does not offer, as its `thought_level` option advertises it: `default` (the
 * runner's own) always is, and a subscription not probed yet, or advertising no effort values, is not held to any.
 */
function effortProblems(workflow: Workflow, subscriptions: Subscriptions): string[] {
  return workflow.steps.flatMap((step) => step.models.flatMap((slot, index) => {
    const problem = effortProblem(slot, subscriptions);
    return problem === null ? [] : [`${step.step_name} model ${index}: ${problem}`];
  }));
}

/** Why `slot`'s subscription does not offer its effort (as `effortProblems` holds each slot), or null when it does. */
export function effortProblem(slot: WorkflowStep['models'][number], subscriptions: Subscriptions): string | null {
  if (slot.effort === undefined || slot.effort === 'default') return null;
  const subscription = subscriptions.find((each) => each.id === slot.runner);
  const offered = subscription?.options.find((option) => option.category === 'thought_level')?.values.map((value) => value.id) ?? [];
  if (offered.length === 0 || offered.some((id) => id.toLowerCase() === slot.effort)) return null;
  return `${slot.runner} offers effort ${offered.join(', ')}, not ${slot.effort}`;
}

/** `subscription`'s `launch`, with no arguments or environment by default, refused before it is sent when unsafe to start. */
function launchOf(args: Args): LaunchConfig | undefined {
  const given = args.launch as { command: string; args?: string[]; env?: Record<string, string> } | undefined;
  if (given === undefined) return undefined;
  const launch = { command: given.command, args: given.args ?? [], env: given.env ?? {} };
  const problems = launchConfigProblems(launch);
  return problems.length === 0 ? launch : fail(`launch is unsafe to start: ${problems.join('; ')}`);
}

/** `subscription`'s actions: one change to a subscription, signing in to it, or probing its models, over the bridge. */
function subscriptionActions(bridge: HostBridge): Record<string, ToolHandler> {
  const change = (input: Record<string, unknown>) => bridge.host('global.subscriptions.change', defined(input) as SubscriptionChange);
  const id = (args: Args): string | undefined => args.subscriptionId as string | undefined;
  const named = (args: Args): string => text(args, 'subscriptionId');
  return {
    add: (args) => change({ op: 'add', id: id(args), label: text(args, 'label'), providerKey: text(args, 'providerKey'), launch: launchOf(args) }),
    edit: (args) => change({ op: 'edit', id: named(args), label: args.label, providerKey: args.providerKey, launch: launchOf(args) }),
    remove: (args) => change({ op: 'remove', id: named(args) }),
    refresh_usage: (args) => change({ op: 'refreshUsage', id: id(args), force: args.force }),
    check_updates: (args) => change({ op: 'checkUpdates', id: id(args) }),
    update: (args) => change({ op: 'update', id: named(args), targetVersion: args.targetVersion }),
    carry_on: (args) => change({ op: 'carryOn', id: id(args) }),
    sign_in: (args) => bridge.host('global.subscriptions.signIn', { id: named(args), ...defined({ methodId: args.methodId as string | undefined }) }),
    probe: (args) => bridge.host('global.subscriptions.probe', defined({ id: id(args), force: args.force as boolean | undefined })),
  };
}

type RegistryConfig = Extract<HostInput<'integrations.connections'>, { op: 'add' }>['config'];

/** Whether `args` change any of a registry connection's settings. */
const givesRegistryConfig = (args: Args): boolean => args.registry !== undefined || args.username !== undefined || args.scheme !== undefined;

/** The registry settings `args` give, each one left out taken from `stored` (a saved connection's). */
function registryConfigOf(args: Args, stored: Readonly<Record<string, string>> = {}): RegistryConfig {
  const scheme = (args.scheme ?? stored.scheme) as RegistryConfig['scheme'];
  return {
    registry: (args.registry as string | undefined) ?? stored.registry ?? fail('registry must be given'),
    username: (args.username as string | undefined) ?? stored.username ?? fail('username must be given'),
    ...(scheme === undefined ? {} : { scheme }),
  };
}

/**
 * `integration`'s actions, each one `integrations.connections` op over the bridge. No action takes an access token:
 * tokens are the owner's alone, entered in System → Integrations, so none ever enters a chat transcript.
 */
function integrationActions(bridge: HostBridge): Record<string, ToolHandler> {
  const call = (input: HostInput<'integrations.connections'>) => bridge.host('integrations.connections', input);
  const id = (args: Args): string => text(args, 'connectionId');
  return {
    list: () => call({ op: 'list' }),
    add: async (args) => {
      const { connection } = await call({ op: 'add', integrationKey: 'docker-registry', label: text(args, 'label'), config: registryConfigOf(args) });
      return { connection, next: 'Ask the owner to enter its access token in System → Integrations; it is never given to Lead.' };
    },
    /** Changes the name or registry settings, keeping the stored settings it is not given and the stored token. */
    edit: async (args) => {
      const stored = async () => (await call({ op: 'list' })).connections.find((each) => each.id === id(args))?.config ?? fail(`No connection ${id(args)}`);
      const config = givesRegistryConfig(args) ? registryConfigOf(args, await stored()) : undefined;
      const { connection } = await call({ op: 'edit', id: id(args), ...defined({ label: args.label as string | undefined, config }) });
      return { connection };
    },
    test: async (args) => {
      const { testResult } = await call({ op: 'test', id: id(args), ...defined({ image: args.image as string | undefined }) });
      return { testResult };
    },
  };
}

/** `integration`'s Area actions, each one `integrations.bindings` op as the project settings send it. */
function bindingActions(bindings: RpcHandlerMap['integrations.bindings']): Record<string, ToolHandler> {
  const input = RPC_CATALOG['integrations.bindings'].input;
  return {
    bindings: () => bindings({ op: 'get' }),
    bind: (args) => bindings(input.parse({
      op: 'save',
      binding: defined({
        area: args.area, integrationKey: args.integrationKey, connectionId: args.connectionId, mode: args.mode, command: args.command,
        registry: args.registry, image: args.image, dockerfile: args.dockerfile, context: args.context,
      }),
    })),
    unbind: (args) => bindings(input.parse({ op: 'reset', area: args.area })),
  };
}

/** The subscriptions and workflows as the host last pushed them; null for one not pushed yet. */
function listed(snapshots: Readonly<Snapshots>): Record<string, unknown> {
  return { subscriptions: snapshots.quota?.subscriptions ?? null, workflows: snapshots.workflows?.workflows ?? null };
}
