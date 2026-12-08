/**
 * Every MCP tool's JSON Schema, as `tools/list` publishes it to runners, and the one check of a call's arguments
 * against it: the schema a runner reads is the schema a call is held to, so the two never drift. Tools a v3 handler
 * serves are written to that handler's arguments; the rest carry v2's arguments (the parity source), with v3's id
 * names (`sliceId`, `milestoneId`).
 */
import { LIFECYCLE_STATES } from './lifecycle';
import { EFFORTS, FAILURE_POLICIES, REVIEW_VERDICTS, SLICE_KINDS, SPEEDS, STEP_TYPES, WORKFLOW_KINDS } from './pipeline';

type JsonType = 'object' | 'array' | 'string' | 'integer' | 'number' | 'boolean' | 'null';

/** The part of JSON Schema the tools use. Objects are strict: a key their `properties` do not name is refused. A field that may be cleared with null names both types. */
export interface JsonSchema {
  readonly type: JsonType | readonly JsonType[];
  readonly description?: string;
  readonly enum?: readonly string[];
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: false;
  readonly items?: JsonSchema;
  readonly minItems?: number;
  readonly maxItems?: number;
}

type ObjectSchema = JsonSchema & { readonly type: 'object'; readonly properties: Readonly<Record<string, JsonSchema>> };

/** A tool as `tools/list` describes it: what it does, and the object of arguments it takes. */
export interface ToolSchema {
  readonly description: string;
  readonly inputSchema: ObjectSchema;
}

type Fields = Readonly<Record<string, JsonSchema>>;

const described = (description?: string) => (description === undefined ? {} : { description });
const str = (description?: string): JsonSchema => ({ type: 'string', ...described(description) });
/** A string that null clears. */
const strOrNull = (description?: string): JsonSchema => ({ type: ['string', 'null'], ...described(description) });
const int = (description?: string): JsonSchema => ({ type: 'integer', ...described(description) });
const num = (description?: string): JsonSchema => ({ type: 'number', ...described(description) });
const bool = (description?: string): JsonSchema => ({ type: 'boolean', ...described(description) });
const choice = (values: readonly string[], description?: string): JsonSchema => ({ type: 'string', enum: values, ...described(description) });
const list = (items: JsonSchema, description?: string): JsonSchema => ({ type: 'array', items, ...described(description) });

/** A strict object of `required` fields and `optional` ones. */
function obj(required: Fields, optional: Fields = {}): ObjectSchema {
  const names = Object.keys(required);
  return { type: 'object', properties: { ...required, ...optional }, ...(names.length > 0 ? { required: names } : {}), additionalProperties: false };
}

const tool = (description: string, required: Fields = {}, optional: Fields = {}): ToolSchema => ({ description, inputSchema: obj(required, optional) });

const sliceId = str('The slice id.');
const milestoneId = str('The milestone id.');
const runId = str('The run id.');
const dispatchId = str('The dispatch id.');
const texts = list(str());
const sliceOrMilestone = { sliceId, milestoneId };
const choiceLabel = str('One choice, as a plain string (never an object).');
const upload = obj({}, {
  hint: str('A short plain hint saying which files the owner may attach.'),
  accept: str('Which files may be attached, e.g. ".png,.pdf".'),
  multiple: bool('Whether several files may be attached (default true).'),
});
/** Strict: a `header`, or any other field it does not name, is refused. */
const question = obj({ question: str('What is asked, worded differently from any other question in the same call.') }, {
  options: list(choiceLabel, 'Plain string choices, e.g. ["Yes", "No"]; none asks for a written answer. Never objects.'),
  multiSelect: bool('Whether several options may be picked (default: one).'),
  upload,
});
const finding = obj({ text: str('What is wrong and what to do about it.') }, { severity: choice(['must', 'small']), file: str(), line: int() });

/** One ordered fallback model of a workflow step, as `global.workflows.change` takes it. */
const stepModel = obj({ runner: str('The subscription it runs on.'), model: str('The model id.') }, {
  effort: choice(EFFORTS, 'How hard it thinks: "default" (or none) is the runner\'s own; the rest must be one its subscription '
    + 'advertises (its thought_level option in ai_tools), as "xhigh" and "max" are only on some runners.'), speed: choice(SPEEDS, 'Default: the runner\'s.'),
});
/** One workflow step: what runs it (a role and its models, or an adapter) and its limits. Absent role, adapter or idle limit: none. */
const workflowStep = obj({
  step_name: str(), step_type: choice(STEP_TYPES), enabled: bool('A disabled step keeps its models but is skipped.'),
  models: list(stepModel, 'Ordered fallbacks for an agent, review or repair step; [] for an adapter step.'),
  max_retries: int('Retries after a failure, 0 or more.'), timeout_ms: int('The step\'s time limit, 1 or more.'),
}, {
  role: str('The agent a model step runs as (omit when none).'), adapter: str('What an adapter step runs (omit when none).'),
  idle_timeout_ms: int('How long the step may go quiet, 1 or more (omit when none).'), token_or_cost_cap: num('The step\'s spending cap, above 0.'),
});
const workflow = obj({
  slug: str('The workflow\'s key: an existing slug changes it.'), title: str(), kind: choice(WORKFLOW_KINDS), usesWorktree: bool(),
  onFailure: choice(FAILURE_POLICIES), steps: { ...list(workflowStep, 'Every step, in order.'), minItems: 1 },
});
const projectScoped = bool('This project\'s override, not the host\'s own workflow.');
/** slice_save's description carries the canonical plan template, so a plan is written right the first time. */
const SLICE_SAVE_DESCRIPTION = [
  'Add a slice to a milestone, or change one by its id. Plan format (use "- [ ] " checkboxes, not plain bullets or numbers):',
  '## Outcome',
  '<what changes and why>',
  'Simpler because: <what this removes, reuses or replaces>',
  '## Acceptance',
  '- [ ] <check> (proof: tests | id: short-id)',
  '## Tasks',
  '- [ ] <task>',
].join('\n');

/** Each tool's schema, by name: the registry in `tools.ts` is keyed by exactly these names. */
export const TOOL_SCHEMAS = {
  // An agent's own: reports, designs, verdicts, questions, notes and knowledge
  show_file: tool('Show the owner a file in Relay, as a line in your reply that opens it.', { path: str('The file, from the project\'s top folder.') }),
  write_report: tool('Keep a written report in Relay\'s records.', { title: str(), markdown: str('The report, in Markdown.') }),
  save_design: tool('Keep a mock-up in Relay\'s records for the owner to look at before a build.', { title: str(), html: str('The mock-up, as one HTML page.') }),
  verdict: tool('Give your one verdict on the review step you were given.', { verdict: choice(REVIEW_VERDICTS) }, {
    summary: str('Your review in a few lines.'), findings: list(finding),
    checks: list(obj({ checkId: str('The acceptance check\'s id, as the plan gives it.'), met: bool() }, { reason: str() }),
      'Your ruling on each of the slice\'s acceptance checks, with why.'),
  }),
  // The task and dispatch are the caller's own, known from its session: a worker never names them.
  report_done: tool('Report the end of your task, exactly once, even when you could not do it.', {
    outcome: choice(['succeeded', 'failed']), summary: str('What you did, or what stopped you.'),
  }, {
    files: texts, changes: list(obj({ file: str(), why: str() }), 'Each file you changed, with its reason.'),
    doesNow: str('What the project does now, in one plain sentence for the owner.'),
    verdict: choice(['approved', 'approved_with_fixes', 'changes_needed']), findings: list(finding),
  }),
  ask: tool('Ask your coordinator a question; the answer arrives as a new message.', { question: str() }),
  task_done: tool('Tick one of your slice plan\'s tasks as done.', { task: int('The task\'s number in the plan.') }),
  ask_user: tool(
    'Ask the owner 1 to 4 questions as one card in the chat; their answers arrive as your next message. Pass "questions" '
    + '(1 to 4) or one "question". Options are plain strings (e.g. ["Yes", "No"]), never objects with a label or '
    + 'description; there is no "header" field. The card always adds its own "Other…" choice for a written answer.',
    {},
    {
      questions: { ...list(question, 'The questions, 1 to 4 of them, shown as one stepped card.'), minItems: 1, maxItems: 4 },
      question: str('One question alone, instead of "questions".'),
      options: list(choiceLabel, 'Plain string choices for "question"; none asks for a written answer.'),
      multiSelect: bool('Whether several of "options" may be picked.'),
      upload,
    },
  ),
  chat_history: tool('Read back this chat: its latest messages, or those matching words.', {}, {
    query: str('Words to search for; none reads the latest.'), limit: int('At most this many, 1 or more.'),
  }),
  propose_note: tool('Propose a note for a knowledge pack\'s notes ("note"), or a whole pack file ("file", "summary" and "content").', { pack: str() }, {
    note: str('The note, added as the last line of the pack\'s notes.'), file: str('The pack file proposed, e.g. "pack.md".'),
    summary: str('What the proposed file is, in one line.'), content: str('The proposed file\'s whole text.'),
  }),
  knowledge_get: tool('Read a knowledge pack, or one file of it.', { pack: str() }, { file: str() }),
  // Coordination: runs, tasks, workers and mail
  run_create: tool('Start a run you will coordinate by giving tasks to other agents.', { objective: str() }, { specPath: str() }),
  task_create: tool('Add a self-contained task to your run.', { runId, title: str(), spec: str() }, {
    role: choice(['build', 'check', 'review', 'other']), dependsOn: list(str(), 'Ids of tasks that must be completed first.'),
  }),
  worker_start: tool('Give a ready task to an agent; its report arrives later as a message.', { taskId: str(), agent: str() }, {
    worktree: choice(['run', 'current', 'new']), sessionId: str('For a follow-up: the session of a worker that knows the work.'),
  }),
  worker_stop: tool('Stop a worker of yours.', { dispatchId }),
  worker_read: tool('Read any step dispatch of this project, read-only: a worker\'s, or a pipeline slice or release step (its route, outcome, findings, transcript most recent last, and newest check runs).', { dispatchId }, {
    limit: int('At most this many transcript items, 1 to 200 (default 50).'), before: int('Only items before this ordinal: the `more.before` of the page read last.'),
  }),
  run_finish: tool('Record your run as finished.', { runId, outcome: choice(['completed', 'failed']) }, { summary: str() }),
  send: tool('Send a message to a worker of yours (by dispatch id) or to "coordinator".', { to: str(), subject: str(), body: str() }),
  reply: tool('Answer a message you received.', { messageId: str(), body: str() }),
  inbox: tool('Your messages: the unread ones, by default.', {}, {
    includeRead: bool('Also read messages already read.'), limit: int('At most this many, 1 or more (default 50).'),
    markRead: bool('Mark the unread ones read (default true).'),
  }),
  // The roadmap as a plan, and slices in execution
  roadmap_status: tool('The roadmap: its milestones and slices, and where each stands; the whole of it by default.', {}, {
    milestoneId: str('Only this milestone.'),
    state: choice(LIFECYCLE_STATES, 'Only slices in this state.'),
    includeShipped: bool('Also the milestones already released.'),
  }),
  roadmap_item: tool('One slice or milestone in full.', { target: choice(['slice', 'milestone']) }, sliceOrMilestone),
  milestone_save: tool('Add a milestone, or change one by its id.', { title: str() }, {
    purpose: str('What the milestone is for, as roadmap_status shows it.'), milestoneId,
  }),
  milestone_remove: tool('Ask the owner to remove a milestone.', { milestoneId }),
  slice_save: tool(SLICE_SAVE_DESCRIPTION, { title: str(), plan: str('The plan, in Markdown.') }, {
    kind: choice(SLICE_KINDS), sliceId, milestoneId: str('The milestone a new slice belongs to.'),
    workflowSlug: strOrNull('The workflow the slice is built with, when not the one its kind names; null or "" for that one.'),
    deps: list(str('A slice id.'), 'The slices that must be merged before this one is built.'),
  }),
  slice_remove: tool('Ask the owner to remove a slice.', { sliceId }),
  slice_build: tool('Start building a slice, or a milestone\'s slices.', {}, { ...sliceOrMilestone, whenReady: bool() }),
  try_again: tool('Try a failed slice or milestone again.', {}, sliceOrMilestone),
  slice_mark: tool('Put a slice being built back to Planned.', { sliceId, as: choice(['not_done']), reason: str() }),
  investigation_save: tool('Write a question on a milestone, or its answer.', { milestoneId }, {
    question: str(), mode: choice(['look', 'spike']), task: str(), investigationId: str(), answer: str(), shortAnswer: str(), report: str(),
  }),
  decision_save: tool('Record a decision on a milestone.', { milestoneId, sentence: str(), reason: str() }, { investigationId: str() }),
  slice_stop: tool('Stop a slice being built.', { sliceId }),
  slice_revert: tool('Revert a merged slice.', { sliceId }),
  slice_move: tool('Move a slice to another milestone.', { sliceId, to: milestoneId }, { after: sliceId }),
  failure_settle: tool('Ask the owner to settle a failure.', { action: choice(['switch', 'allow']) }, sliceOrMilestone),
  tests_run: tool('Run the project\'s tests on a slice, a milestone or the project as it is.', {}, sliceOrMilestone),
  // The running product
  product_run: tool('The running product: its status and log, or start, stop, restart or refresh it.', {
    do: choice(['status', 'start', 'stop', 'restart', 'log', 'refresh']),
  }, { target: str(), paths: texts }),
  product_services: tool('The product\'s services: list them, read one\'s log, or restart one.', { do: choice(['list', 'log', 'restart']) }, { name: str() }),
  product_backup: tool('The product\'s backups: list them, or take one now.', { do: choice(['list', 'now']) }),
  backup_restore: tool('Ask the owner to restore a backup.', { backup: str() }),
  run_recipe_save: tool('Save how the product is run.', {}, {
    start: str(), stop: str(), url: str(), content: texts, backup: str(), restore: str(), prove: bool(),
  }),
  build_recipe_save: tool('Save how the product is built.', {}, {
    install: texts, test: str(), link: texts, copy: texts, ports: list(obj({ name: str(), port: int() })), data: texts,
  }),
  preview_status: tool('The preview: whether it runs, and where.', {}, {
    includeTargets: bool('Also the branches and worktrees it can show (default true).'), service: str('Only this service.'),
  }),
  preview_logs: tool('The preview\'s log lines.', {}, { service: str(), lines: int('At most this many lines, 1 or more.') }),
  preview_snapshot: tool('A snapshot of a preview page.', {}, { path: str() }),
  preview_exec: tool('Run a command in a preview service.', { service: str(), command: str() }),
  // Settings, releases and set-up
  project_setting_set: tool('Set one of the project\'s settings.', { setting: str(), value: str() }, { agent: str() }),
  release_go: tool('Ask the owner to release a milestone.', { milestoneId }),
  release_recipe_save: tool('Save how the project is released.', { how: choice(['found', 'tag', 'command', 'registry', 'none']) }, {
    command: str(), registry: str(), image: str(), dockerfile: str(), context: str('The docker build context, a folder in the repository.'),
  }),
  project_setup: tool('The project\'s set-up items: list them, or act on one.', {
    do: choice(['list', 'fix', 'note', 'not_now', 'hide', 'forget']),
  }, { id: str(), action: str(), value: str() }),
  ai_tools: tool('The host\'s AI tools (subscriptions) and its workflows; the presets and registry agents one can be added from only when asked.', {}, {
    include: list(choice(['subscriptions', 'workflows', 'presets', 'registry']), 'What to list (default: subscriptions and workflows).'),
  }),
  workflow_save: tool('Add a workflow or change one (given whole), or reset a built-in one to its default.', {}, {
    workflow, reset: str('The slug of a built-in workflow to reset, instead of "workflow".'), projectScoped,
  }),
  workflow_remove: tool('Ask the owner to remove a custom workflow, or this project\'s override of one.', { slug: str('The workflow.') }, { projectScoped }),
  subscription_change: tool('Add, edit, remove, update or sign in to a subscription, or refresh its usage.', {
    do: choice(['add', 'edit', 'remove', 'refresh_usage', 'check_updates', 'update', 'carry_on', 'sign_in']),
  }, {
    id: str('The subscription; none for every one, where that is allowed.'), label: str(), providerKey: str('The runner it is a subscription of.'),
    force: bool(), targetVersion: str(), methodId: str('The sign-in method.'),
  }),
  subscription_probe: tool('Ask a subscription\'s tool (or every one\'s) which models it offers now.', {}, { id: str('The subscription.'), force: bool() }),
  house_rules: tool('Read or change the house rules.', { scope: choice(['project', 'app']) }, { text: str(), note: str() }),
  project_remove: tool('Ask the owner to remove the project.', { work: choice(['later', 'merge', 'discard']), data: choice(['keep', 'delete']) }),
  command_run: tool('Ask the owner to run a command.', { command: str(), summary: str() }, { cwd: str() }),
  // Git, health and efficiency
  git_status: tool('What git holds, for the project or one slice.', {}, { sliceId }),
  git_tidy: tool('Tidy git: drop a stash, remove a copy, or commit first.', { do: choice(['drop_stash', 'remove_copy', 'commit_first']) }, {
    stash: str(), copy: str(), message: str(),
  }),
  relay_health: tool('What Relay noticed going wrong with itself.', {}, { dismiss: bool() }),
  efficiency_report: tool('What the steps cost, ranked by model, how each check command ran, and suggestions for spending less; the last 30 days by default.', {}, {
    workflowSlug: str(), workflowKind: choice(WORKFLOW_KINDS), stepName: str(), sliceKind: choice(SLICE_KINDS),
    since: int('Epoch milliseconds.'), until: int('Epoch milliseconds.'), includeSuggestions: bool('Add suggestions for spending less (default true).'),
  }),
  // Knowledge topics
  knowledge_status: tool('The knowledge topics and how each stands.', {}, { refresh: str(), deep: bool(), check: bool() }),
  topic_save: tool('Add a knowledge topic, or change one; with "file" and "text", write one Markdown file of an existing topic.', {}, {
    topic: str(), title: str(), description: str(), covers: texts, everyone: bool(), reviewEvery: str(),
    minEffort: choice(['none', 'low', 'medium', 'high']), reviewers: texts,
    file: str('A Markdown (.md) file of the topic to write; pack.md must keep a head that reads.'), text: str('The file\'s whole text.'),
  }),
  topic_remove: tool('Ask the owner to remove knowledge topics.', { topics: texts }),
  // Agents and chats
  agent_read: tool('Every agent (name, role, whether it only looks), or one agent in full.', {}, { name: str('The agent to read in full.') }),
  agent_save: tool('Add an agent, or change one.', { name: str() }, {
    new: bool(), renameTo: str(), instructions: str(), description: str(), icon: str(), effort: str(),
    access: choice(['read-only', 'auto', 'asks']), tier: str(), handoffs: texts, knowledge: texts, maxRounds: int(), default: bool(),
  }),
  agent_remove: tool('Ask the owner to remove agents.', { agents: texts }),
  agent_reset: tool('Ask the owner to reset an agent to its default.', { name: str() }),
  chat_manage: tool('List chats, or read, steer or stop chats and running workers.', { do: choice(['list', 'read', 'steer', 'stop']) }, {
    chats: list(str(), 'Chat ids, or the session ids of running workers (read, steer, stop).'), text: str('What to steer with.'),
  }),
  needs_dismiss: tool('Dismiss what a chat needs from the owner.', { chat: str() }, { question: str() }),
} satisfies Readonly<Record<string, ToolSchema>>;

export type ToolName = keyof typeof TOOL_SCHEMAS;

/** What a value is, as an error names it. */
const kindOf = (value: unknown): string =>
  value === null ? 'null' : Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value;

const typesOf = (schema: JsonSchema): readonly JsonType[] => (typeof schema.type === 'string' ? [schema.type] : schema.type);

function matchesType(type: JsonType, value: unknown): boolean {
  switch (type) {
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'array':
      return Array.isArray(value);
    case 'integer':
      return Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'null':
      return value === null;
    default:
      return typeof value === type;
  }
}

const at = (path: string, key: string): string => (path === '' ? key : `${path}.${key}`);

function objectIssues(schema: JsonSchema, value: Readonly<Record<string, unknown>>, path: string): string[] {
  const fields = schema.properties ?? {};
  const missing = (schema.required ?? []).filter((key) => value[key] === undefined).map((key) => `${at(path, key)}: missing`);
  const unknown = Object.keys(value).filter((key) => !Object.hasOwn(fields, key)).map((key) => `${at(path, key)}: unknown field`);
  const checked = Object.entries(fields).flatMap(([key, field]) => (value[key] === undefined ? [] : issuesOf(field, value[key], at(path, key))));
  return [...missing, ...unknown, ...checked];
}

/** Why an array of `length` items is too short or too long for `schema`. */
function countIssues(schema: JsonSchema, length: number, field: string): string[] {
  if (schema.minItems !== undefined && length < schema.minItems) return [`${field}: expected at least ${schema.minItems} items, got ${length}`];
  if (schema.maxItems !== undefined && length > schema.maxItems) return [`${field}: expected at most ${schema.maxItems} items, got ${length}`];
  return [];
}

/** Every way `value` breaks `schema`, each naming its field: `questions: expected array, got string`. */
function issuesOf(schema: JsonSchema, value: unknown, path: string): string[] {
  const field = path === '' ? 'arguments' : path;
  const types = typesOf(schema);
  if (!types.some((type) => matchesType(type, value))) return [`${field}: expected ${types.join(' or ')}, got ${kindOf(value)}`];
  if (schema.enum && !schema.enum.includes(value as string)) return [`${field}: expected one of ${schema.enum.join(', ')}, got ${JSON.stringify(value)}`];
  if (Array.isArray(value)) return [...countIssues(schema, value.length, field), ...(schema.items ? value.flatMap((item, index) => issuesOf(schema.items as JsonSchema, item, `${path}[${index}]`)) : [])];
  return types.includes('object') && value !== null ? objectIssues(schema, value as Readonly<Record<string, unknown>>, path) : [];
}

/** Why `args` do not fit tool `name`'s schema (every issue, joined), or null when they do. */
export function validateToolArgs(name: string, args: unknown): string | null {
  if (!Object.hasOwn(TOOL_SCHEMAS, name)) return `there is no tool named ${name}`;
  const issues = issuesOf(TOOL_SCHEMAS[name as ToolName].inputSchema, args, '');
  return issues.length === 0 ? null : issues.join('; ');
}
