// TEMPORARY (removed whole by M46/08): the bridge from the 71 tools Relay served before M46/07 to the domain tools
// that replace them. A call by an old name, with its old arguments, is translated to the new tool and action, so
// prompts and owner cards written before the cutover keep working; old names are never listed by `tools/list`.
type Args = Readonly<Record<string, unknown>>;
/** A tool call: the tool it names and its arguments. */
export interface ToolCall {
  readonly name: string;
  readonly args: Args;
}

/** `args` without `keys`. */
const without = (args: Args, ...keys: readonly string[]): Args => Object.fromEntries(Object.entries(args).filter(([key]) => !keys.includes(key)));

/** `args` with each `renames` key moved to its new name (left out when not given). */
const renamed = (args: Args, renames: Readonly<Record<string, string>>): Args =>
  Object.fromEntries(Object.entries(args).map(([key, value]) => [renames[key] ?? key, value]));

/** A legacy call of tool `name`, action `action`, its fields renamed by `renames`. */
const to = (name: string, action: string, renames: Readonly<Record<string, string>> = {}) =>
  (args: Args): ToolCall => ({ name, args: { action, ...renamed(args, renames) } });

/** A legacy call whose action was its `field`. */
const actedBy = (name: string, field: string, renames: Readonly<Record<string, string>> = {}) =>
  (args: Args): ToolCall => ({ name, args: { action: args[field], ...renamed(without(args, field), renames) } });

/** Each legacy tool, by its old name, as the domain tool call it now is. `git_tidy` kept its name: only its `do` moved. */
const ALIASES: Readonly<Record<string, (args: Args) => ToolCall>> = {
  show_file: to('artifact', 'show_file'),
  write_report: to('artifact', 'write_report'),
  save_design: to('artifact', 'save_design'),
  propose_note: to('knowledge', 'propose'),
  knowledge_get: to('knowledge_read', 'pack'),
  knowledge_status: to('knowledge_read', 'status'),
  topic_save: to('knowledge', 'save_pack', { topic: 'pack', text: 'content' }),
  topic_remove: to('knowledge', 'remove_packs', { topics: 'packs' }),
  run_create: to('workers', 'create_run'),
  task_create: to('workers', 'create_task'),
  worker_start: to('workers', 'start'),
  worker_stop: to('workers', 'stop'),
  run_finish: to('workers', 'finish_run'),
  send: to('mail', 'send'),
  reply: to('mail', 'reply'),
  roadmap_status: to('roadmap', 'status'),
  roadmap_item: actedBy('roadmap', 'target'),
  milestone_save: to('milestone', 'save'),
  milestone_remove: to('milestone', 'remove'),
  decision_save: (args) => to('milestone', 'decision')(without(args, 'investigationId')),
  release_go: to('milestone', 'release'),
  slice_save: to('slice', 'save'),
  slice_remove: to('slice', 'remove'),
  slice_move: to('slice', 'move', { to: 'milestoneId', after: 'afterSliceId' }),
  slice_build: to('slice_run', 'build'),
  try_again: to('slice_run', 'retry'),
  slice_mark: (args) => to('slice_run', 'put_back')(without(args, 'as')),
  slice_stop: to('slice_run', 'stop'),
  slice_revert: to('slice_run', 'revert'),
  failure_settle: ({ action, ...args }) => ({ name: 'slice_run', args: { action: 'settle', decision: action, ...args } }),
  preview_status: to('preview_read', 'status'),
  preview_logs: to('preview_read', 'logs'),
  preview_snapshot: to('preview_read', 'snapshot'),
  preview_exec: to('preview', 'exec'),
  product_run: (args) => {
    const act = String(args.do);
    if (act === 'status') return { name: 'preview_read', args: { action: 'status' } };
    if (act === 'log') return { name: 'preview_read', args: { action: 'logs' } };
    return { name: 'preview', args: { action: act, ...without(args, 'do', 'paths') } };
  },
  product_services: (args) => {
    const act = String(args.do);
    if (act === 'list') return { name: 'preview_read', args: { action: 'status', includeTargets: false } };
    if (act === 'log') return { name: 'preview_read', args: { action: 'logs', ...renamed(without(args, 'do'), { name: 'service' }) } };
    return { name: 'preview', args: { action: act === 'restart' ? 'restart_service' : act, ...renamed(without(args, 'do'), { name: 'service' }) } };
  },
  product_backup: () => ({ name: 'preview', args: { action: 'backup' } }),
  backup_restore: to('preview', 'restore', { backup: 'backupId' }),
  run_recipe_save: to('recipe', 'run'),
  build_recipe_save: to('recipe', 'build'),
  release_recipe_save: to('recipe', 'release'),
  project_setting_set: to('project', 'set_setting'),
  project_setup: (args) => ({ name: 'project', args: { action: 'setup', ...renamed(without(args, 'action'), { do: 'setup', id: 'setupItemId' }) } }),
  house_rules: to('project', 'house_rules', { text: 'content' }),
  project_remove: to('project', 'remove'),
  agent_read: (args) => ({ name: 'ai_tools', args: args.name === undefined ? { include: ['agents'] } : { agentName: args.name } }),
  agent_save: to('agent', 'save'),
  agent_remove: to('agent', 'remove', { agents: 'names' }),
  agent_reset: to('agent', 'reset'),
  workflow_save: (args) => (args.reset === undefined
    ? to('workflow', 'save')(args)
    : { name: 'workflow', args: { action: 'reset', slug: args.reset, ...without(args, 'reset') } }),
  workflow_remove: to('workflow', 'remove'),
  subscription_change: actedBy('subscription', 'do', { id: 'subscriptionId' }),
  subscription_probe: to('subscription', 'probe', { id: 'subscriptionId' }),
  chat_manage: actedBy('chat', 'do', { chats: 'chatIds' }),
  needs_dismiss: ({ chat, ...args }) => ({ name: 'chat', args: { action: 'dismiss_need', chatIds: [chat], ...args } }),
  git_tidy: (args) => (args.do === undefined ? { name: 'git_tidy', args } : actedBy('git_tidy', 'do', { copy: 'copyId' })(args)),
};

/** Every legacy tool name still answered. */
export const LEGACY_NAMES: readonly string[] = Object.keys(ALIASES);

/** The domain tool call a legacy call of tool `name` is, or null when `name` is not a legacy name. */
export function fromLegacy(name: string, args: unknown): ToolCall | null {
  if (!Object.hasOwn(ALIASES, name)) return null;
  const given = typeof args === 'object' && args !== null && !Array.isArray(args) ? (args as Args) : {};
  return (ALIASES[name] as (args: Args) => ToolCall)(given);
}
