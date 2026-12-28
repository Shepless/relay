import { INBOX_ALERT_KEYS, type InboxAlertKey } from '../inbox-policy';
import { CHECK_TRIAL_OUTCOMES } from '../checks';
import { environmentArch, environmentOs, machineLabels } from '../environment';
import { array, boolean, discriminated, literal, nullable, number, object, oneOf, optional, refine, string, type Infer, type Schema } from '../schema';
import { WORKER_ADMIN_STATES, WORKER_AI_TOOLS, WORKER_INSTALLABLE_AI_TOOLS, WORKER_LIMITS, workerCapabilities, workerFleetFields, workerIgnoredTools, workerId, workerLogCount, workerLogFields, workerName, workerProvisionResults, workerProvisionTools, workerTelemetry } from '../worker';
import { count, done, name, none, pressureLevel, procedure, runner, stepSlotConfig, timestamp, workflowDefinition, workflowSchema } from './common';
import { AI_DOC_FILES, legacyRelaySchema } from './project';
import { launchConfigSchema, registryAgentSchema, subscriptionAuthFlowSchema, subscriptionPresetSchema, subscriptionSchema, toolBridgeSchema } from './subscriptions';

export const USAGE_ROLES = ['lead', 'delivery', 'playbook', 'other'] as const;
const INSTALLABLE_AI_CLIS = ['claude', 'codex', 'copilot', 'agy'] as const;
const usageRole = oneOf(USAGE_ROLES);
// `oneOf` takes strings only, so the three windows are checked by value.
const usageDays = refine(
  number({ integer: true }),
  (v): string | null => (v === 7 || v === 30 || v === 90 ? null : 'expected 7, 30 or 90'),
) as Schema<7 | 30 | 90>;

const usageCounters = {
  turns: count,
  inputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  outputTokens: count,
  costUsd: number({ min: 0 }),
  partialTurns: count,
  /** Cache reads over what cache-reporting turns read, wrote or sent fresh; null when no turn reported cache use. */
  cacheHitRate: nullable(number({ min: 0, max: 1 })),
};

const usageSummary = object({
  days: usageDays,
  sinceDayUtc: name,
  untilDayUtc: name,
  totals: object(usageCounters),
  bySubscription: array(object({
    subscriptionId: name,
    label: string(),
    providerKey: runner,
    ...usageCounters,
    byModel: array(object({ model: nullable(string()), ...usageCounters })),
  })),
  byProject: array(object({ projectId: name, projectName: string(), ...usageCounters })),
  byRole: array(object({ role: usageRole, ...usageCounters })),
  daily: array(object({
    dayUtc: name,
    ...usageCounters,
    bySubscription: array(object({ subscriptionId: name, inputTokens: count, outputTokens: count, cacheReadTokens: count, cacheWriteTokens: count })),
  })),
});

const notify = optional(boolean());
/** One switch per Inbox type, its name starting with the priority it is grouped under. */
const inboxAlerts = Object.fromEntries(INBOX_ALERT_KEYS.map((key) => [key, notify])) as Record<InboxAlertKey, typeof notify>;
/** The most cores a governor setting may name: past any real host, so a typo cannot store an absurd number. */
const MAX_CORES = 1024;

/**
 * The server's resource governor as it stands: how pressed the host is, the cores it partitions (headroom kept for the
 * server and engines, disjoint `test` slots, the shared `agent` pool), each lease kind's held, waiting and cap, and the
 * projects that held or waited on leases in the last hour, from a bounded in-memory window (never `project.db`).
 */
const governor = object({
  pressure: pressureLevel,
  usableCores: count,
  reservedCores: count,
  testSlots: count,
  /** Cores pinned to each test slot, and in the shared agent pool. */
  coresPerTestSlot: optional(count),
  agentPoolCores: optional(count),
  /** The host's unpressed `agent` cap: the most slices a project may be set to build at once. */
  agentCap: optional(count),
  /** Slices one project builds at once: what the host sizes by itself, and what applies with the owner's override. */
  autoMaxParallelSlices: optional(count),
  maxParallelSlices: optional(count),
  leases: array(object({ kind: oneOf(['agent', 'chat', 'test']), active: count, waiting: count, cap: count })),
  projects: array(object({
    projectId: name,
    activeLeases: count,
    waitingLeases: count,
    /** Lease time held, waited and the wait timeouts over the last hour. */
    heldMs1h: count,
    waitMs1h: count,
    waitTimeouts1h: count,
  })),
});

export const TINTS = ['original', 'obsidian', 'zinc', 'slate', 'pitch', 'ash', 'pine'] as const;
type Tint = (typeof TINTS)[number];
const legacyTints: Readonly<Record<string, Tint>> = { graphite: 'ash', espresso: 'ash', carbon: 'pitch', midnight: 'slate', forest: 'pine' };

const currentTint = oneOf(TINTS);
const resolveTintAlias = (value: unknown): unknown =>
  typeof value === 'string' && Object.hasOwn(legacyTints, value) ? legacyTints[value] : value;

/** The v2 importer validates saved settings through this RPC. Only known aliases may bypass the current spelling. */
const settingsTint: Schema<Tint> = {
  optional: false,
  check: (value, path) => currentTint.check(resolveTintAlias(value), path),
  safeParse: (value) => currentTint.safeParse(resolveTintAlias(value)),
  parse: (value) => currentTint.parse(resolveTintAlias(value)),
};

/** Unreadable preferences on disk or in local storage fall back to the default. */
export function normalizeTint(value: unknown): Tint {
  const result = settingsTint.safeParse(value);
  return result.ok ? result.value : 'original';
}

/**
 * Relay's own settings, one typed object: what `get` answers and what `set` changes (a field left out is left as it is).
 * Models are chosen per workflow step, so the only ones here are the Lead chat's default and the Architecture review
 * overrides (null: not set), beside the usage percent at which work spills sideways to another subscription.
 */
const settings = object({
  theme: optional(settingsTint),
  accent: optional(oneOf(['violet', 'amber', 'sky', 'emerald', 'rose', 'silver'])),
  notify,
  notifyEvents: optional(
    object({
      questions: notify,
      failures: notify,
      usageLimit: notify,
      releaseReady: notify,
      milestoneReleased: notify,
      sliceCompleted: notify,
      updateAvailable: notify,
      previewFailed: notify,
      leadReplied: notify,
      highLoad: notify,
      ...inboxAlerts,
    }),
  ),
  leadDefault: optional(nullable(stepSlotConfig)),
  /** The model that runs Architecture reviews; null (not set) runs them on the Lead default. */
  architectureModel: optional(nullable(stepSlotConfig)),
  /** The model that runs Deep audits; null (not set) runs them on `architectureModel`. */
  architectureDeepModel: optional(nullable(stepSlotConfig)),
  /** The model that reads source files during a Deep audit; null (not set) uses the Deep audit's own model. */
  architectureReaderModel: optional(nullable(stepSlotConfig)),
  spillWatermarkPercent: optional(number({ integer: true, min: 1, max: 100 })),
  /**
   * The resource governor's core partition: cores kept back for the server, how many disjoint test slots, and cores
   * pinned to each. Null lets the governor size it from the host's cores; the governor clamps any value to the host.
   */
  governorReservedCores: optional(nullable(number({ integer: true, min: 0, max: MAX_CORES }))),
  governorTestSlots: optional(nullable(number({ integer: true, min: 1, max: MAX_CORES }))),
  governorCoresPerTest: optional(nullable(number({ integer: true, min: 1, max: MAX_CORES }))),
  /** Slices one project builds at once; null is the host's own figure, and the governor clamps any value to its agent cap. */
  governorMaxParallelSlices: optional(nullable(number({ integer: true, min: 1, max: MAX_CORES }))),
  /** The registry connection Relay's own self-update reads and pulls its image with; null pulls anonymously. */
  updateConnectionId: optional(nullable(name)),
});

const listenMode = oneOf(['local', 'network']);
const authMode = oneOf(['local', 'token', 'cloudflare']);
const port = number({ integer: true, min: 1, max: 65_535 });
const cloudflareConfig = object({ teamDomain: string(), audience: array(name), allowedEmails: array(name) });
/** How the host listens and who it lets in, as the Access panel shows it: a token only as a hint, never the raw value. */
const hostAccessView = object({
  listenMode,
  bindHost: name,
  port,
  authMode,
  tokenHint: nullable(name),
  activeSessionCount: count,
  cloudflare: nullable(cloudflareConfig),
  previewDomain: nullable(name),
  /** What the environment fixes (and so the panel shows read-only), with the variables that fix it. */
  envManaged: object({ any: boolean(), port: boolean(), host: boolean(), cloudflare: boolean(), previewDomain: boolean(), vars: array(name) }),
});

const installMode = oneOf(['native-systemd', 'native-launchd', 'native-direct', 'homebrew', 'docker']);
const toolState = oneOf(['ready', 'needs_auth', 'not_running', 'missing']);
/** One probed command-line tool: whether it runs, what it said, and (an AI CLI on a fresh install) that Relay added its subscription. */
const hostToolStatus = object({ installed: boolean(), state: toolState, version: nullable(string()), detail: nullable(string()), autoAdded: optional(boolean()) });
const dockerStatus = object({ installed: boolean(), state: toolState, version: nullable(string()), daemonRunning: boolean(), composeAvailable: boolean(), viaSidecar: boolean(), detail: nullable(string()) });
const hostCapabilities = object({ claude: hostToolStatus, codex: hostToolStatus, agy: hostToolStatus, copilot: optional(hostToolStatus), git: hostToolStatus, gh: hostToolStatus, docker: dockerStatus });
const serviceStatus = object({ mode: installMode, installed: boolean(), enabled: boolean(), running: boolean(), unitName: nullable(name) });
const onboardingState = object({ required: boolean(), dismissedAt: nullable(timestamp), initialPath: nullable(string()) });

/**
 * What the `host` view and `global.server.status` both say of how this host is installed and what it can reach; every
 * field is optional so a server that cannot tell leaves it out.
 */
export const hostFacts = {
  installMode: optional(installMode),
  service: optional(serviceStatus),
  onboarding: optional(onboardingState),
  capabilities: optional(object({ gh: hostToolStatus, docker: dockerStatus })),
  updateInfo: optional(object({ checkedAt: nullable(timestamp), releaseNotesUrl: nullable(string()), updating: boolean(), stage: nullable(string()) })),
};

/** The owner's part of adding a project: what Relay found looks right or is changed, the plan in or out, add, cancel, and the answers to failing tests. */
const addingAction = oneOf(['run-ok', 'run-save', 'test-save', 'plan-in', 'plan-out', 'add', 'cancel', 'retry', 'fix-slice', 'no-tests', 'output']);
const addingText = optional(string());


/** What the add-project wizard reviewed, written into the new project as it is added; a field left out is left at its default. */
const projectSetup = object({
  targetBranch: optional(name),
  checks: optional(array(object({ cwd: optional(string()), command: name }))),
  /** Copy the repository's `.env*` files into slice worktrees. */
  copyEnvFiles: optional(boolean()),
  /** The AI tool instruction file whose text becomes the project's House rules. */
  importAiDoc: optional(oneOf(AI_DOC_FILES)),
  legacyRelayMode: optional(oneOf(['modernize', 'ignore', 'keep'])),
  enableArchitecture: optional(boolean()),
  startOnboarding: optional(boolean()),
});
export type ProjectSetupInput = Infer<typeof projectSetup>;

/** What a valid `relay.environment.json` asks of a machine. */
export const environmentAsks = { os: array(environmentOs), arch: optional(array(environmentArch)), requires: optional(array(name)), setup: optional(name) };

/** What a repository's `relay.environment.json` asks for, or why it cannot be used. */
const inspectedEnvironment = discriminated(
  'status',
  object({ status: literal('valid'), ...environmentAsks }),
  object({ status: literal('invalid'), reason: name }),
);
export type InspectedEnvironment = Infer<typeof inspectedEnvironment>;

/** Where a workflow is defined: `global` for the host's own, `project` for one project's override of it. */
const scope = { projectId: optional(name) };

export const PROJECT_ICON_MIMES = ['image/png', 'image/svg+xml', 'image/webp', 'image/jpeg', 'image/x-icon'] as const;

/** Host-wide: workflows, projects, the server itself, settings and runner subscriptions. Answered from `global.db`. */
export const GLOBAL_PROCEDURES = {
  /**
   * The host's workflows, or, given a project, the ones it runs: its overrides (`scope: 'project'`) and the host's
   * workflows it inherits.
   */
  'global.workflows.list': procedure(
    object(scope),
    object({ workflows: array(object({ workflow: workflowSchema, scope: oneOf(['global', 'project']), overridden: boolean() })) }),
  ),
  /** Saves a workflow (or a project's override of one), removes a custom one or an override, or resets a built-in one. */
  'global.workflows.change': procedure(
    discriminated(
      'op',
      object({ op: literal('save'), ...scope, workflow: workflowDefinition }),
      object({ op: literal('remove'), ...scope, slug: name }),
      object({ op: literal('reset'), ...scope, slug: name }),
    ),
    done,
  ),
  /** Swaps one model for another in every step that lists it: host-wide and in every override, or in one project's overrides. */
  'global.workflows.replaceModel': procedure(
    object({ from: object({ runner, model: name }), to: stepSlotConfig, ...scope }),
    object({ updatedSlots: count, affectedWorkflows: array(name) }),
  ),
  /**
   * Starts adding a project from a folder, a clone or a new blank repository (`init`), then carries it through with
   * the owner's actions; `said` is Relay's answer to one.
   */
  'global.projects.add': procedure(
    discriminated(
      'op',
      object({ op: literal('folder'), path: name, setup: optional(projectSetup) }),
      object({ op: literal('clone'), url: name, folder: optional(name), branch: optional(name), setup: optional(projectSetup) }),
      object({ op: literal('init'), path: name, name: optional(name), branch: optional(name), setup: optional(projectSetup) }),
      object({ op: literal('act'), action: addingAction, start: addingText, stop: addingText, url: addingText, command: addingText }),
    ),
    object({ projectId: nullable(name), said: nullable(string()) }),
  ),
  /**
   * The folder picker: lists or makes a folder, inspects a repository, clones one into the projects folder without
   * adding it (`clone`, answered with its inspection), or deletes such a clone again (`discardClone`). `trial` runs
   * each check the repository suggests once, in place, and answers how each ended; `checks` is the list the owner
   * reviewed, and nothing runs (`conflict`) unless the repository still suggests exactly that. On a computer the
   * environment file's `os`/`arch` rule out, nothing runs and `trials` is empty.
   */
  'global.projects.browse': procedure(
    discriminated(
      'op',
      object({ op: literal('list'), path: name }),
      object({ op: literal('mkdir'), path: name }),
      object({ op: literal('inspect'), path: name }),
      object({ op: literal('clone'), url: name, folder: optional(name), branch: optional(name) }),
      object({ op: literal('discardClone'), path: name }),
      object({ op: literal('trial'), path: name, checks: array(object({ cwd: name, command: name })) }),
    ),
    object({
      path: name,
      /** The host user's home folder, where `~` leads. */
      homeDir: optional(name),
      /** Whether `path` holds a `.git`, read without running git. */
      isGitRepo: optional(boolean()),
      /** Whether `path` is already a project. */
      alreadyAdded: optional(boolean()),
      /** Whether the repository at `path` has a legacy `.relay/` folder. */
      hasLegacyRelay: optional(boolean()),
      entries: array(object({ name, isDir: boolean(), isGitRepo: optional(boolean()), alreadyAdded: optional(boolean()), hasLegacyRelay: optional(boolean()) })),
      /** Only for `inspect` and `clone`: what the git repository at `path` is, read from its manifest. */
      inspection: optional(
        object({
          path: name,
          name,
          branch: nullable(name),
          /** Every detected check: the root's, then its subfolders' by folder, each fastest to fail first; [] when none. */
          detectedChecks: array(object({ cwd: name, command: name })),
          /** The repository's local branches, the checked-out one always among them; a long list is cut. */
          branches: array(name),
          /** Its gitignored `.env*` files, as paths within it. */
          envFiles: array(name),
          /** Which of the AI tool instruction files it has at its root. */
          aiDocFiles: array(oneOf(AI_DOC_FILES)),
          legacyRelay: nullable(legacyRelaySchema),
          /** Absent when the repository has no environment file; its setup script is never run here. */
          environment: optional(inspectedEnvironment),
        }),
      ),
      /** Only for `trial`: how each detected check ended. */
      trials: optional(array(object({ cwd: name, command: name, outcome: oneOf(CHECK_TRIAL_OUTCOMES) }))),
    }),
  ),
  /**
   * The project's custom icon (PNG, SVG, WebP, JPEG or ICO, at most 256 KB): taken from a file of its repository
   * (`set`), from uploaded bytes (base64), found in the repository (`detect`; unchanged when none is found) or removed
   * (`clear`). Answers where it is now served, null for none.
   */
  'global.projects.setIcon': procedure(
    discriminated(
      'op',
      object({ op: literal('set'), projectId: name, path: name }),
      object({ op: literal('upload'), projectId: name, data: name, mime: oneOf(PROJECT_ICON_MIMES) }),
      object({ op: literal('detect'), projectId: name }),
      object({ op: literal('clear'), projectId: name }),
    ),
    object({ iconUrl: nullable(name) }),
  ),
  /** Renames a project (never its folder or ID): trimmed, 1 to 80 characters. Answers the running preview's address, which follows the name. */
  'global.projects.rename': procedure(object({ projectId: name, name: name }), object({ name: name, previewUrl: optional(nullable(name)) })),
  'global.projects.remove': procedure(object({ projectId: name, deleteFiles: boolean() }), done),
  'global.projects.restartEngine': procedure(object({ projectId: name }), done),
  /** Snapshots of a project's own records (`project.db`): list, take one, or restore one; each answers the list. */
  'global.projects.backups': procedure(
    discriminated(
      'op',
      object({ op: literal('list'), projectId: name }),
      object({ op: literal('create'), projectId: name }),
      object({ op: literal('restore'), projectId: name, backupId: name }),
    ),
    object({ backups: array(object({ id: name, at: timestamp, bytes: count })) }),
  ),
  /** The server's version, uptime and update, and the host's live load: CPU since the last ask, memory, disk and engines. */
  'global.server.status': procedure(
    none,
    object({
      version: name,
      uptimeMs: count,
      updateAvailable: nullable(name),
      diskFreeBytes: count,
      cpu: optional(object({ percent: number({ min: 0, max: 100 }), load1m: number({ min: 0 }), cores: count })),
      memory: optional(object({ usedBytes: count, totalBytes: count, rssBytes: count })),
      disk: optional(object({ freeBytes: count, totalBytes: count, usedBytes: count })),
      engines: optional(object({ active: count, total: count })),
      mediaTools: optional(object({ ffmpeg: boolean(), ffprobe: boolean(), transcriber: nullable(name) })),
      governor: optional(governor),
      /** The host's configured local Docker registry (`RELAY_REGISTRY`) as `host[:port]`; omitted when none is set. */
      localRegistry: optional(name),
      /** The folder new clones land in (`RELAY_PROJECTS_DIR`); omitted when the host has none. */
      projectsDir: optional(name),
      ...hostFacts,
    }),
  ),
  /** The host-wide house rules every project's agents follow (`<home>/rules.md`), read or replaced; none yet reads as empty. */
  'global.rules': procedure(
    discriminated('op', object({ op: literal('get') }), object({ op: literal('set'), content: string() })),
    object({ content: string() }),
  ),
  /**
   * How the host listens and signs people in: read it, change it (a field left out is kept), test a Cloudflare team's
   * certs, test that a preview domain's wildcard route reaches this server, or reveal or rotate the access token (the raw token comes back only for those two, and only to the owner).
   */
  'global.host.access': procedure(
    discriminated(
      'op',
      object({ op: literal('get') }),
      object({ op: literal('set'), listenMode: optional(listenMode), port: optional(port), authMode: optional(authMode), cloudflare: optional(cloudflareConfig), previewDomain: optional(nullable(string())) }),
      object({ op: literal('revealToken') }),
      object({ op: literal('rotateToken') }),
      object({ op: literal('testCloudflareCerts'), teamDomain: name }),
      object({ op: literal('testPreviewRoute'), domain: name }),
    ),
    object({
      access: hostAccessView,
      token: optional(name),
      certTest: optional(object({ ok: boolean(), url: string(), keyCount: optional(count), error: optional(string()) })),
      previewRouteTest: optional(object({ ok: boolean(), url: string(), status: optional(count), error: optional(string()) })),
    }),
  ),
  /**
   * What this host has installed (the three AI CLIs, git, gh, Docker), how Relay is installed and run, and whether the
   * first-run wizard is due. `probe` answers a cached scan (`refresh` scans again); `autoAdd` signs a fresh install's
   * ready AI CLIs up as subscriptions, and `dismissOnboarding` ends the wizard: both are the owner's alone, as is
   * `installCli`, which installs the chosen AI CLIs into Relay's own tools folder and answers each one's outcome.
   */
  'global.host.environment': procedure(
    discriminated(
      'op',
      object({ op: literal('probe'), refresh: optional(boolean()), autoAdd: optional(boolean()) }),
      object({ op: literal('dismissOnboarding') }),
      object({ op: literal('installCli'), clis: refine(array(oneOf(INSTALLABLE_AI_CLIS)), (clis) => (clis.length > 0 ? null : 'expected at least one CLI')) }),
    ),
    object({
      probedAt: timestamp,
      capabilities: hostCapabilities,
      installMode,
      service: serviceStatus,
      onboarding: onboardingState,
      installResults: optional(array(object({ cli: oneOf(INSTALLABLE_AI_CLIS), ok: boolean(), error: nullable(string()) }))),
    }),
  ),
  /**
   * The remote worker machines, shared by every project and balanced automatically: list them, issue a pairing code, revoke one, set a Linux or macOS machine up over SSH, approve or deny
   * one asking to join, sign one of its AI tools in (`signIn`, `signInCode` with the owner's one-time code,
   * `signInCancel`), sign one out (`signOut`), pause or resume one (`setPaused`), label a worker or this computer (`setLabels`), probe an online one again (`reprobe`) or read its daemon's recent log lines (`logs`), or install an AI tool on it (`installTool`), install every missing base tool or the named ones (`provision`), or switch it to this server's release (`update`). Every op answers the state as it now stands (`requests` waiting, `setups` run or running since the
   * server started); `pairing` comes back only from `pair`, `logs` only from `logs`, `installResult` only from `installTool`, `provisionResult` only from `provision`, `adminResult` only from `dropAdmin`, `updateResult` only from `update`. No answer ever holds a worker's credential.
   */
  'global.workers': procedure(
    discriminated(
      'op',
      object({ op: literal('list') }),
      /** `serverUrl` is the address the worker machine reaches this server at, to complete the join command. */
      object({ op: literal('pair'), name: optional(workerName), serverUrl: optional(name) }),
      object({ op: literal('revoke'), workerId }),
      object({ op: literal('setPaused'), workerId, paused: boolean() }),
      /** Replaces a machine's labels: the worker's, or this computer's when `workerId` is left out. */
      object({ op: literal('setLabels'), workerId: optional(workerId), labels: machineLabels }),
      /** Replaces the AI tools left signed out on a machine: the worker's, or this computer's when `workerId` is left out. */
      object({ op: literal('setIgnoredTools'), workerId: optional(workerId), tools: workerIgnoredTools }),
      /** `host` is `user@host` or an SSH alias known to the server's computer; setup runs in the background. */
      object({ op: literal('sshSetup'), host: name, name: optional(workerName), serverUrl: name }),
      object({ op: literal('approveJoin'), requestId: name }),
      object({ op: literal('denyJoin'), requestId: name }),
      object({ op: literal('signIn'), workerId, tool: oneOf(WORKER_AI_TOOLS), methodId: optional(name) }),
      object({ op: literal('signInCode'), workerId, tool: oneOf(WORKER_AI_TOOLS), code: name }),
      object({ op: literal('signInCancel'), workerId, tool: oneOf(WORKER_AI_TOOLS) }),
      /** Signs a tool out on the worker, then checks it really is. */
      object({ op: literal('signOut'), workerId, tool: oneOf(WORKER_AI_TOOLS) }),
      object({ op: literal('reprobe'), workerId }),
      object({ op: literal('logs'), workerId, lines: optional(workerLogCount) }),
      object({ op: literal('installTool'), workerId, tool: oneOf(WORKER_INSTALLABLE_AI_TOOLS) }),
      /** Installs what the worker is missing of `tools` (every base one when left out); takes minutes. */
      object({ op: literal('provision'), workerId, tools: optional(workerProvisionTools) }),
      /** Replaces Relay's old permanent admin rule on the worker with its marker. */
      object({ op: literal('dropAdmin'), workerId }),
      /** Has an idle worker switch to this server's release now; it restarts on success. */
      object({ op: literal('update'), workerId }),
      /** Installs what this computer is missing of `tools` (every base one when left out); takes minutes. */
      object({ op: literal('provisionLocal'), tools: optional(workerProvisionTools) }),
      /** Scans this computer's tools again. */
      object({ op: literal('reprobeLocal') }),
    ),
    object({
      /** The release this server runs: a worker on an older one is updated when idle. */
      serverVersion: string(),
      /** Relay's public SSH key, to authorize on a new machine before SSH setup; null when it cannot be made. */
      sshPublicKey: optional(nullable(string())),
      workers: array(object({
        id: workerId,
        name,
        status: oneOf(['offline', 'online', 'revoked']),
        /** Takes no new jobs until resumed; whatever it is running finishes. */
        paused: boolean(),
        /** What the owner says this machine has, such as hardware or a licence. */
        labels: array(string()),
        capabilities: nullable(workerCapabilities),
        /** The latest heartbeat's live load; null until the worker has reported one. */
        telemetry: nullable(workerTelemetry),
        createdAt: timestamp,
        lastSeenAt: nullable(timestamp),
        /** Jobs it is running now, and how many it runs at once (0 until it has reported its capabilities). */
        running: count,
        slots: count,
        /** Sign-ins under way or just ended on this worker. */
        signIns: array(object({ tool: oneOf(WORKER_AI_TOOLS), flow: subscriptionAuthFlowSchema })),
        /** Missing tools are being installed on it now. */
        provisioning: optional(boolean()),
        ...workerFleetFields,
      })),
      /** The newest version known for each AI tool this server tracks (what its subscriptions report as available, else current). */
      availableVersions: optional(array(object({ tool: oneOf(WORKER_INSTALLABLE_AI_TOOLS), version: refine(string(1), (v) => (v.length <= 100 ? null : 'too long')) }))),
      /** This computer as a worker: live load, what it can run, and whether tools are being installed on it now. */
      localHost: optional(object({
        name: refine(string(1), (v) => (v.length <= 64 ? null : 'too long')),
        version: refine(string(1), (v) => (v.length <= 64 ? null : 'too long')),
        running: count,
        slots: number({ integer: true, min: 1 }),
        telemetry: nullable(workerTelemetry),
        capabilities: nullable(workerCapabilities),
        provisioning: boolean(),
        labels: array(string()),
        ...workerFleetFields,
        /** How long this server has run, the project engines awake out of all projects, and the disk Relay's home is on. */
        uptimeMs: optional(count),
        activeEngines: optional(count),
        totalEngines: optional(count),
        disk: optional(object({ freeBytes: count, totalBytes: count })),
      })),
      requests: array(object({ requestId: name, name, checkCode: name, requestedAt: timestamp, expiresAt: timestamp })),
      setups: array(object({
        id: name,
        host: name,
        status: oneOf(['running', 'ready', 'failed']),
        steps: array(object({ label: name, status: oneOf(['pending', 'running', 'done', 'failed']) })),
        error: nullable(string()),
      })),
      /** A single-use code, when it stops working, and the command to run on the worker machine (it then asks for the code). */
      pairing: optional(object({ code: refine(name, (code) => (code.length <= WORKER_LIMITS.code ? null : 'too long')), expiresAt: timestamp, command: name })),
      logs: optional(object({ workerId, ...workerLogFields, fetchedAt: timestamp })),
      installResult: optional(object({ workerId, tool: oneOf(WORKER_INSTALLABLE_AI_TOOLS), ok: boolean(), error: nullable(string()) })),
      provisionResult: optional(object({ workerId, ok: boolean(), results: workerProvisionResults })),
      /** `admin` is what the worker found afterwards: `other` when a separate grant outlives Relay's removed rule. */
      adminResult: optional(object({ workerId, ok: boolean(), error: nullable(string()), admin: oneOf(WORKER_ADMIN_STATES) })),
      updateResult: optional(object({ workerId, ok: boolean(), error: nullable(string()) })),
    }),
  ),
  /** Host-wide token and cache burn over the last 7, 30 or 90 UTC days (default 30), read from the host's ledger so no project engine wakes. */
  'global.usage.summary': procedure(object({ days: optional(usageDays) }), usageSummary),
  'global.server.act': procedure(object({ action: oneOf(['backup', 'checkUpdates', 'dockerPrune', 'restart', 'update']) }), done),
  'global.settings.get': procedure(none, object({ settings })),
  'global.settings.set': procedure(object({ changes: settings }), done),
  'global.subscriptions.list': procedure(none, object({ subscriptions: array(subscriptionSchema) })),
  /** The built-in presets and the ACP Registry's agents (cached; `refresh` fetches it again) a subscription can be added from. */
  'global.subscriptions.registry': procedure(
    object({ refresh: optional(boolean()) }),
    object({ presets: array(subscriptionPresetSchema), registry: array(registryAgentSchema), fetchedAt: nullable(timestamp) }),
  ),
  /** Changes a subscription; what changes reaches screens through the `subscriptions` view and engines through `snapshot.quota`. */
  'global.subscriptions.change': procedure(
    discriminated(
      'op',
      object({ op: literal('add'), id: optional(runner), label: name, providerKey: runner, launch: optional(launchConfigSchema), toolBridge: optional(toolBridgeSchema) }),
      object({ op: literal('edit'), id: name, label: optional(name), providerKey: optional(runner), launch: optional(launchConfigSchema), toolBridge: optional(toolBridgeSchema) }),
      object({ op: literal('remove'), id: name }),
      object({ op: literal('refreshUsage'), id: optional(name), force: optional(boolean()) }),
      object({ op: literal('checkUpdates'), id: optional(name) }),
      object({ op: literal('update'), id: name, targetVersion: optional(name) }),
      object({ op: literal('carryOn'), id: optional(name) }),
    ),
    done,
  ),
  /** Asks one subscription's tool (or every one's, with no `id`) what it offers now; `models` are the model ids found. */
  'global.subscriptions.probe': procedure(
    object({ id: optional(name), force: optional(boolean()) }),
    object({ models: array(name), subscriptions: array(subscriptionSchema) }),
  ),
  /** Manages interactive sign-in flows, sealed credential secrets, and sign-out for one subscription. */
  'global.subscriptions.signIn': procedure(
    discriminated(
      'op',
      object({ op: literal('start'), id: name, methodId: optional(name) }),
      object({ op: literal('submit'), id: name, code: name }),
      object({ op: literal('cancel'), id: name }),
      object({ op: literal('setSecret'), id: name, envKey: name, value: name }),
      object({ op: literal('clearSecret'), id: name, envKey: name }),
      object({ op: literal('logout'), id: name }),
    ),
    object({
      status: oneOf(['signed_in', 'waiting', 'verifying', 'signed_out', 'command_required', 'cancelled', 'failed']),
      flow: nullable(subscriptionAuthFlowSchema),
      command: nullable(string()),
      message: string(),
    }),
  ),
} as const;
