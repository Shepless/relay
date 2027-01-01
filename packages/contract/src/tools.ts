import type { RpcName } from './rpc/catalog';
import { actionSchema, actionsOf, TOOL_SCHEMAS, type JsonSchema, type ToolName, type ToolSchema } from './tool-schemas';

/**
 * Who a session is: `lead` (Lead, in its chat with the owner), `chat` (any other agent in a chat with the owner) or
 * `worker` (an agent running one step of a slice, playbook, A/B test or release).
 */
type AgentRole = 'lead' | 'chat' | 'worker';

/** `auto`: the call runs when made. `owner`: the call only puts a card to the owner, and their click does it. */
type ToolApproval = 'auto' | 'owner';

/**
 * MCP `ToolAnnotations` hints, kept consistent: a tool that only reads destroys nothing and may be called again freely;
 * one that changes something says whether that can lose what was there, and whether calling it again with the same
 * arguments changes anything more. `openWorldHint` marks a tool that reaches past Relay's own records (runs commands,
 * the product, or outside services).
 */
type ToolAnnotations =
  | { readonly readOnlyHint: true; readonly destructiveHint: false; readonly idempotentHint: true; readonly openWorldHint: boolean }
  | { readonly readOnlyHint: false; readonly destructiveHint: boolean; readonly idempotentHint: boolean; readonly openWorldHint: boolean };

/** One action of a tool given to fewer roles than the tool (`audiences`), or put to the owner as a card (`approval`). */
interface ActionAccess {
  readonly audiences?: readonly AgentRole[];
  readonly approval?: ToolApproval;
}

/** Who may call a tool, how it is approved and what it may change. */
interface ToolAccess {
  readonly audiences: readonly AgentRole[];
  /** `owner` when every call only puts a card; a tool of several actions names its cards in `actions`. */
  readonly approval: ToolApproval;
  readonly annotations: ToolAnnotations;
  /** Fields only Lead is shown and may give, of a tool other roles are given too. */
  readonly leadFields?: readonly string[];
  /** The RPC procedures the tool does what the owner's screens do with: the Lead-to-UI parity map. */
  readonly rpc: readonly RpcName[];
  /** Its actions that differ from the tool in who may call them or how they are approved. */
  readonly actions?: Readonly<Record<string, ActionAccess>>;
}

/** A tool's access, with the schema `tools/list` publishes and every call is checked against. */
type ToolDefinition = ToolAccess & ToolSchema;

/** An RPC the Lead is deliberately given no tool for, with the reason the owner keeps it. */
interface LeadParityException {
  readonly rpc: RpcName;
  readonly reason: string;
}

/** The session asking to use a tool: its role, which alone decides its Relay tools. */
export interface ToolSession {
  readonly role: AgentRole;
}

/** How a change behaves when repeated, and whether it reaches past Relay's records; both default to false. */
interface ChangeHints {
  readonly idempotent?: boolean;
  readonly openWorld?: boolean;
}

const ANY: readonly AgentRole[] = ['lead', 'chat', 'worker'];
const CHAT: readonly AgentRole[] = ['lead', 'chat'];
const LEAD: readonly AgentRole[] = ['lead'];
const WORKER: readonly AgentRole[] = ['worker'];
const SAME = { idempotent: true } as const;
const OUTSIDE = { openWorld: true } as const;
/** An action only Lead may call; one put to the owner as a card; one that is both. */
const LEAD_ONLY: ActionAccess = { audiences: LEAD };
const OWNER: ActionAccess = { approval: 'owner' };
const LEAD_CARD: ActionAccess = { audiences: LEAD, approval: 'owner' };

const look = (audiences: readonly AgentRole[], rpc: readonly RpcName[] = [], actions?: Readonly<Record<string, ActionAccess>>): ToolAccess => ({
  audiences,
  approval: 'auto',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  rpc,
  ...(actions === undefined ? {} : { actions }),
});

const changing = (
  approval: ToolApproval, destructive: boolean, audiences: readonly AgentRole[], rpc: readonly RpcName[], hints: ChangeHints,
  actions?: Readonly<Record<string, ActionAccess>>,
): ToolAccess => ({
  audiences,
  approval,
  annotations: { readOnlyHint: false, destructiveHint: destructive, idempotentHint: hints.idempotent ?? false, openWorldHint: hints.openWorld ?? false },
  rpc,
  ...(actions === undefined ? {} : { actions }),
});

const change = (audiences: readonly AgentRole[], rpc: readonly RpcName[] = [], hints: ChangeHints = {}, actions?: Readonly<Record<string, ActionAccess>>): ToolAccess =>
  changing('auto', false, audiences, rpc, hints, actions);

/** A change that can lose what was there (removes, stops, overwrites or undoes), in at least one of its actions. */
const destroy = (audiences: readonly AgentRole[], rpc: readonly RpcName[] = [], hints: ChangeHints = {}, actions?: Readonly<Record<string, ActionAccess>>): ToolAccess =>
  changing('auto', true, audiences, rpc, hints, actions);

/** A change put to the owner as a card: only their click does it, so each call puts another card. */
const card = (audiences: readonly AgentRole[], rpc: readonly RpcName[], destructive: boolean, hints: ChangeHints = {}): ToolAccess =>
  changing('owner', destructive, audiences, rpc, hints);

/**
 * Each tool's access, keyed by exactly the tools `TOOL_SCHEMAS` describes. Pure reads are tools of their own (`look`),
 * so a runner may run them side by side; every tool of several actions changes something.
 */
const ACCESS: Readonly<Record<ToolName, ToolAccess>> = {
  // The roadmap as a plan, and slices in execution
  roadmap: look(ANY, ['roadmap.get', 'release.list', 'roadmap.item', 'pipeline.slice', 'pipeline.runs']),
  milestone: destroy(CHAT, ['roadmap.remove', 'roadmap.archiveMilestone', 'release.decide', 'roadmap.attach', 'roadmap.detach'], OUTSIDE, { remove: OWNER, release: LEAD_CARD }),
  release: destroy(LEAD, ['release.cut', 'release.editNotes', 'release.setVersion', 'release.decide', 'release.landMilestone', 'release.pullRequests'], OUTSIDE, { decide: LEAD_CARD }),
  slice: destroy(CHAT, ['roadmap.remove', 'roadmap.attach', 'roadmap.detach', 'roadmap.promote', 'roadmap.archiveSlice'], {}, { remove: OWNER, move: LEAD_ONLY, promote: LEAD_ONLY }),
  slice_run: destroy(CHAT, ['pipeline.build', 'pipeline.retry', 'pipeline.putBack', 'pipeline.stop', 'pipeline.revert', 'pipeline.resolve'], {}, {
    stop: LEAD_ONLY, revert: LEAD_ONLY, settle: LEAD_CARD,
  }),
  tests_run: change(ANY, ['pipeline.baseline', 'pipeline.tests'], OUTSIDE),
  // An agent's own: questions, artifacts and chats
  ask_user: change(ANY),
  artifact: change(ANY, [], OUTSIDE, { show_file: { audiences: CHAT } }),
  files_read: look(ANY, ['files.list', 'files.readDoc', 'files.cleanup', 'files.settings', 'roadmap.rules'], { guide: { audiences: ANY }, cleanup_preview: LEAD_ONLY }),
  files: destroy(ANY, ['files.saveDoc', 'files.delete', 'files.cleanup'], {}, { delete: LEAD_CARD, cleanup: LEAD_CARD }),
  chat_history: { ...look(CHAT, ['chat.transcript', 'chat.search']), leadFields: ['previousSessionId'] },
  reminder: destroy(CHAT, ['triggers.cancelReminder', 'triggers.clearSentReminders']),
  chat: destroy(LEAD, ['chat.list', 'chat.transcript', 'chat.send', 'chat.end', 'chat.update', 'chat.inbox'], {}, { delete: OWNER, fix_checks: OWNER }),
  // Step dispatches of slices, playbooks, A/B tests and releases
  worker_read: look(CHAT, ['pipeline.runs', 'pipeline.dispatchHandoff']),
  // The running product: only `exec` is a worker's
  preview_read: look(ANY, ['preview.status', 'preview.logs', 'preview.detect']),
  preview: destroy(ANY, ['preview.control', 'preview.configure'], OUTSIDE,
    Object.fromEntries(['start', 'restart', 'rebuild', 'stop', 'refresh', 'pin', 'unpin', 'restart_service', 'stdin', 'clear_logs', 'configure', 'open_browser', 'close_browser'].map((action) => [action, { audiences: CHAT }]))),
  recipe: change(LEAD, ['preview.configure'], SAME),
  // Settings, set-up and the host's AI tools
  project: destroy(LEAD, ['global.settings.set', 'global.rules', 'release.settings', 'files.settings', 'roadmap.rules', 'pipeline.tests', 'global.projects.remove', 'global.projects.setIcon', 'global.projects.rename', 'global.host.access', 'project.onboarding', 'project.setup'], {}, { remove: OWNER, save_owners: OWNER, set_host_access: OWNER }),
  ai_tools: look(CHAT, ['global.subscriptions.list', 'global.subscriptions.registry', 'global.workflows.list', 'global.settings.get', 'global.usage.summary']),
  workflow: destroy(CHAT, ['global.workflows.change', 'pipeline.runWorkflow', 'pipeline.stop', 'pipeline.resolve', 'pipeline.abTest', 'triggers.list', 'triggers.save', 'triggers.remove', 'triggers.toggle', 'triggers.test', 'triggers.runs', 'triggers.markRead'], {}, {
    save: LEAD_ONLY, reset: LEAD_ONLY, remove: LEAD_CARD, settle_gate: OWNER,
    abtest_candidates: LEAD_ONLY, abtest_start: LEAD_ONLY, abtest_status: LEAD_ONLY, abtest_apply: LEAD_ONLY,
    list_triggers: LEAD_ONLY, save_trigger: LEAD_ONLY, remove_trigger: LEAD_ONLY, toggle_trigger: LEAD_ONLY,
    test_trigger: LEAD_ONLY, trigger_runs: LEAD_ONLY, mark_trigger_read: LEAD_ONLY,
  }),
  subscription: destroy(LEAD, ['global.subscriptions.change', 'global.subscriptions.signIn', 'global.subscriptions.probe'], OUTSIDE, { remove: OWNER }),
  integration: destroy(LEAD, ['integrations.connections', 'integrations.bindings', 'integrations.mcp', 'integrations.mcpBindings'], OUTSIDE, { remove: OWNER, mcp_remove: OWNER }),
  command_run: card(LEAD, [], true, OUTSIDE),
  // Remote worker machines
  remote_workers: destroy(LEAD, ['global.workers'], {}, { pair: OWNER, setup_over_ssh: OWNER, approve_join: OWNER }),
  // Git, health and efficiency
  git_status: look(ANY, ['release.pullRequests', 'git.diff']),
  git_tidy: destroy(LEAD),
  workspace: destroy(LEAD, ['git.workspace'], {}, { hand_off: OWNER, discard: OWNER }),
  // The project's backlog: Lead's alone, so no step of a slice, playbook or remote worker is offered it
  work: change(LEAD, ['work.get', 'work.act']),
  // GitHub issues and pull-request alerts, Lead's alone
  external_read: { ...look(LEAD, ['external.items']), annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } },
  external: destroy(LEAD, ['external.items', 'external.react'], OUTSIDE),
  relay_health: change(CHAT, ['global.server.status', 'global.host.environment'], SAME),
  efficiency_report: look(CHAT, ['efficiency.report', 'efficiency.releaseSlices', 'efficiency.sliceWaterfall', 'efficiency.runMeasures', 'efficiency.stepRankings']),
  architecture_read: look(ANY, ['architecture.get']),
  architecture: change(LEAD, ['architecture.act'], {}, {
    configure: OWNER,
    resume: OWNER,
    ignore: OWNER,
    resolve: OWNER,
    reopen: OWNER,
  }),
  // A worker's own
  verdict: change(WORKER, [], SAME),
  task_done: change(WORKER, [], SAME),
};

/**
 * The one MCP tool registry, default-deny: a tool not named here does not exist, and one named here is given only to
 * its audiences.
 */
export const TOOL_REGISTRY: Readonly<Record<string, ToolDefinition>> = Object.fromEntries(
  (Object.keys(ACCESS) as ToolName[]).map((name) => [name, { ...ACCESS[name], ...TOOL_SCHEMAS[name] }]),
);

/** The few RPCs only the owner's own window uses: each reason says why the Lead has no tool for it. */
export const LEAD_PARITY_EXCEPTIONS: readonly LeadParityException[] = [
  { rpc: 'global.inbox.triage', reason: 'Snoozing and dismissing Inbox items is the owner\'s own triage: Lead reads the Inbox, and hiding an item would hide it from them.' },
  { rpc: 'terminal.open', reason: 'Interactive shell access belongs exclusively to the owner.' },
  { rpc: 'terminal.input', reason: 'Interactive shell access belongs exclusively to the owner.' },
  { rpc: 'terminal.resize', reason: 'Interactive shell access belongs exclusively to the owner.' },
  { rpc: 'terminal.restart', reason: 'Interactive shell access belongs exclusively to the owner.' },
  { rpc: 'terminal.close', reason: 'Interactive shell access belongs exclusively to the owner.' },
  { rpc: 'global.projects.add', reason: 'Adding a project is the owner\'s: it chooses a folder or clone on their host.' },
  { rpc: 'global.projects.browse', reason: 'The folder picker of adding a project, a window-only helper.' },
  { rpc: 'global.projects.restartEngine', reason: 'Restarting a project\'s engine is a server restart: it would end the Lead\'s own session.' },
  {
    rpc: 'global.projects.backups',
    reason: 'Snapshots of Relay\'s own records (project.db) are the owner\'s: a restore replaces the database under the running engine.',
  },
  { rpc: 'global.server.act', reason: 'Server restart, update, backup and Docker prune are the owner\'s, on their host.' },
  { rpc: 'roadmap.search', reason: 'The message box\'s `@` picker: Lead reads the roadmap, with every id, through roadmap.' },
  { rpc: 'roadmap.tick', reason: 'The owner\'s tick on a plan\'s task list; the agent building the slice ticks through task_done.' },
  { rpc: 'chat.item', reason: 'One chat\'s header in the window; Lead lists chats with chat list.' },
  { rpc: 'chat.open', reason: 'Opening, resuming or starting a chat afresh is the owner\'s, from the window.' },
  { rpc: 'preview.annotate', reason: 'The owner\'s own visual annotations or console selection sent to Lead Chat, a window-only helper; Lead inspects the preview directly with `preview_read` `snapshot` and `screenshot`.' },
  { rpc: 'chat.queue', reason: 'The owner\'s own queued messages in the message box, a window-only helper.' },
  { rpc: 'chat.compact', reason: 'Compacting a chat\'s context is the owner\'s, from the window.' },
  { rpc: 'chat.retry', reason: 'Retrying a turn is the owner\'s, on their own message.' },
  { rpc: 'chat.edit', reason: 'Editing and resending a message is the owner\'s, on their own message.' },
  { rpc: 'chat.files', reason: 'The window\'s file viewer: agents read the project\'s files directly.' },
  { rpc: 'chat.itemBlob', reason: 'Lazy-loads a long tool output when it is opened in the chat window; chat_history reads transcripts directly.' },
  { rpc: 'chat.sentHistory', reason: 'The message box\'s own history of what the owner typed, a window-only helper.' },
  { rpc: 'chat.btw', reason: 'The owner\'s own side question to Lead from the message box; Lead answers its own questions in its turn.' },
  { rpc: 'chat.rewind', reason: 'Takes back the owner\'s own unsent message.' },
  {
    rpc: 'global.workflows.replaceModel',
    reason: 'Bulk model replacement mutates every workflow and project override across the host: the owner\'s one-click maintenance action.',
  },
];

/**
 * Default-deny: a session may use a tool only when the registry names it and its role is one of the tool's audiences.
 * Anything else is refused with the reason.
 */
export function authorizeTool(name: string, session: ToolSession): { ok: true; tool: ToolDefinition } | { ok: false; reason: string } {
  const tool = Object.hasOwn(TOOL_REGISTRY, name) ? TOOL_REGISTRY[name] : undefined;
  if (!tool) return { ok: false, reason: `there is no tool named ${name}` };
  if (!tool.audiences.includes(session.role)) return { ok: false, reason: `${name} is not given to a ${session.role}` };
  return { ok: true, tool };
}

/** The actions of tool `name` a session of `session`'s role may call; none for a tool that has no `action` argument. */
const actionsFor = (name: string, session: ToolSession): readonly string[] =>
  actionsOf(name).filter((action) => TOOL_REGISTRY[name]?.actions?.[action]?.audiences?.includes(session.role) ?? true);

/**
 * Registry tool `name`'s input schema as a session of `session`'s role is shown it, and every call of it is held to:
 * only the actions that role may call, with the fields they use, and no field kept for Lead.
 */
export function roleSchema(name: string, session: ToolSession): JsonSchema {
  const { inputSchema, leadFields = [] } = TOOL_REGISTRY[name] as ToolDefinition;
  const allowed = actionsFor(name, session);
  const schema = allowed.length === actionsOf(name).length ? inputSchema : actionSchema(name, allowed);
  if (session.role === 'lead' || leadFields.length === 0) return schema;
  return { ...schema, properties: Object.fromEntries(Object.entries(schema.properties ?? {}).filter(([field]) => !leadFields.includes(field))) };
}

/**
 * The MCP `_meta` hint asking `agy` and Claude Code to load a tool's schema with the session rather than behind a lazy
 * lookup. Only each role's few high-frequency tools carry it, so the rest stay out of every turn's context.
 */
export const ALWAYS_LOAD_META = { 'antigravity/alwaysLoad': true, 'anthropic/alwaysLoad': true } as const;

const LEAD_CORE: readonly ToolName[] = ['ask_user', 'roadmap', 'slice', 'slice_run', 'ai_tools', 'worker_read', 'relay_health'];
/** Each role's high-frequency tools; a chat shares Lead's set, of which it is only ever listed the tools its role is given. */
const CORE_TOOLS: Readonly<Record<AgentRole, readonly ToolName[]>> = {
  lead: LEAD_CORE,
  chat: LEAD_CORE,
  worker: ['verdict', 'task_done', 'artifact'],
};

/** Whether tool `name` is one of `session`'s core tools, listed with `ALWAYS_LOAD_META`. */
export const alwaysLoads = (name: string, session: ToolSession): boolean => (CORE_TOOLS[session.role] as readonly string[]).includes(name);

const RELAY_WORDS = 'In Relay, "roadmap", "slices", "workflows" and "subscriptions" always mean Relay\'s own data, reached through these tools, '
  + 'never the runner\'s own (such as .claude/workflows/ or a Workflow tool). A tool of several actions takes the one it does as `action`.';

const CHAT_DETAIL = [
  'Planning: `milestone` frames a milestone and records what is decided; `slice` writes a slice\'s plan (outcome, acceptance checks, tasks, '
    + 'dependencies); larger work is one `slice` save_batch with contract-first diamond deps (A → {B, C} → D), never chained by list order. '
    + 'Building: `slice_run` builds a planned slice, retries a failed one or puts one back. Run the project check with `tests_run`; '
    + 'look at the running product with `preview_read`, and start, stop or restart it with `preview`.',
  'Show the owner a file, or keep longer findings as a report or a design, with `artifact`. '
    + '`files_read` lists the project\'s files and reads Living Docs (plain Markdown house knowledge), which `files` writes; '
    + '`chat_history` searches past chats, `reminder` schedules durable reminders that wake this chat, `git_status` reads git, `efficiency_report` reads what runs cost, '
    + 'and `architecture_read` reads the System Architecture map.',
];

/**
 * What relay-mcp's `initialize` tells each role about its Relay tools: the one source of that guidance. Codex reads only
 * the first 512 characters, so the first paragraph (under 512) stands alone; Claude Code reads up to 4,096, the bound
 * on the whole. Tool names are in backticks, as plain words like "slice" are tools too.
 */
const INSTRUCTIONS: Readonly<Record<AgentRole, string>> = {
  lead: [
    `Relay tools for Lead. ${RELAY_WORDS} Read the roadmap with \`roadmap\`; subscriptions and workflows with \`ai_tools\`. `
      + 'Ask the owner with `ask_user`. Never edit project files yourself: for one small change, skip the `slice` plan: use `slice_run` "quick".',
    'Diagnose freely with read-only shell commands (git log, ls, ps, grep, sqlite3 SELECTs, curl of a health check). Have the owner run any other '
      + 'command with `command_run`. `relay_health` reads and repairs Relay\'s own health; `worker_read` inspects the steps of slices, playbooks, A/B tests and releases.',
    ...CHAT_DETAIL,
    'Stop, revert or settle a slice with `slice_run`; reach other chats with `chat`. Launch a Prototype with `workspace` "start", giving a title and starter prompt. Settings, set-up and engineering standards: `project`; System Architecture changes and reviews: `architecture`; how the product runs: `recipe`; the host\'s AI set-up: '
      + '`workflow` and `subscription`; the host\'s integrations and how the project releases: `integration`; remote worker machines: `remote_workers`. Removals and other owner cards only take effect on the owner\'s click.',
  ].join('\n\n'),
  chat: [
    `Relay tools for this chat. ${RELAY_WORDS} Read the roadmap with \`roadmap\`. Ask the owner with \`ask_user\`. `
      + 'In a prototype, edit files on its own branch. Anywhere else, leave project files alone: for one small change, use `slice_run` "quick".',
    ...CHAT_DETAIL,
    'For thinking work such as research, run a playbook with `workflow`; list playbooks with `ai_tools` and inspect your own runs with `worker_read`. '
      + 'Read the engineering guides with `files_read`.',
  ].join('\n\n'),
  worker: [
    'Relay tools for your step. Tick each of your slice plan\'s tasks with `task_done` as you finish it. On a review, give your verdict with `verdict`. '
      + 'Ask the owner with `ask_user` only for decisions that are theirs. Keep long findings with `artifact` (write_report); otherwise end with your reply.',
    '`roadmap` reads a slice\'s plan; `files_read` reads the project\'s Living Docs; `architecture_read` reads the codebase map; `tests_run` runs the project check; `git_status` reads git; '
      + '`preview_read` and `preview` (exec) reach the running product.',
  ].join('\n\n'),
};

/** The MCP `instructions` for a session of `session`'s role. */
export const mcpInstructions = (session: ToolSession): string => INSTRUCTIONS[session.role];
