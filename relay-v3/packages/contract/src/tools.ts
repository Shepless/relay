import type { RpcName } from './rpc/catalog';
import { TOOL_SCHEMAS, type ToolName, type ToolSchema } from './tool-schemas';

/**
 * Who a session is: `lead` (Lead, in its chat with the owner, and the coordinator of runs), `chat` (any other agent in
 * a chat with the owner) or `worker` (an agent given a task by a coordinator).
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

/** Who may call a tool, how it is approved and what it may change. */
interface ToolAccess {
  readonly audiences: readonly AgentRole[];
  readonly approval: ToolApproval;
  readonly annotations: ToolAnnotations;
  /** The RPC procedures the tool does what the owner's screens do with: the Lead-to-UI parity map. */
  readonly rpc: readonly RpcName[];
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

const look = (audiences: readonly AgentRole[], rpc: readonly RpcName[] = []): ToolAccess => ({
  audiences,
  approval: 'auto',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  rpc,
});

const changing = (approval: ToolApproval, destructive: boolean, audiences: readonly AgentRole[], rpc: readonly RpcName[], hints: ChangeHints): ToolAccess => ({
  audiences,
  approval,
  annotations: { readOnlyHint: false, destructiveHint: destructive, idempotentHint: hints.idempotent ?? false, openWorldHint: hints.openWorld ?? false },
  rpc,
});

const change = (audiences: readonly AgentRole[], rpc: readonly RpcName[] = [], hints: ChangeHints = {}): ToolAccess => changing('auto', false, audiences, rpc, hints);

/** A change that can lose what was there (removes, stops, overwrites or undoes). */
const destroy = (audiences: readonly AgentRole[], rpc: readonly RpcName[] = [], hints: ChangeHints = {}): ToolAccess => changing('auto', true, audiences, rpc, hints);

/** A change put to the owner as a card: only their click does it, so each call puts another card. */
const card = (audiences: readonly AgentRole[], rpc: readonly RpcName[], destructive: boolean, hints: ChangeHints = {}): ToolAccess =>
  changing('owner', destructive, audiences, rpc, hints);

/** Each tool's access, keyed by exactly the tools `TOOL_SCHEMAS` describes. */
const ACCESS: Readonly<Record<ToolName, ToolAccess>> = {
  // An agent's own: reports, designs, verdicts, questions, notes and knowledge
  show_file: change(CHAT, [], SAME),
  write_report: change(ANY),
  save_design: change(ANY),
  verdict: change(WORKER, [], SAME),
  report_done: change(WORKER),
  ask: change(WORKER),
  task_done: change(WORKER, [], SAME),
  ask_user: change(ANY),
  chat_history: look(ANY, ['chat.transcript', 'chat.search']),
  propose_note: change(ANY),
  knowledge_get: look(ANY, ['knowledge.read']),
  // Coordination: runs, tasks, workers and mail
  run_create: change(LEAD),
  task_create: change(LEAD),
  worker_start: change(LEAD),
  worker_stop: destroy(LEAD, [], SAME),
  worker_read: look(LEAD, ['pipeline.runs']),
  run_finish: change(LEAD, [], SAME),
  send: change(ANY),
  reply: change(ANY),
  inbox: look(ANY),
  // The roadmap as a plan, and slices in execution
  roadmap_status: look(ANY, ['roadmap.get', 'release.list']),
  roadmap_item: look(ANY, ['roadmap.item', 'pipeline.slice', 'pipeline.runs']),
  milestone_save: change(CHAT),
  milestone_remove: card(CHAT, ['roadmap.remove'], true),
  slice_save: change(CHAT, ['roadmap.sliceFollowUp']),
  slice_remove: card(CHAT, ['roadmap.remove'], true),
  slice_build: change(CHAT, ['pipeline.build']),
  try_again: change(CHAT, ['pipeline.retry']),
  slice_mark: change(CHAT, ['pipeline.putBack'], SAME),
  investigation_save: change(CHAT),
  decision_save: change(CHAT),
  slice_stop: destroy(LEAD, ['pipeline.stop'], SAME),
  slice_revert: change(LEAD, ['pipeline.revert']),
  slice_move: change(LEAD, [], SAME),
  failure_settle: card(LEAD, ['pipeline.resolve'], false),
  tests_run: change(ANY, ['pipeline.baseline', 'pipeline.tests'], OUTSIDE),
  // The running product (product_run and product_services also start, stop and restart it: preview_* only look)
  product_run: change(CHAT, ['preview.status', 'preview.control'], OUTSIDE),
  product_services: change(CHAT, ['preview.logs', 'preview.control'], OUTSIDE),
  product_backup: change(CHAT, ['preview.backup'], OUTSIDE),
  backup_restore: card(LEAD, ['preview.backup'], true, OUTSIDE),
  run_recipe_save: change(LEAD, ['preview.saveRecipe'], SAME),
  build_recipe_save: change(LEAD, [], SAME),
  preview_status: look(ANY, ['preview.status']),
  preview_logs: look(ANY, ['preview.logs']),
  preview_snapshot: look(ANY),
  preview_exec: destroy(ANY, [], OUTSIDE),
  // Settings, releases and set-up
  project_setting_set: change(LEAD, ['global.settings.get', 'global.settings.set', 'release.settings'], SAME),
  release_go: card(LEAD, ['release.decide'], false, OUTSIDE),
  release_recipe_save: change(LEAD, ['release.recipe'], SAME),
  project_setup: change(LEAD, ['roadmap.setup']),
  ai_tools: look(LEAD, ['global.subscriptions.list', 'global.subscriptions.registry', 'global.workflows.list']),
  workflow_save: change(LEAD, ['global.workflows.change'], SAME),
  workflow_remove: card(LEAD, ['global.workflows.change'], true),
  subscription_change: destroy(LEAD, ['global.subscriptions.change', 'global.subscriptions.signIn'], OUTSIDE),
  subscription_probe: change(LEAD, ['global.subscriptions.probe'], { idempotent: true, openWorld: true }),
  house_rules: destroy(LEAD, ['roadmap.rules']),
  project_remove: card(LEAD, ['global.projects.remove'], true),
  command_run: card(LEAD, [], true, OUTSIDE),
  // Git, health and efficiency
  git_status: look(ANY, ['git.view', 'git.graph', 'git.show', 'git.preview', 'git.job', 'git.changes', 'git.fileHistory', 'release.pullRequests']),
  git_tidy: destroy(LEAD, ['git.commit', 'git.remove']),
  relay_health: change(ANY, ['health.get', 'health.act', 'health.logs', 'global.server.status'], SAME),
  efficiency_report: look(ANY, ['efficiency.report', 'efficiency.runMeasures', 'efficiency.stepRankings']),
  // Knowledge topics
  knowledge_status: change(ANY, ['knowledge.list', 'knowledge.proposals', 'knowledge.upkeep']),
  topic_save: change(LEAD, ['knowledge.save'], SAME),
  topic_remove: card(LEAD, ['knowledge.remove'], true),
  // Agents and chats
  agent_read: look(LEAD, ['global.agents.list', 'global.agents.read']),
  agent_save: change(LEAD, ['global.agents.change']),
  agent_remove: card(LEAD, ['global.agents.change'], true),
  agent_reset: card(LEAD, ['global.agents.change'], true),
  chat_manage: destroy(LEAD, ['chat.list', 'chat.transcript', 'chat.send', 'chat.end']),
  needs_dismiss: change(LEAD, ['chat.inbox'], SAME),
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
  { rpc: 'global.projects.add', reason: 'Adding a project is the owner\'s: it chooses a folder or clone on their host.' },
  { rpc: 'global.projects.browse', reason: 'The folder picker of adding a project, a window-only helper.' },
  { rpc: 'global.projects.status', reason: 'The progress of the owner\'s own adding or removal, shown in the window that started it.' },
  { rpc: 'global.projects.restartEngine', reason: 'Restarting a project\'s engine is a server restart: it would end the Lead\'s own session.' },
  { rpc: 'global.projects.backups', reason: 'Snapshots of Relay\'s own records are the owner\'s: a restore replaces the database under the running engine.' },
  { rpc: 'global.server.act', reason: 'Server restart, update, backup and Docker prune are the owner\'s, on their host.' },
  { rpc: 'roadmap.answers', reason: 'The owner\'s own answers to questions: an agent never edits or removes them.' },
  { rpc: 'roadmap.tick', reason: 'The owner\'s tick on a plan\'s task list; the agent building the slice ticks through task_done.' },
  { rpc: 'chat.item', reason: 'One chat\'s header in the window; Lead lists chats with chat_manage list.' },
  { rpc: 'chat.changes', reason: 'A chat\'s own changes are kept or undone by the owner from its copy on the Work screen.' },
  { rpc: 'chat.open', reason: 'Opening, resuming or starting a chat afresh is the owner\'s, from the window.' },
  { rpc: 'chat.update', reason: 'Moving a chat\'s runner or model, its options, title and done mark are the owner\'s settings.' },
  { rpc: 'chat.queue', reason: 'The owner\'s own queued messages in the message box, a window-only helper.' },
  { rpc: 'chat.compact', reason: 'Compacting a chat\'s context is the owner\'s, from the window.' },
  { rpc: 'chat.retry', reason: 'Retrying a turn is the owner\'s, on their own message.' },
  { rpc: 'chat.edit', reason: 'Editing and resending a message is the owner\'s, on their own message.' },
  { rpc: 'chat.files', reason: 'The window\'s file viewer: agents read the project\'s files directly.' },
  { rpc: 'chat.itemBlob', reason: 'Lazy-loads a long tool output when it is opened in the chat window; chat_history reads transcripts directly.' },
  { rpc: 'chat.sentHistory', reason: 'The message box\'s own history of what the owner typed, a window-only helper.' },
  { rpc: 'chat.rewind', reason: 'Takes back the owner\'s own unsent message.' },
  { rpc: 'preview.select', reason: 'Which project the window\'s shared preview shows, a window-only helper.' },
  {
    rpc: 'global.workflows.replaceModel',
    reason: 'Bulk model replacement mutates every workflow and project override across the host: the owner\'s one-click maintenance action.',
  },
  { rpc: 'knowledge.resolveProposal', reason: 'The owner\'s answer to an agent\'s proposal: an agent never answers for them.' },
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
