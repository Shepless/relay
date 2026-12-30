// Lead's tools whose data the host owns: the preview and running product, its run and build
// recipes, its settings (the project's own in `project.db`, the host's over the bridge), and the host's AI tools and
// workflows. Reads of what the host last pushed come from the snapshots at once; everything else goes over `HostBridge`, so the engine never opens `global.db` or touches Docker.
import { launchConfigProblems, legacyRecipeToConfig, RPC_CATALOG, type LaunchConfig, type LegacyRelayMode, type RpcHandlerMap, type RpcInput } from '@relay-v3/contract';
import { findListedPath, type SqlConnection } from '@relay-v3/storage';
import { validateRecipePaths } from '../execution/workspace-setup';
import { RecipeStore } from '../recipes/store';
import { capturePreviewScreenshot, inspectPreviewSnapshot, type InspectViewport } from '../visual-qa/preview-inspect';
import { onboardingHandlers } from '../views/onboarding-handlers';
import { setupHandlers } from '../views/setup-handlers';
import { connectedMachines } from '../pipeline/machine-need';
import { settingsHandlers } from '../views/settings-handlers';
import type { Snapshots } from '../views/session';
import type { HostBridge, HostInput } from './preview';
import type { ToolParts } from './actions';
import type { ToolHandler } from './server';

type Args = Readonly<Record<string, unknown>>;
const fail = (message: string): never => { throw new Error(message); };
type PreviewStatus = { services: { name: string }[]; targets: { branch: string | null; path: string }[] } & Record<string, unknown>;
type ReleaseChanges = Extract<RpcInput<'release.settings'>, { op: 'set' }>['changes'];
type SetupChanges = Omit<Extract<RpcInput<'project.setup'>, { op: 'set' }>, 'op'>;
type ChecksToSet = NonNullable<Extract<RpcInput<'pipeline.tests'>, { op: 'set' }>['checks']>;
type SettingsChanges = HostInput<'global.settings.set'>['changes'];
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
  /** The project's `records/`, where a preview screenshot is kept. */
  readonly recordsDir: string;
  readonly now?: () => number;
}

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
  accent: (value) => ({ accent: value.trim() as NonNullable<SettingsChanges['accent']> }),
  notify: (value) => ({ notify: onOff(value) }),
  spillWatermarkPercent: (value) => ({ spillWatermarkPercent: wholeNumber(value, 1) }),
  leadDefault: (value) => ({ leadDefault: slotOrNull(value) }),
  architectureModel: (value) => ({ architectureModel: slotOrNull(value) }),
  architectureDeepModel: (value) => ({ architectureDeepModel: slotOrNull(value) }),
  architectureReaderModel: (value) => ({ architectureReaderModel: slotOrNull(value) }),
  governorReservedCores: (value) => ({ governorReservedCores: autoOr(value, 0) }),
  governorTestSlots: (value) => ({ governorTestSlots: autoOr(value, 1) }),
  governorCoresPerTest: (value) => ({ governorCoresPerTest: autoOr(value, 1) }),
  governorMaxParallelSlices: (value) => ({ governorMaxParallelSlices: autoOr(value, 1) }),
  updateConnectionId: (value) => ({ updateConnectionId: orNone(value) }),
};
/** A model setting's JSON; `null` clears it. The contract checks its shape before it is sent. */
function slotOrNull(value: string): NonNullable<SettingsChanges['leadDefault']> | null {
  return JSON.parse(value) as NonNullable<SettingsChanges['leadDefault']> | null;
}
/** The delivery and release settings, each answered by `release.settings` (which checks the branch and GitHub). */
const DELIVERY_SETTINGS: Readonly<Record<string, (value: string) => ReleaseChanges>> = {
  target_branch: (value) => ({ targetBranch: value.trim() }),
  delivery_mode: (value) => ({ deliveryMode: oneOf(value, ['direct', 'pull_request', 'milestone_branch']) }),
  pr_merge_mode: (value) => ({ prMergeMode: oneOf(value, ['manual', 'auto']) }),
  milestone_merge_mode: (value) => ({ milestoneMergeMode: oneOf(value, ['direct', 'pull_request']) }),
  release_policy: (value) => ({ releasePolicy: oneOf(value, ['manual', 'auto_on_milestone']) }),
  auto_push: (value) => ({ autoPush: onOff(value) }),
};
/** Every setting the project itself keeps. */
const PROJECT_SETTINGS = new Set(['check_command', 'release_by_itself', 'merge_pull_requests', 'file_retention_days', 'parallel_checks', ...Object.keys(DELIVERY_SETTINGS), ...Object.keys(PROJECT_COLUMNS)]);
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

/** `value` as one of `allowed`, the way `set_setting` is given it. */
function oneOf<T extends string>(value: string, allowed: readonly T[]): T {
  const found = allowed.find((each) => each === value.trim());
  if (found === undefined) throw new Error(`"${value}" is not one of ${allowed.join(', ')}`);
  return found;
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

/** The `global.host.access` call for `host_access`: a Cloudflare certs test, a preview wildcard-route test, or a plain read. */
function hostAccessInput(args: Args): HostInput<'global.host.access'> {
  if (args.testCloudflareDomain !== undefined && args.testPreviewDomain !== undefined) throw new Error('Give either testCloudflareDomain or testPreviewDomain, not both');
  if (args.testPreviewDomain !== undefined) return { op: 'testPreviewRoute', domain: text(args, 'testPreviewDomain') };
  if (args.testCloudflareDomain !== undefined) return { op: 'testCloudflareCerts', teamDomain: text(args, 'testCloudflareDomain') };
  return { op: 'get' };
}

/** The preview target a `preview` `target` names, by its branch or its folder. */
async function targetOf(status: PreviewStatus, target: string): Promise<{ branch: string | null; path: string }> {
  const found = status.targets.find((each) => each.branch === target) ?? await findListedPath(status.targets, target);
  if (!found) throw new Error(`"${target}" cannot be run. What can: ${status.targets.map((each) => each.branch ?? each.path).join(', ') || 'nothing yet'}`);
  return found;
}

export function hostTools(places: HostToolPlaces): ToolParts {
  const { conn, bridge, projectId } = places;
  const now = places.now ?? Date.now;
  const settings = settingsHandlers(conn, places.repoDir, undefined, undefined, undefined, undefined, undefined, connectedMachines(bridge));
  const setup = setupHandlers(conn, connectedMachines(bridge));
  const onboarding = onboardingHandlers(conn, places.repoDir, places.recordsDir, now);
  const status = async (): Promise<PreviewStatus> => (await bridge.preview('status', {})) as PreviewStatus;
  const recipes = new RecipeStore(conn);
  const setProject = (setting: string, value: string): Promise<unknown> | unknown => {
    if (setting === 'check_command') return settings['pipeline.tests']({ op: 'set', command: orNone(value) });
    if (setting === 'release_by_itself') return settings['release.settings']({ op: 'set', changes: { byItself: onOff(value) } });
    if (setting === 'merge_pull_requests') return settings['release.settings']({ op: 'set', changes: { pullRequests: onOff(value) } });
    if (setting === 'parallel_checks') return settings['pipeline.tests']({ op: 'setParallel', enabled: onOff(value) });
    const delivery = DELIVERY_SETTINGS[setting];
    if (delivery) return settings['release.settings']({ op: 'set', changes: delivery(value) });
    if (setting === 'file_retention_days') return settings['files.settings']({ op: 'set', retentionDays: /^(off|none)$/i.test(value.trim()) ? null : wholeNumber(value, 1) });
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

  /** Starts, restarts or rebuilds the product, on `target` (a branch or folder it can show) when given, a start or restart with its `args`. */
  const run = (action: 'start' | 'restart' | 'rebuild'): ToolHandler => async (args) => {
    const target = optionalString(args, 'target');
    return bridge.preview('control', {
      action, ...(target === undefined ? {} : { target: await targetOf(await status(), target) }), ...(action === 'rebuild' || args.args === undefined ? {} : { args: args.args }),
    });
  };

  /** Where the running web preview answers on this host; refused when none runs. */
  const upstreamOf = async (): Promise<string> => {
    const { upstream, surface } = (await bridge.preview('upstream', {})) as { upstream: string | null; surface: string };
    return upstream === null || surface !== 'web' ? fail('No web preview is running to look at') : upstream;
  };
  const viewportOf = (args: Args): { viewport?: InspectViewport } => {
    const viewport = optionalString(args, 'viewport');
    return viewport === undefined ? {} : { viewport: viewport as InspectViewport };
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
      snapshot: async (args) => {
        const path = optionalString(args, 'path');
        const opened = await upstreamOf();
        const read = await inspectPreviewSnapshot(opened, { ...(path === undefined ? {} : { path }), ...viewportOf(args) });
        if (!('unavailable' in read)) return read;
        // no Chromium on this host: the host's plain HTTP read still answers, and says why it is not a browser's
        return { ...(await bridge.preview('snapshot', defined({ path }))) as Record<string, unknown>, mode: 'http_fallback', note: read.unavailable };
      },
      screenshot: async (args) => {
        const path = optionalString(args, 'path');
        const shot = await capturePreviewScreenshot(await upstreamOf(), places.recordsDir, {
          ...(path === undefined ? {} : { path }), ...viewportOf(args), ...(args.fullPage === true ? { fullPage: true } : {}),
        });
        return 'unavailable' in shot ? fail(`No screenshot can be taken: ${shot.unavailable}`) : shot;
      },
      detect: () => bridge.host('preview.detect', {}),
    },
    preview: {
      start: run('start'),
      restart: run('restart'),
      rebuild: run('rebuild'),
      stop: () => bridge.preview('control', { action: 'stop' }),
      refresh: () => bridge.preview('control', { action: 'refresh' }),
      pin: () => bridge.preview('control', { action: 'pin', pinned: true }),
      unpin: () => bridge.preview('control', { action: 'pin', pinned: false }),
      restart_service: (args) => bridge.preview('control', { action: 'restartService', service: text(args, 'service') }),
      exec: (args) => bridge.preview('exec', args),
      // a bare newline (Enter at a prompt) is valid input, so only emptiness is refused, not whitespace
      stdin: (args) => {
        if (typeof args.data !== 'string' || args.data.length === 0) throw new Error('data must be a non-empty string');
        return bridge.preview('control', { action: 'stdin', data: args.data });
      },
      clear_logs: () => bridge.preview('control', { action: 'clearLogs' }),
      open_browser: () => bridge.preview('control', { action: 'openBrowser' }),
      close_browser: () => bridge.preview('control', { action: 'closeBrowser' }),
      configure: (args) => bridge.host('preview.configure', { config: args.config as HostInput<'preview.configure'>['config'], startNew: args.startNew === true }),
    },
    recipe: {
      /** Keeps the whole run recipe in the project's records and gives the host the config its start command means. */
      run: async (args) => {
        const { prove, ...given } = args as { prove?: boolean } & Record<string, unknown>;
        if (Object.keys(given).length === 0) throw new Error('say what changes: start, stop, url, content, backup or restore');
        const next: Record<string, unknown> = { ...recipes.read('run'), ...given };
        if (typeof next.start !== 'string' || next.start.trim() === '') throw new Error('Relay does not know how to run this project yet, so give its start command');
        await bridge.host('preview.configure', { config: legacyRecipeToConfig(next.start), startNew: prove === true });
        recipes.save('run', next, now());
        return { saved: Object.keys(given), started: prove === true };
      },
      /** Keeps the whole build recipe in the project's records; its test command becomes the project check. */
      build: async (args) => {
        if (Object.keys(args).length === 0) throw new Error('say what changes: install, test, link, copy, ports or data');
        for (const kind of ['copy', 'link'] as const) if (args[kind] !== undefined) validateRecipePaths(kind, args[kind]);
        if (args.test !== undefined) await settings['pipeline.tests']({ op: 'set', command: text(args, 'test') });
        recipes.save('build', { ...recipes.read('build'), ...args }, now());
        return { saved: Object.keys(args) };
      },
    },
    project: {
      /** How the host listens and signs people in (the token only as a hint), a Cloudflare team's certs checked, or a preview domain's wildcard route tested. */
      host_access: (args) => bridge.host('global.host.access', hostAccessInput(args)),
      /** The configured checks, baseline standing and detected checks; replaces every saved check when `checks` is given. */
      checks: (args) => settings['pipeline.tests'](args.checks === undefined ? { op: 'get' } : { op: 'set', checks: args.checks as ChecksToSet }),
      /** Reads the setup, or changes only the fields given (`null` clears machine or workspace setup). */
      setup_commands: (args) => {
        const changes = {
          ...(args.machineSetup === undefined ? {} : { machine: args.machineSetup as SetupChanges['machine'] }),
          ...(args.workspaceSetup === undefined ? {} : { workspaceCommand: args.workspaceSetup as string | null }),
          ...(args.localFiles === undefined ? {} : { localFiles: args.localFiles as string[] }),
        };
        return setup['project.setup'](Object.keys(changes).length === 0 ? { op: 'get' } : ({ op: 'set', ...changes } as RpcInput<'project.setup'>));
      },
      onboarding: (args) => {
        const act = text(args, 'onboarding');
        const mode = args.legacyMode as LegacyRelayMode | undefined;
        if (act !== 'setLegacyMode') {
          if (mode !== undefined) throw new Error('legacyMode goes with setLegacyMode');
          return onboarding['project.onboarding']({ op: act === 'status' ? 'get' : (act as 'complete' | 'dismiss') });
        }
        if (mode === undefined) throw new Error('setLegacyMode needs legacyMode');
        return onboarding['project.onboarding']({ op: 'setLegacyMode', mode });
      },
      rename: (args) => bridge.host('global.projects.rename', { projectId, name: text(args, 'name') }),
      icon: (args) => {
        const op = text(args, 'iconAction') as 'set' | 'detect' | 'clear';
        if (op === 'set') return bridge.host('global.projects.setIcon', { op, projectId, path: text(args, 'path') });
        if (args.path !== undefined) throw new Error('path goes with iconAction "set"');
        return bridge.host('global.projects.setIcon', { op, projectId });
      },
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
    /**
     * The host's subscriptions and workflows as it last pushed them; what a subscription can be added from, and the
     * host's live settings and host-wide token usage (neither pushed to engines), only when asked.
     */
    ai_tools: async (args) => {
      const include = (args.include as readonly string[] | undefined) ?? ['subscriptions', 'workflows'];
      const fromHost = include.includes('presets') || include.includes('registry') ? await bridge.host('global.subscriptions.registry', {}) : null;
      const hostSettings = include.includes('settings') ? await bridge.host('global.settings.get', {}) : null;
      const usage = include.includes('usage') ? await bridge.host('global.usage.summary', RPC_CATALOG['global.usage.summary'].input.parse(defined({ days: args.usageDays }))) : null;
      const parts: Record<string, unknown> = { ...listed(places.snapshots(), args.includeBriefs === true), ...fromHost, ...hostSettings, usage };
      return { ...Object.fromEntries(include.map((part) => [part, parts[part]])), ...(fromHost === null ? {} : { fetchedAt: fromHost.fetchedAt }) };
    },
    workflow: {
      /** Saves a whole workflow, held to the efforts its subscriptions offer. */
      save: async (args) => {
        const { quota, workflows } = places.snapshots();
        const workflow = withNulls(args.workflow as Workflow, workflows?.workflows);
        const problems = effortProblems(workflow, quota?.subscriptions ?? []);
        if (problems.length > 0) throw new Error(problems.join('; '));
        return bridge.host('global.workflows.change', { op: 'save', workflow, ...scopeOf(args, projectId) });
      },
      reset: (args) => bridge.host('global.workflows.change', { op: 'reset', slug: text(args, 'slug') }),
      /** Runs a playbook on the objective, its card in the caller's chat; Lead started it, so Lead is mailed how it ends. */
      run: (args, caller) => places.pipeline['pipeline.runWorkflow'](RPC_CATALOG['pipeline.runWorkflow'].input.parse({
        slug: text(args, 'slug'), objective: text(args, 'objective'), sessionId: caller.sessionId, initiatedBy: 'lead', model: args.model,
      })),
      stop: (args) => places.pipeline['pipeline.stop'](RPC_CATALOG['pipeline.stop'].input.parse({ target: 'run', runId: text(args, 'runId'), actor: 'lead' })),
      ...abTestActions(places.pipeline['pipeline.abTest']),
      ...triggerActions(places.triggers),
    },
    subscription: subscriptionActions(bridge),
    remote_workers: workerActions(bridge),
    integration: { ...integrationActions(bridge), ...mcpActions(bridge), ...bindingActions(settings['integrations.bindings']) },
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
 * `workflow` as the host takes it: a step's role, adapter or either time limit left out is none (null), and a model's effort
 * `default` (the runner's own) is stored as none, as the workflow editor stores it. A step saved without a `brief`
 * keeps the one already saved (so a round trip of `ai_tools` output, which leaves briefs out, never wipes playbooks);
 * a blank `brief` clears it.
 */
function withNulls(workflow: Workflow, saved: readonly Workflow[] | undefined): Workflow {
  const savedSteps = saved?.find((each) => each.slug === workflow.slug)?.steps;
  const withBrief = (each: WorkflowStep): WorkflowStep => {
    const { brief, ...rest } = each;
    const kept = brief === undefined ? savedSteps?.find((old) => old.step_name === each.step_name)?.brief : brief.trim() === '' ? undefined : brief;
    return kept === undefined ? rest : { ...rest, brief: kept };
  };
  const slot = ({ effort, ...rest }: WorkflowStep['models'][number]) => (effort === undefined || effort === 'default' ? rest : { ...rest, effort });
  const step = (each: Partial<WorkflowStep> & Omit<WorkflowStep, 'role' | 'adapter' | 'timeout_ms' | 'idle_timeout_ms'>): WorkflowStep =>
    ({ ...each, models: each.models.map(slot), role: each.role ?? null, adapter: each.adapter ?? null, timeout_ms: each.timeout_ms ?? null, idle_timeout_ms: each.idle_timeout_ms ?? null });
  return { ...workflow, steps: workflow.steps.map((each) => step(withBrief(each))) };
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
    add: (args) => change({ op: 'add', id: id(args), label: text(args, 'label'), providerKey: text(args, 'providerKey'), launch: launchOf(args), toolBridge: args.toolBridge }),
    edit: (args) => change({ op: 'edit', id: named(args), label: args.label, providerKey: args.providerKey, launch: launchOf(args), toolBridge: args.toolBridge }),
    refresh_usage: (args) => change({ op: 'refreshUsage', id: id(args), force: args.force }),
    check_updates: (args) => change({ op: 'checkUpdates', id: id(args) }),
    update: (args) => change({ op: 'update', id: named(args), targetVersion: args.targetVersion }),
    carry_on: (args) => change({ op: 'carryOn', id: id(args) }),
    sign_in: async (args) => {
      const result = await bridge.host('global.subscriptions.signIn', { op: 'start', id: named(args), ...defined({ methodId: args.methodId as string | undefined }) });
      if (result.flow?.interaction?.kind === 'browser_code') {
        return { ...result, next: 'Share the sign-in URL with the owner; they must paste the one-time code in System → Subscriptions (never in chat).' };
      }
      return result;
    },
    cancel_sign_in: (args) => bridge.host('global.subscriptions.signIn', { op: 'cancel', id: named(args) }),
    sign_out: (args) => bridge.host('global.subscriptions.signIn', { op: 'logout', id: named(args) }),
    clear_secret: (args) => bridge.host('global.subscriptions.signIn', { op: 'clearSecret', id: named(args), envKey: text(args, 'envKey') }),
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
      const { testResult } = await call({ op: 'test', id: id(args), ...defined({ image: args.image as string | undefined, images: args.images as string[] | undefined }) });
      return { testResult };
    },
  };
}

type McpConfig = Extract<HostInput<'integrations.mcp'>, { op: 'add' }>['config'];
type McpScope = NonNullable<Extract<HostInput<'integrations.mcp'>, { op: 'add' }>['defaultScope']>;
const OWNER_MCP_NEXT = 'Ask the owner to add any header token, OAuth sign-in or local command in System → Integrations; none is ever given to Lead.';

/**
 * The stored header names an edit re-sends for the target sign-in mode: none under `none` (headers need the Headers
 * or OAuth mode), and no `Authorization` under `oauth` (OAuth supplies it), mirroring the server's own checks.
 */
function keptHeaders(entries: readonly { kind: string; key: string }[], authMode: Extract<McpConfig, { transport: 'http' }>['authMode']): { key: string }[] {
  if (authMode === 'none') return [];
  return entries
    .filter((entry) => entry.kind === 'header' && !(authMode === 'oauth' && entry.key.toLowerCase() === 'authorization'))
    .map((entry) => ({ key: entry.key }));
}

/**
 * `integration`'s external MCP actions, over `integrations.mcp` and `integrations.mcpBindings`. Lead manages HTTP
 * servers only: no credential, sign-in or command is taken, and an edit re-sends the stored header names without values.
 */
function mcpActions(bridge: HostBridge): Record<string, ToolHandler> {
  const mcp = (input: HostInput<'integrations.mcp'>) => bridge.host('integrations.mcp', input);
  const id = (args: Args): string => text(args, 'serverId');
  const scope = (args: Args) => defined({ defaultScope: args.scope as McpScope | undefined });
  return {
    mcp_list: async () => ({ servers: (await mcp({ op: 'list' })).servers }),
    mcp_add: async (args) => {
      const config: McpConfig = { transport: 'http', url: text(args, 'url'), authMode: text(args, 'authMode') as 'none' | 'oauth' };
      const { server } = await mcp({ op: 'add', name: text(args, 'name'), config, ...scope(args) });
      return { server, next: OWNER_MCP_NEXT };
    },
    mcp_edit: async (args) => {
      const stored = async () => (await mcp({ op: 'list' })).servers.find((each) => each.id === id(args)) ?? fail(`No MCP server ${id(args)}`);
      let config: McpConfig | undefined;
      if (args.url !== undefined || args.authMode !== undefined) {
        const was = await stored();
        if (was.transport !== 'http') fail('A local command server is changed by the owner in System → Integrations');
        const authMode = (args.authMode as 'none' | 'oauth' | undefined) ?? was.authMode;
        const headers = keptHeaders(was.entries, authMode);
        config = {
          transport: 'http', url: (args.url as string | undefined) ?? was.url ?? fail('url must be given'),
          authMode, ...(headers.length > 0 ? { headers } : {}),
        };
      }
      const { server } = await mcp({ op: 'edit', id: id(args), ...defined({ name: args.name as string | undefined, config }), ...scope(args) });
      return { server, next: OWNER_MCP_NEXT };
    },
    mcp_test: async (args) => ({ testResult: (await mcp({ op: 'test', id: id(args) })).testResult }),
    mcp_sign_out: async (args) => ({ server: (await mcp({ op: 'oauthDisconnect', id: id(args) })).server }),
    mcp_bindings: () => bridge.host('integrations.mcpBindings', { op: 'get' }),
    mcp_enable: (args) => bridge.host('integrations.mcpBindings', {
      op: 'set', serverId: id(args), enabled: args.enabled === true, ...defined({ scope: args.scope as McpScope | undefined }),
    }),
  };
}

/**
 * `remote_workers`' actions that need no card, each one `global.workers` op as Server Settings sends it. `pair` is `approvalTools`'.
 */
function workerActions(bridge: HostBridge): Record<string, ToolHandler> {
  const call = (input: Record<string, unknown>) => bridge.host('global.workers', RPC_CATALOG['global.workers'].input.parse(defined(input)));
  return {
    list: () => call({ op: 'list' }),
    set_paused: (args) => call({ op: 'setPaused', workerId: args.workerId, paused: args.paused }),
    revoke: (args) => call({ op: 'revoke', workerId: args.workerId }),
    deny_join: (args) => call({ op: 'denyJoin', requestId: args.requestId }),
    sign_in: (args) => call({ op: 'signIn', workerId: args.workerId, tool: args.aiTool, methodId: args.methodId }),
    cancel_sign_in: (args) => call({ op: 'signInCancel', workerId: args.workerId, tool: args.aiTool }),
    sign_out: (args) => call({ op: 'signOut', workerId: args.workerId, tool: args.aiTool }),
    update: async (args) => (await call({ op: 'update', workerId: args.workerId })).updateResult,
    reprobe: (args) => call({ op: 'reprobe', workerId: args.workerId }),
    provision_local: (args) => call({ op: 'provisionLocal', tools: args.tools }),
    reprobe_local: () => call({ op: 'reprobeLocal' }),
    // the procedure's own schema refuses a tool that cannot be installed
    install_tool: async (args) => (await call({ op: 'installTool', workerId: args.workerId, tool: args.aiTool })).installResult,
    provision: async (args) => (await call({ op: 'provision', workerId: args.workerId, tools: args.tools })).provisionResult,
    drop_admin: async (args) => (await call({ op: 'dropAdmin', workerId: args.workerId })).adminResult,
    set_labels: (args) => call({ op: 'setLabels', workerId: args.workerId, labels: args.labels }),
    set_ignored_tools: (args) => call({ op: 'setIgnoredTools', workerId: args.workerId, tools: args.ignoredTools }),
    logs: async (args) => (await call({ op: 'logs', workerId: args.workerId, lines: args.lines })).logs,
  };
}

type SavedCompanion = { readonly id: string; readonly verifyCommand?: string };

/**
 * A companion's `verifyCommand` runs as a shell command in the host's release sidecar, so only the owner sets it, in Project
 * Settings. Lead's bind may carry a saved one over (and leaves it be when it names the companion without one), never add or change one.
 */
function withOwnerVerifyCommands(companions: unknown, saved: readonly SavedCompanion[]): unknown {
  if (!Array.isArray(companions)) return companions;
  const owned = new Map(saved.map(({ id, verifyCommand }) => [id, verifyCommand]));
  return companions.map((item: unknown) => {
    // Not an object: left for the schema parse to report.
    if (typeof item !== 'object' || item === null) return item;
    const entry = item as Record<string, unknown>;
    const kept = owned.get(String(entry.id));
    if (entry.verifyCommand === undefined) return kept === undefined ? entry : { ...entry, verifyCommand: kept };
    if (typeof entry.verifyCommand !== 'string' || entry.verifyCommand.trim() !== kept) {
      fail(`Only the owner sets a companion's verifyCommand, as it runs a shell command on the host: ask them to configure it for ${JSON.stringify(entry.id)} in Project Settings → Pipeline`);
    }
    return entry;
  });
}

/** `integration`'s Area actions, each one `integrations.bindings` op as the project settings send it. */
function bindingActions(bindings: RpcHandlerMap['integrations.bindings']): Record<string, ToolHandler> {
  const input = RPC_CATALOG['integrations.bindings'].input;
  const savedCompanions = async (): Promise<readonly SavedCompanion[]> => {
    const { target, source } = (await bindings({ op: 'get' })).deployment;
    return source === 'saved' && 'companions' in target ? target.companions ?? [] : [];
  };
  return {
    bindings: () => bindings({ op: 'get' }),
    bind: async (args) => bindings(input.parse({
      op: 'save',
      binding: defined({
        area: args.area, integrationKey: args.integrationKey, connectionId: args.connectionId, mode: args.mode, command: args.command,
        registry: args.registry, image: args.image, dockerfile: args.dockerfile, context: args.context, githubRelease: args.githubRelease,
        companions: Array.isArray(args.companions) ? withOwnerVerifyCommands(args.companions, await savedCompanions()) : args.companions,
      }),
    })),
    unbind: (args) => bindings(input.parse({ op: 'reset', area: args.area })),
  };
}

/** The subscriptions and workflows as the host last pushed them; null for one not pushed yet. */
function listed(snapshots: Readonly<Snapshots>, includeBriefs: boolean): Record<string, unknown> {
  const stored = snapshots.workflows?.workflows ?? null;
  // Shallow clones: the pushed snapshot keeps its briefs for every other reader.
  const workflows = includeBriefs || stored === null ? stored
    : stored.map((workflow) => ({ ...workflow, steps: workflow.steps.map(withoutBrief) }));
  return { subscriptions: snapshots.quota?.subscriptions ?? null, workflows };
}

function withoutBrief<T extends { readonly brief?: string }>(step: T): Omit<T, 'brief'> {
  const copy: Omit<T, 'brief'> & { brief?: string } = { ...step };
  delete copy.brief;
  return copy;
}
