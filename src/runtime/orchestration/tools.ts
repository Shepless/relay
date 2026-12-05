import { z } from 'zod';
import type { Touch } from '../../shared/touched';
import { validate } from '../../shared/validate';

import type { Tool, ToolContext } from './toolBase';
import { READ_TOOLS } from './readTools';
import { PLAN_TOOLS } from './planTools';
import { COORDINATION_TOOLS } from './coordinationTools';
import { PRODUCT_TOOLS } from './productTools';
import { TEAM_TOOLS } from './teamTools';
import { AGENT_OWN_TOOLS } from './agentOwnTools';

export type { KnowledgePack, ToolContext } from './toolBase';

/**
 * The agent-facing tool set (brief, section 9.2). Every tool returns at once with the ids and state
 * the next call needs and one line on what to do next. None waits for another agent's work.
 */
export const TOOLS: readonly Tool[] = [
  ...COORDINATION_TOOLS,
  ...PLAN_TOOLS,
  ...PRODUCT_TOOLS,
  ...TEAM_TOOLS,
  ...READ_TOOLS,
  ...AGENT_OWN_TOOLS,
];

/**
 * What each of Relay's own tools touches when a call to it goes through, the one table the links under a reply are
 * made from (`linksOf` in src/shared/touched.ts). A tool that is not here touches nothing that has a page
 * (`relay_health`, `git_status`, `tests_run`, `chat_history`, a helper's tools). A refused call touches nothing.
 */
const pick = (value: unknown): string | undefined => (typeof value === 'string' && value ? value.replace(/\\/g, '/').replace(/^\.\//, '') : undefined);
export const TOUCHES: Readonly<Record<string, (args: Record<string, unknown>) => Touch[]>> = {
  roadmap_status: () => [{ kind: 'roadmap' }],
  roadmap_item: (args) => (pick(args.slice) ? [{ kind: 'item', specPath: pick(args.slice) as string }] : pick(args.milestone) ? [{ kind: 'item', milestone: pick(args.milestone) as string }] : []),
  try_again: (args) => (pick(args.slice) ? [{ kind: 'slice', specPath: pick(args.slice) as string }] : pick(args.milestone) ? [{ kind: 'milestone', id: pick(args.milestone) as string }] : []),
  slice_mark: (args) => (pick(args.slice) ? [{ kind: 'item', specPath: pick(args.slice) as string }] : []),
  // (a milestone planned or changed: a slice saved plans its milestone; a new milestone has no id yet, so the Roadmap)
  milestone_save: (args) => (pick(args.id) ? [{ kind: 'milestone', id: pick(args.id) as string }] : [{ kind: 'roadmap' }]),
  slice_save: (args) => (pick(args.milestone) ? [{ kind: 'milestone', id: pick(args.milestone) as string }] : []),
  milestone_remove: () => [{ kind: 'roadmap' }],
  product_run: (args) => (args.do === 'start' || args.do === 'stop' || args.do === 'restart' || args.do === 'refresh' ? [{ kind: 'run' }] : []),
  product_services: (args) => (args.do === 'restart' ? [{ kind: 'run' }] : []),
  run_recipe_save: () => [{ kind: 'run' }],
  // (how it is built shows as the readiness line, said on the Run page)
  build_recipe_save: () => [{ kind: 'run' }],
  slice_stop: (args) => (pick(args.slice) ? [{ kind: 'slice', specPath: pick(args.slice) as string }] : []),
  slice_revert: (args) => (pick(args.slice) ? [{ kind: 'slice', specPath: pick(args.slice) as string }] : []),
  project_setting_set: () => [{ kind: 'settings' }],
  slice_move: (args) => (pick(args.to) ? [{ kind: 'milestone', id: pick(args.to) as string }] : []),
  agent_save: () => [{ kind: 'page', page: 'agents' }],
  agent_remove: () => [{ kind: 'page', page: 'agents' }],
  agent_reset: () => [{ kind: 'page', page: 'agents' }],
  topic_save: (args) => (pick(args.topic) ? [{ kind: 'topic', name: pick(args.topic) as string }] : [{ kind: 'page', page: 'knowledge' }]),
  topic_write: (args) => (pick(args.topic) ? [{ kind: 'topic', name: pick(args.topic) as string }] : []),
  topic_merge: (args) => (pick(args.into) ? [{ kind: 'topic', name: pick(args.into) as string }] : []),
  topic_split: () => [{ kind: 'page', page: 'knowledge' }],
  topic_remove: () => [{ kind: 'page', page: 'knowledge' }],
  house_rules: (args) => (args.text !== undefined ? [{ kind: 'settings' }] : []),
  release_recipe_save: () => [{ kind: 'settings' }],
  ai_tools: (args) => (args.do === 'list' ? [] : [{ kind: 'page', page: 'usage' }]),
  project_setup: (args) => (args.do === 'list' ? [] : [{ kind: 'settings' }]),
  git_tidy: () => [{ kind: 'page', page: 'git' }],
  failure_settle: (args) => (pick(args.slice) ? [{ kind: 'slice', specPath: pick(args.slice) as string }] : pick(args.milestone) ? [{ kind: 'milestone', id: pick(args.milestone) as string }] : []),
  slice_build: (args) => (pick(args.slice) ? [{ kind: 'slice', specPath: pick(args.slice) as string }] : pick(args.milestone) ? [{ kind: 'milestone', id: pick(args.milestone) as string }] : []),
  release_go: (args) => (pick(args.milestone) ? [{ kind: 'release', milestone: pick(args.milestone) as string }] : []),
  backup_restore: () => [{ kind: 'data' }],
  knowledge_status: (args) => (pick(args.refresh) ? [{ kind: 'topic', name: pick(args.refresh) as string }] : []),
  propose_note: (args) => (pick(args.pack) ? [{ kind: 'topic', name: pick(args.pack) as string }] : []),
};

/**
 * The old workflow's own tools: a review loop started by hand, a spec signed off before it is built, a decision gate
 * on a task, and evidence recorded by hand for one check. On a project of the new core the pipeline builds, checks and
 * merges every slice, and a question for the owner is `ask_user`: these are not offered there (a builder's gate would
 * block its step with nobody to answer it). A check there stands by its reviewers' verdict and Relay's own runs of the
 * tests; nothing reads what a builder records for one, so it is not asked to spend turns on it (decided for the owner
 * 2026-11-30, docs/plans/relay-core.md).
 */
export const OLD_CORE_TOOLS = new Set(['gate_create', 'gate_resolve']);

/** The tools a session may see: a worker gets the worker tools, and the coordinator tools only while the depth limit allows. */
export function toolsFor(context: ToolContext, caller: string): Tool[] {
  const session = context.session(caller);
  if (!session) {
    return [];
  }
  const worker = session.dispatchId !== null;
  const newCore = context.newCore?.(session) === true;
  return TOOLS.filter((candidate) => !(newCore && OLD_CORE_TOOLS.has(candidate.name)) && (candidate.audience === 'any' || (candidate.audience === 'worker' ? worker : candidate.audience === 'chat' ? !worker : candidate.audience === 'lead' ? !worker && context.leads?.(session) === true : context.mayCoordinate(session))));
}

export function describeTools(context: ToolContext, caller: string): { name: string; description: string; inputSchema: unknown }[] {
  return toolsFor(context, caller).map((candidate) => ({ name: candidate.name, description: candidate.description, inputSchema: z.toJSONSchema(candidate.input) }));
}

/** Runs one tool for a caller. The result is short text for the agent; a refusal says why and what to do. */
/** The tools that start work or change the job: closed to an agent that was only asked to look and answer. */
const LOOK_ONLY_REFUSED = new Set(['run_create', 'task_create', 'worker_start', 'worker_stop', 'run_finish', 'check_start', 'consult', 'gate_create', 'gate_resolve', 'propose_note', 'propose_knowledge', 'show_file', 'milestone_save', 'milestone_remove', 'slice_save', 'slice_remove', 'slice_build', 'try_again', 'slice_mark', 'product_run', 'product_services', 'product_backup', 'relay_health', 'tests_run', 'run_recipe_save', 'build_recipe_save', 'slice_stop', 'slice_revert', 'project_setting_set', 'backup_restore', 'release_go', 'slice_move', 'agent_save', 'agent_remove', 'agent_reset', 'topic_save', 'topic_write', 'topic_merge', 'topic_split', 'topic_remove', 'house_rules', 'release_recipe_save', 'chat_manage', 'needs_dismiss', 'ai_tools', 'project_setup', 'git_tidy', 'failure_settle', 'project_remove', 'command_run']);

/** Relay's own actions that change the roadmap, the product or the project (some only with certain arguments, see relayReads). */
const RELAY_CHANGES = new Set(['milestone_save', 'milestone_remove', 'slice_save', 'slice_remove', 'slice_build', 'try_again', 'slice_mark', 'product_run', 'product_services', 'product_backup', 'relay_health', 'tests_run', 'knowledge_status']);
/** Of those, the ones an agent that plans but never edits (the Lead) still uses in its chats: they act through Relay, not on the files. */
const ROADMAP_KEEPING = new Set(['milestone_save', 'milestone_remove', 'slice_save', 'slice_remove', 'slice_build', 'try_again', 'slice_mark', 'product_run', 'tests_run', 'knowledge_status']);
/** A call to one of them that only reads: what is running and its log, the knowledge topics as they stand, service lists/logs, backup list, health check. */
const relayReads = (name: string, args: Record<string, unknown>): boolean =>
  (name === 'product_run' && (args.do === 'status' || args.do === 'log')) ||
  (name === 'knowledge_status' && args.refresh === undefined && !args.check) ||
  (name === 'product_services' && (args.do === 'list' || args.do === 'log')) ||
  (name === 'product_backup' && args.do === 'list') ||
  (name === 'relay_health' && !args.dismiss);

export async function callTool(context: ToolContext, caller: string, name: string, args: unknown): Promise<{ text: string; isError: boolean }> {
  const found = toolsFor(context, caller).find((candidate) => candidate.name === name);
  if (!found) {
    return { text: `Refused: you have no tool named ${name}.`, isError: true };
  }
  // An agent asked only to look and answer (a consult, a spec's reviewer) cannot start work through others
  if (context.session(caller)?.runner?.lookOnly && LOOK_ONLY_REFUSED.has(name)) {
    return { text: `Refused: you were asked to look and answer, so you cannot use ${name}. Say in your report what you found.`, isError: true };
  }
  const checked = validate(found.input, args ?? {});
  if (!checked.ok) {
    return { text: `Refused: the arguments are not valid (${checked.issues.join('; ')}).`, isError: true };
  }
  const session = context.session(caller);
  // Outside a slice's build, nothing is built by hand: a change to the project is a slice, written and started
  // with the slice tools; helpers only look and answer
  const building = !session || !context.buildsSlice || context.buildsSlice(session);
  const given = checked.value as { role?: unknown; specPath?: unknown };
  if (!building && ((name === 'task_create' && given.role === 'build') || (name === 'run_create' && given.specPath))) {
    return { text: `Refused: here, a change to the project is a slice. Write it with slice_save (in the milestone it belongs to, or in Side Requests when none fits) and start it with slice_build: Relay builds, tests and reviews it. Helpers you start with task_create and worker_start only look and answer.`, isError: true };
  }
  // An agent set to read only looks through Relay's own actions; it changes nothing with them. The Lead in a chat with
  // the owner (not a helper's, and not another read-only agent) may still keep the roadmap with them: they change Relay's records, not the project's files
  if (session && RELAY_CHANGES.has(name) && context.readOnly?.(session) && !relayReads(name, checked.value) && (session.dispatchId !== null || !ROADMAP_KEEPING.has(name) || context.leads?.(session) !== true)) {
    return { text: `Refused: you are set to read only, so you cannot use ${name} to change anything. Tell the user what you would do; they can do it, or ask an agent that may.`, isError: true };
  }
  const reply = await found.run(context, caller, checked.value);
  // (what it touched, kept for the links under the reply: only for a call that went through)
  const touches = reply.ok ? (TOUCHES[name]?.(checked.value as Record<string, unknown>) ?? []) : [];
  if (touches.length) {
    context.touched?.(caller, touches);
  }
  if (!building && name === 'task_create' && reply.ok && typeof reply.value.taskId === 'string') {
    context.orchestrator.lookOnlyTask(reply.value.taskId);
  }
  // (an answer that is only words is given as words, not wrapped)
  const words = reply.ok && Object.keys(reply.value).length === 1 && typeof reply.value.text === 'string' ? reply.value.text : undefined;
  return reply.ok ? { text: words ?? JSON.stringify(reply.value), isError: false } : { text: `Refused: ${reply.detail}`, isError: true };
}
