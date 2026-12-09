/**
 * Every MCP tool's JSON Schema, as `tools/list` publishes it to runners, and the one check of a call's arguments
 * against it: the schema a runner reads is the schema a call is held to, so the two never drift. Tools a v3 handler
 * serves are written to that handler's arguments; the rest carry v2's arguments (the parity source), with v3's id
 * names (`sliceId`, `milestoneId`).
 */
import { LIFECYCLE_STATES } from './lifecycle';
import { EFFORTS, FAILURE_POLICIES, REVIEW_VERDICTS, SLICE_KINDS, SPEEDS, STEP_TYPES, WORKFLOW_KINDS } from './pipeline';

type JsonType = 'object' | 'array' | 'string' | 'integer' | 'number' | 'boolean' | 'null';

/**
 * The part of JSON Schema the tools use. An object with `additionalProperties: false` is strict: a key its `properties`
 * do not name is refused. A field that may be cleared with null names both types. `oneOf` lists alternatives of which
 * exactly one must fit as well (an alternative naming no `additionalProperties` only adds its own rules).
 */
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
  readonly minLength?: number;
  readonly minimum?: number;
  readonly oneOf?: readonly JsonSchema[];
}

type ObjectSchema = JsonSchema & { readonly type: 'object'; readonly properties: Readonly<Record<string, JsonSchema>> };

/** A tool as `tools/list` describes it: its display title, what it does, and the object of arguments it takes. */
export interface ToolSchema {
  readonly title: string;
  readonly description: string;
  readonly inputSchema: ObjectSchema;
}

type Fields = Readonly<Record<string, JsonSchema>>;

// Every field helper takes its description, so no published parameter goes undescribed.
const str = (description: string): JsonSchema => ({ type: 'string', description });
/** A string that may not be empty. */
const text = (description: string): JsonSchema => ({ type: 'string', description, minLength: 1 });
/** A string that null clears. */
const strOrNull = (description: string): JsonSchema => ({ type: ['string', 'null'], description });
const int = (description: string, minimum?: number): JsonSchema => ({ type: 'integer', description, ...(minimum === undefined ? {} : { minimum }) });
const num = (description: string): JsonSchema => ({ type: 'number', description });
const bool = (description: string): JsonSchema => ({ type: 'boolean', description });
const choice = (values: readonly string[], description: string): JsonSchema => ({ type: 'string', enum: values, description });
const list = (items: JsonSchema, description: string): JsonSchema => ({ type: 'array', items, description });
const texts = (description: string): JsonSchema => list({ type: 'string' }, description);

/** A strict object of `required` fields and `optional` ones. */
function obj(required: Fields, optional: Fields = {}): ObjectSchema {
  const names = Object.keys(required);
  return { type: 'object', properties: { ...required, ...optional }, ...(names.length > 0 ? { required: names } : {}), additionalProperties: false };
}

/** Exactly one of `fields` is given: each alternative requires its own. */
const exactlyOne = (...fields: readonly string[]): readonly JsonSchema[] => fields.map((field) => ({ type: 'object', required: [field] }));

const tool = (title: string, description: string, required: Fields = {}, optional: Fields = {}, oneOf?: readonly JsonSchema[]): ToolSchema => ({
  title, description, inputSchema: { ...obj(required, optional), ...(oneOf === undefined ? {} : { oneOf }) },
});

const sliceId = text('The slice id.');
const milestoneId = text('The milestone id.');
const runId = text('The run id.');
const dispatchId = text('The dispatch id.');
const sliceOrMilestone = { sliceId, milestoneId };
const ONE_TARGET = exactlyOne('sliceId', 'milestoneId');
const choiceLabel = str('One choice, as a plain string (never an object).');
const upload: JsonSchema = { description: 'Let the owner attach files to the answer.', ...obj({}, {
  hint: str('A short plain hint saying which files the owner may attach.'),
  accept: str('Which files may be attached, e.g. ".png,.pdf".'),
  multiple: bool('Whether several files may be attached (default true).'),
}) };
/** Strict: a `header`, or any other field it does not name, is refused. */
const question = obj({ question: text('What is asked, worded differently from any other question in the same call.') }, {
  options: list(choiceLabel, 'Plain string choices, e.g. ["Yes", "No"]; none asks for a written answer. Never objects.'),
  multiSelect: bool('Whether several options may be picked (default: one).'),
  upload,
});
const finding = obj({ text: text('What is wrong and what to do about it.') }, {
  severity: choice(['must', 'small'], '"must" blocks approval; "small" is a fix worth making.'),
  file: str('The file it is in, from the project\'s top folder.'), line: int('The line it is at.', 1),
});
const findings = list(finding, 'What you found, one entry per issue.');

/** One ordered fallback model of a workflow step, as `global.workflows.change` takes it. */
const stepModel = obj({ runner: text('The subscription it runs on.'), model: text('The model id.') }, {
  effort: choice(EFFORTS, 'How hard it thinks: "default" (or none) is the runner\'s own; the rest must be one its subscription '
    + 'advertises (its thought_level option in ai_tools), as "xhigh" and "max" are only on some runners.'),
  speed: choice(SPEEDS, 'How fast it answers. Default: the runner\'s.'),
});
/** One workflow step: what runs it (a role and its models, or an adapter) and its limits. Absent role, adapter or idle limit: none. */
const workflowStep = obj({
  step_name: text('The step\'s name, unique in its workflow.'), step_type: choice(STEP_TYPES, 'What kind of step it is.'),
  enabled: bool('A disabled step keeps its models but is skipped.'),
  models: list(stepModel, 'Ordered fallbacks for an agent, review or repair step; [] for an adapter step.'),
  max_retries: int('Retries after a failure.', 0), timeout_ms: int('The step\'s time limit in milliseconds.', 1),
}, {
  role: str('The agent a model step runs as (omit when none).'), adapter: str('What an adapter step runs (omit when none).'),
  idle_timeout_ms: int('How long in milliseconds the step may go quiet (omit when none).', 1), token_or_cost_cap: num('The step\'s spending cap, above 0.'),
});
const workflow: JsonSchema = { description: 'The whole workflow saved, every step included.', ...obj({
  slug: text('The workflow\'s key: an existing slug changes it.'), title: text('The workflow\'s display name.'),
  kind: choice(WORKFLOW_KINDS, 'What the workflow is for.'), usesWorktree: bool('Whether it builds in its own git worktree.'),
  onFailure: choice(FAILURE_POLICIES, 'What happens when a step fails for good.'), steps: { ...list(workflowStep, 'Every step, in order.'), minItems: 1 },
}) };
const projectScoped = bool('This project\'s override, not the host\'s own workflow.');
/** How a subscription's tool is started: run without a shell, and refused shell syntax all the same. */
const launch: JsonSchema = { description: 'How its tool is started ("add" and "edit"): a custom ACP tool, or a binary already installed.', ...obj({
  command: text('The command run, without a shell.'),
}, {
  args: texts('Its arguments (default none).'),
  env: { type: 'object', description: 'Environment variables it is started with, each a string (default none).' },
}) };

/** The project's own settings, then the host's: the names `project_setting_set` takes. */
const PROJECT_SETTINGS = [
  'check_command', 'release_by_itself', 'merge_pull_requests', 'lead_runner', 'lead_model', 'lead_effort', 'worker_retention_days',
  'inline_payload_max_bytes', 'theme', 'highlight', 'notify', 'spillWatermarkPercent', 'leadDefault', 'governorReservedCores',
  'governorTestSlots', 'governorCoresPerTest', 'notifyEvents.questions', 'notifyEvents.failures', 'notifyEvents.usageLimit',
  'notifyEvents.releaseReady', 'notifyEvents.milestoneReleased', 'notifyEvents.sliceCompleted', 'notifyEvents.updateAvailable',
  'notifyEvents.previewFailed', 'notifyEvents.leadReplied',
];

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
  show_file: tool('Show file', 'Show the owner a file in Relay, as a line in your reply that opens it.', {
    path: text('The file, from the project\'s top folder; "path:line" opens it at that line.'),
  }),
  write_report: tool('Write report', 'Keep a written report in Relay\'s records.', {
    title: text('The report\'s title.'), markdown: text('The report, in Markdown.'),
  }),
  save_design: tool('Save design', 'Keep a mock-up in Relay\'s records for the owner to look at before a build.', {
    title: text('The mock-up\'s title.'), html: text('The mock-up, as one HTML page.'),
  }),
  verdict: tool('Give verdict', 'Give your one verdict on the review step you were given.', { verdict: choice(REVIEW_VERDICTS, 'Your verdict on the work.') }, {
    summary: str('Your review in a few lines.'), findings,
    checks: list(obj({ checkId: text('The acceptance check\'s id, as the plan gives it.'), met: bool('Whether the work meets it.') }, {
      reason: str('Why it is met or not.'),
    }), 'Your ruling on each of the slice\'s acceptance checks, with why.'),
  }),
  // The task and dispatch are the caller's own, known from its session: a worker never names them.
  report_done: tool('Report done', 'Report the end of your task, exactly once, even when you could not do it.', {
    outcome: choice(['succeeded', 'failed'], 'Whether you did the task.'), summary: text('What you did, or what stopped you.'),
  }, {
    files: texts('The files you changed, from the project\'s top folder.'),
    changes: list(obj({ file: text('The file, from the project\'s top folder.'), why: text('Why it changed.') }), 'Each file you changed, with its reason.'),
    doesNow: str('What the project does now, in one plain sentence for the owner.'),
    verdict: choice(['approved', 'approved_with_fixes', 'changes_needed'], 'A review task\'s verdict.'), findings,
  }),
  ask: tool('Ask coordinator', 'Ask your coordinator a question; the answer arrives as a new message.', { question: text('What you need to know.') }),
  task_done: tool('Tick task', 'Tick one of your slice plan\'s tasks as done.', { task: int('The task\'s number in the plan, from 1.', 1) }),
  ask_user: tool(
    'Ask owner',
    'Ask the owner 1 to 4 questions as one card in the chat; their answers arrive as your next message. Pass exactly one of '
    + '"questions" (1 to 4) or "question". Options are plain strings (e.g. ["Yes", "No"]), never objects with a label or '
    + 'description; there is no "header" field. The card always adds its own "Other…" choice for a written answer.',
    {},
    {
      questions: { ...list(question, 'The questions, 1 to 4 of them, shown as one stepped card.'), minItems: 1, maxItems: 4 },
      question: text('One question alone, instead of "questions".'),
      options: list(choiceLabel, 'Plain string choices for "question"; none asks for a written answer.'),
      multiSelect: bool('Whether several of "options" may be picked.'),
      upload,
    },
    exactlyOne('questions', 'question'),
  ),
  chat_history: tool('Chat history', 'Read back this chat: a page of its latest messages (and `more.before` to page back; a page can begin mid-exchange, and `limit` counts items, so a few very large messages can still make a long page), or the newest matching words.', {}, {
    query: str('Words to search for; none reads the latest.'), limit: int('At most this many, 1 to 200 (default 50).', 1),
    before: int('Only messages before this ordinal: the `more.before` of the page read last, or just past a match\'s ordinal. Not with query.'),
  }),
  propose_note: tool('Propose note', 'Propose a note for a knowledge pack\'s notes ("note"), or a whole pack file ("file", "summary" and "content").', {
    pack: text('The knowledge pack it is for.'),
  }, {
    note: str('The note, added as the last line of the pack\'s notes.'), file: str('The pack file proposed, e.g. "pack.md".'),
    summary: str('What the proposed file is, in one line.'), content: str('The proposed file\'s whole text.'),
  }),
  knowledge_get: tool('Read knowledge', 'Read a knowledge pack, or one file of it.', { pack: text('The knowledge pack.') }, {
    file: str('One file of the pack, e.g. "pack.md"; none reads the whole pack.'),
  }),
  // Coordination: runs, tasks, workers and mail
  run_create: tool('Create run', 'Start a run you will coordinate by giving tasks to other agents.', { objective: text('What the run is to achieve.') }, {
    specPath: str('A file holding the run\'s fuller spec, from the project\'s top folder.'),
  }),
  task_create: tool('Create task', 'Add a self-contained task to your run.', {
    runId, title: text('The task\'s title.'), spec: text('Everything the agent needs to do the task.'),
  }, {
    role: choice(['build', 'check', 'review', 'other'], 'What kind of task it is.'), dependsOn: texts('Ids of tasks that must be completed first.'),
  }),
  worker_start: tool('Start worker', 'Give a ready task to an agent; its report arrives later as a message.', {
    taskId: text('The task to give.'), agent: text('The agent\'s name or role (any case).'),
  }, {
    worktree: choice(['run', 'current', 'new'], 'Where it works: the run\'s worktree, the current folder, or a new worktree (default: run, or current for a look-only task).'),
    sessionId: str('For a follow-up: the session of a worker that knows the work.'),
  }),
  worker_stop: tool('Stop worker', 'Stop a worker of yours.', { dispatchId }),
  worker_read: tool('Read worker', 'Read any step dispatch of this project, read-only: a worker\'s, or a pipeline slice or release step (its route, outcome, findings, transcript most recent last, and newest check runs).', { dispatchId }, {
    limit: int('At most this many transcript items, 1 to 200 (default 50).', 1), before: int('Only items before this ordinal: the `more.before` of the page read last.', 0),
  }),
  run_finish: tool('Finish run', 'Record your run as finished.', { runId, outcome: choice(['completed', 'failed'], 'How the run ended.') }, {
    summary: str('What the run did, in a few lines.'),
  }),
  send: tool('Send message', 'Send a message to a worker of yours (by dispatch id) or to "coordinator".', {
    to: text('A worker\'s dispatch id, or "coordinator".'), subject: text('The message\'s subject.'), body: text('The message.'),
  }),
  reply: tool('Reply', 'Answer a message you received.', { messageId: text('The message answered.'), body: text('The answer.') }),
  inbox: tool('Inbox', 'Your messages: the unread ones (oldest first, then marked read), by default. When `more` is `{ repeat: true }`, call again for the next unread ones; with includeRead, `more.before` pages back.', {}, {
    includeRead: bool('Also read messages already read (newest first).'), limit: int('At most this many, 1 to 200 (default 50).', 1),
    before: int('Only messages with a lower id; for includeRead only: the `more.before` of the page read last.'),
    markRead: bool('Mark the unread ones read (default true).'),
  }),
  // The roadmap as a plan, and slices in execution
  roadmap_status: tool('Roadmap status', 'The roadmap: its milestones and slices, and where each stands, each slice with its outcome line (roadmap_item reads a plan in full); every unreleased milestone by default.', {}, {
    milestoneId: str('Only this milestone.'),
    state: choice(LIFECYCLE_STATES, 'Only slices in this state.'),
    includeShipped: bool('Also the milestones already released.'),
  }),
  roadmap_item: tool('Roadmap item', 'One slice (target "slice" with sliceId) or milestone (target "milestone" with milestoneId) in full.', {
    target: choice(['slice', 'milestone'], 'Whether a slice or a milestone is read.'),
  }, sliceOrMilestone, [
    { type: 'object', description: 'target "slice" with sliceId', properties: { target: choice(['slice'], 'A slice.') }, required: ['sliceId'] },
    { type: 'object', description: 'target "milestone" with milestoneId', properties: { target: choice(['milestone'], 'A milestone.') }, required: ['milestoneId'] },
  ]),
  milestone_save: tool('Save milestone', 'Add a milestone, or change one by its id.', { title: text('The milestone\'s title.') }, {
    purpose: str('What the milestone is for, as roadmap_status shows it.'), milestoneId: text('The milestone to change; none adds one.'),
  }),
  milestone_remove: tool('Remove milestone', 'Ask the owner to remove a milestone.', { milestoneId }),
  slice_save: tool('Save slice', SLICE_SAVE_DESCRIPTION, { title: text('The slice\'s title.'), plan: text('The plan, in Markdown.') }, {
    kind: choice(SLICE_KINDS, 'What kind of change the slice is.'), sliceId: text('The slice to change; none adds one.'),
    milestoneId: text('The milestone a new slice belongs to.'),
    workflowSlug: strOrNull('The workflow the slice is built with, when not the one its kind names; null or "" for that one.'),
    deps: texts('The slice ids that must be merged before this one is built.'),
  }),
  slice_remove: tool('Remove slice', 'Ask the owner to remove a slice.', { sliceId }),
  slice_build: tool('Build slice', 'Start building a slice (sliceId) or a milestone\'s ready slices (milestoneId); with neither, whenReady: true '
    + 'queues every ready slice in the project.', {}, {
    ...sliceOrMilestone, whenReady: bool('With sliceId: queue it to start once what it depends on is merged. With neither id: build every ready slice of the project.'),
  }),
  try_again: tool('Try again', 'Try a failed slice or milestone again: give exactly one of sliceId or milestoneId.', {}, sliceOrMilestone, ONE_TARGET),
  slice_mark: tool('Mark slice', 'Put a slice being built back to Planned.', { sliceId, reason: text('Why it goes back.') }, {
    as: choice(['not_done'], 'What it is marked; "not_done" (the default) puts it back to Planned.'),
  }),
  investigation_save: tool('Save investigation', 'Write a question on a milestone (question), or answer one (investigationId with answer).', { milestoneId }, {
    question: str('The question asked.'), mode: choice(['look', 'spike'], 'How it is answered: by looking (default), or by a throwaway spike.'),
    task: str('What to do to answer it.'), investigationId: str('The investigation answered; none writes a new question.'),
    answer: str('The full answer.'), shortAnswer: str('The answer in one line.'), report: str('A report backing the answer.'),
  }),
  decision_save: tool('Save decision', 'Record a decision on a milestone.', {
    milestoneId, sentence: text('The decision, in one sentence.'), reason: text('Why it was decided.'),
  }, { investigationId: str('The investigation it settles.') }),
  slice_stop: tool('Stop slice', 'Stop a slice being built.', { sliceId }),
  slice_revert: tool('Revert slice', 'Revert a merged slice.', { sliceId }),
  slice_move: tool('Move slice', 'Move a slice to another milestone.', { sliceId, to: text('The milestone it moves to.') }, {
    after: text('The slice it goes after; none puts it first.'),
  }),
  failure_settle: tool('Settle failure', 'Ask the owner to settle a failure, or a slice waiting at a gate: give exactly one of sliceId or milestoneId.', {
    action: choice(['switch', 'allow', 'approve', 'request_changes'],
      '"switch" tries another model; "allow" lets one slice carry on past its failure; "approve" or "request_changes" answers one slice\'s gate.'),
  }, { ...sliceOrMilestone, note: str('The note sent with a gate\'s answer ("approve" or "request_changes").') }, ONE_TARGET),
  tests_run: tool('Run tests', 'Run the project\'s tests on a slice, a milestone or the project as it is; their outputs together are clipped to 16,000 characters (each check run keeps its whole output).', {}, {
    ...sliceOrMilestone,
    wait: bool('Wait for the checks to end (default true); false answers at once with a jobId, for a long check.'),
    jobId: str('A job started with wait false: read whether it still runs, or its results.'),
  }),
  // The running product
  product_run: tool('Run product', 'The running product: its status and log, start, stop, restart or refresh it, or pin it (keep it running while idle).', {
    do: choice(['status', 'start', 'stop', 'restart', 'log', 'refresh', 'pin', 'unpin'], 'What to do: "pin" keeps it running however long it is idle; "unpin" lets it stop.'),
  }, {
    target: str('The branch or folder to start or restart; none keeps the current one.'),
    paths: texts('Not taken: refresh brings the whole product up to date.'),
  }),
  product_services: tool('Product services', 'The product\'s services: list them, read one\'s log, or restart one.', {
    do: choice(['list', 'log', 'restart'], 'What to do.'),
  }, { name: str('The service (needed to restart; none logs them all).') }),
  product_backup: tool('Product backup', 'Back up the running product\'s data now, with its run recipe\'s backup command; answers the backup\'s id.', {
    do: choice(['now'], 'What to do: "now" takes a backup at once.'),
  }),
  backup_restore: tool('Restore backup', 'Ask the owner to restore the product\'s data from a backup.', { backup: text('The backup id product_backup answered.') }),
  run_recipe_save: tool('Save run recipe', 'Save how the product is run.', {}, {
    start: str('The command that starts it.'), stop: str('The command that stops it.'), url: str('Where it is reached once running.'),
    content: texts('Paths of content it serves.'), backup: str('The command that backs up its data.'), restore: str('The command that restores a backup.'),
    prove: bool('Start it now to prove the recipe works.'),
  }),
  build_recipe_save: tool('Save build recipe', 'Save how the product is built.', {}, {
    install: texts('Commands that install its dependencies.'), test: str('The command that tests it: the project check.'),
    link: texts('Paths linked into each worktree.'), copy: texts('Paths copied into each worktree.'),
    ports: list(obj({ name: text('What listens on it.'), port: int('The port number.', 1) }), 'Ports it listens on.'),
    data: texts('Paths holding its data.'),
  }),
  preview_status: tool('Preview status', 'The preview: whether it runs, and where.', {}, {
    includeTargets: bool('Also the branches and worktrees it can show (default true).'), service: str('Only this service.'),
  }),
  preview_logs: tool('Preview logs', 'The preview\'s log lines.', {}, {
    service: str('Only this service\'s lines.'), lines: int('At most this many lines.', 1),
  }),
  preview_snapshot: tool('Preview snapshot', 'A snapshot of a preview page.', {}, { path: str('The page\'s path, e.g. "/settings"; none takes the home page.') }),
  preview_exec: tool('Run in preview', 'Run a command in a preview service.', { service: text('The service it runs in.'), command: text('The command.') }),
  // Settings, releases and set-up
  project_setting_set: tool('Set setting', 'Set one of the project\'s or the host\'s settings.', {
    setting: choice(PROJECT_SETTINGS, 'The setting changed.'),
    value: str('The new value, as text: on/off for switches, a whole number for counts, "auto" or "none" to clear, JSON for leadDefault.'),
  }),
  release_go: tool('Release milestone', 'Ask the owner to release a milestone ("go"), or put its release off ("notYet") or dismiss it, which run at once.', { milestoneId }, {
    decision: choice(['go', 'notYet', 'dismiss'], 'The decision (default "go").'), note: str('Why the release is put off ("notYet" only).'),
  }),
  release_recipe_save: tool('Save release recipe', 'Save how the project is released.', {
    how: choice(['found', 'tag', 'command', 'registry', 'none'], 'How it is released: "found" saves what the repository suggests.'),
  }, {
    command: str('The release command ("command").'), registry: str('The image registry ("registry").'), image: str('The image name ("registry").'),
    dockerfile: str('The Dockerfile, from the project\'s top folder.'), context: str('The docker build context, a folder in the repository.'),
  }),
  project_setup: tool('Project setup', 'The project\'s set-up items: list them, or act on one.', {
    do: choice(['list', 'fix', 'note', 'not_now', 'hide', 'forget'], 'What to do.'),
  }, {
    id: str('The set-up item acted on.'), action: str('Not used; "do" says what to do.'), value: str('The fix\'s value ("fix") or the note ("note").'),
  }),
  ai_tools: tool('AI tools', 'The host\'s AI tools (subscriptions) and its workflows; the presets and registry agents one can be added from, '
    + 'and the host\'s live settings (theme, Lead default, spill watermark, resource governor cores and test slots), only when asked.', {}, {
    include: list(choice(['subscriptions', 'workflows', 'presets', 'registry', 'settings'], 'One part.'), 'What to list (default: subscriptions and workflows).'),
  }),
  workflow_save: tool('Save workflow', 'Add a workflow or change one (given whole), or reset a built-in one to its default: give exactly one of workflow or reset.', {}, {
    workflow, reset: text('The slug of a built-in workflow to reset, instead of "workflow".'), projectScoped,
  }, exactlyOne('workflow', 'reset')),
  workflow_remove: tool('Remove workflow', 'Ask the owner to remove a custom workflow, or this project\'s override of one.', { slug: text('The workflow.') }, { projectScoped }),
  subscription_change: tool('Change subscription', 'Add, edit, remove, update or sign in to a subscription, or refresh its usage.', {
    do: choice(['add', 'edit', 'remove', 'refresh_usage', 'check_updates', 'update', 'carry_on', 'sign_in'], 'What to do.'),
  }, {
    id: str('The subscription; none for every one, where that is allowed.'), label: str('Its display name.'), providerKey: str('The runner it is a subscription of.'),
    launch, force: bool('Refresh even when the last reading is fresh.'), targetVersion: str('The version to update to; none takes the latest.'), methodId: str('The sign-in method.'),
  }),
  subscription_probe: tool('Probe subscription', 'Ask a subscription\'s tool (or every one\'s) which models it offers now.', {}, {
    id: str('The subscription; none probes every one.'), force: bool('Probe even when the last probe is fresh.'),
  }),
  house_rules: tool('House rules', 'Read or change the house rules: none of text or note reads them.', {
    scope: choice(['project', 'app'], 'This project\'s rules, or every project\'s.'),
  }, { text: str('The rules\' whole new text.'), note: str('One rule added as the last line.') }),
  project_remove: tool('Remove project', 'Ask the owner to remove the project.', {
    work: choice(['later', 'merge', 'discard'], 'What happens to unmerged work.'), data: choice(['keep', 'delete'], 'Whether its files are kept.'),
  }),
  command_run: tool('Run command', 'Ask the owner to run a command.', { command: text('The command.'), summary: text('What it does and why, for the owner.') }, {
    cwd: str('The folder it runs in, from the project\'s top folder.'),
  }),
  // Git, health and efficiency
  git_status: tool('Git status', 'What git holds, for the project or one slice.', {}, { sliceId: text('Only this slice\'s worktree.') }),
  git_tidy: tool('Tidy git', 'Tidy git: drop a stash, remove a copy, or commit first.', {
    do: choice(['drop_stash', 'remove_copy', 'commit_first'], 'What to do.'),
  }, {
    stash: str('The stash dropped ("drop_stash").'), copy: str('The worktree copy removed ("remove_copy").'), message: str('The commit message ("commit_first").'),
  }),
  relay_health: tool('Relay health', 'What Relay noticed going wrong with itself.', {}, { dismiss: bool('Dismiss what it shows now.') }),
  efficiency_report: tool('Efficiency report', 'What the steps cost, ranked by model, how each check command ran, and suggestions for spending less; the last 30 days by default.', {}, {
    workflowSlug: str('Only this workflow.'), workflowKind: choice(WORKFLOW_KINDS, 'Only workflows of this kind.'), stepName: str('Only this step.'),
    sliceKind: choice(SLICE_KINDS, 'Only slices of this kind.'),
    since: int('From this time, in epoch milliseconds.', 0), until: int('Until this time, in epoch milliseconds.', 0),
    includeSuggestions: bool('Add suggestions for spending less (default true).'),
  }),
  // Knowledge topics
  knowledge_status: tool('Knowledge status', 'The knowledge topics and how each stands.', {}, {
    refresh: str('Refresh "all" topics, or one topic.'), deep: bool('Also list each topic\'s files.'), check: bool('Also list what changed under each topic.'),
  }),
  topic_save: tool('Save topic', 'Add a knowledge topic, or change one; with "file" and "text", write one Markdown file of an existing topic.', {}, {
    topic: str('The topic\'s key.'), title: str('Its display title.'), description: str('What it covers, in one line.'),
    covers: texts('Path globs it applies to.'), everyone: bool('Whether every agent reads it.'), reviewEvery: str('How often it is reviewed, e.g. "30d".'),
    minEffort: choice(['none', 'low', 'medium', 'high'], 'The least effort it is read at.'), reviewers: texts('The agents that review it.'),
    file: str('A Markdown (.md) file of the topic to write; pack.md must keep a head that reads.'), text: str('The file\'s whole text.'),
  }),
  topic_remove: tool('Remove topics', 'Ask the owner to remove knowledge topics.', { topics: { ...texts('The topics removed.'), minItems: 1 } }),
  // Agents and chats
  agent_read: tool('Read agents', 'Every agent (name, role and whether it is custom), or one agent in full.', {}, { name: str('The agent to read in full.') }),
  agent_save: tool('Save agent', 'Add an agent (new: true), or change one.', { name: text('The agent\'s name.') }, {
    new: bool('Add a new agent rather than change one.'), renameTo: str('A new name for a custom agent; built-in agents keep theirs.'),
    role: str('The slug workflow steps find this agent by.'), instructions: str('Its whole instructions (needed for a new agent).'),
    knowledge: texts('The knowledge packs it reads.'),
  }),
  agent_remove: tool('Remove agents', 'Ask the owner to remove custom agents.', { agents: { ...texts('The agents removed.'), minItems: 1 } }),
  agent_reset: tool('Reset agent', 'Ask the owner to reset a built-in agent to its default.', { name: text('The built-in agent.') }),
  chat_manage: tool('Manage chats', 'List chats, read, send to or stop chats, or steer chats and running workers.', {
    do: choice(['list', 'read', 'send', 'steer', 'stop'], 'What to do: "send" posts a new message to a chat, as the owner\'s message box does; "steer" redirects a turn in flight.'),
  }, {
    chats: texts('Chat ids, or the session ids of running workers (read, steer, stop).'), text: str('What to send or steer with.'),
  }),
  needs_dismiss: tool('Dismiss need', 'Dismiss what a chat needs from the owner.', { chat: text('The chat.') }, {
    question: str('Only this question of it; none dismisses all.'),
  }),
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

/** The edit distance between `a` and `b` (one row at a time: names are short). */
function distance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) row[j] = Math.min((previous[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1));
    previous = row;
  }
  return previous[b.length] ?? 0;
}

/**
 * The candidate `word` was most likely meant as, ignoring case: one a few edits away (about a third of its length), or
 * one it is a 4+ letter part of (`slice` for `sliceId`). Undefined when none is close.
 */
function closest(word: string, candidates: readonly string[]): string | undefined {
  const given = word.toLowerCase();
  let best: { candidate: string; cost: number } | undefined;
  for (const candidate of candidates) {
    const known = candidate.toLowerCase();
    const part = Math.min(given.length, known.length) >= 4 && (known.includes(given) || given.includes(known));
    const cost = part ? Math.min(1, distance(given, known)) : distance(given, known);
    if ((part || cost <= Math.max(1, Math.floor(word.length / 3))) && (best === undefined || cost < best.cost)) best = { candidate, cost };
  }
  return best?.candidate;
}

const didYouMean = (word: string, candidates: readonly string[]): string => {
  const near = closest(word, candidates);
  return near === undefined ? '' : ` (did you mean "${near}"?)`;
};

const at = (path: string, key: string): string => (path === '' ? key : `${path}.${key}`);

function objectIssues(schema: JsonSchema, value: Readonly<Record<string, unknown>>, path: string): string[] {
  const fields = schema.properties ?? {};
  const names = Object.keys(fields);
  const missing = (schema.required ?? []).filter((key) => value[key] === undefined).map((key) => `${at(path, key)}: missing`);
  const unknown = schema.additionalProperties === false
    ? Object.keys(value).filter((key) => !Object.hasOwn(fields, key)).map((key) => `${at(path, key)}: unknown field${didYouMean(key, names)}`)
    : [];
  const checked = Object.entries(fields).flatMap(([key, field]) => (value[key] === undefined ? [] : issuesOf(field, value[key], at(path, key))));
  return [...missing, ...unknown, ...checked];
}

/** Why an array of `length` items is too short or too long for `schema`. */
function countIssues(schema: JsonSchema, length: number, field: string): string[] {
  if (schema.minItems !== undefined && length < schema.minItems) return [`${field}: expected at least ${schema.minItems} items, got ${length}`];
  if (schema.maxItems !== undefined && length > schema.maxItems) return [`${field}: expected at most ${schema.maxItems} items, got ${length}`];
  return [];
}

/** What one `oneOf` alternative asks for, as an error names it. */
const alternative = (schema: JsonSchema): string => schema.description ?? (schema.required ?? []).join(' with ');

/** Why `value` fits none, or more than one, of `schema`'s `oneOf` alternatives. */
function oneOfIssues(schema: JsonSchema, value: unknown, field: string, path: string): string[] {
  if (schema.oneOf === undefined) return [];
  const fits = schema.oneOf.filter((option) => issuesOf(option, value, path).length === 0).length;
  if (fits === 1) return [];
  return [`${field}: expected exactly one of ${schema.oneOf.map(alternative).join(' | ')}, got ${fits === 0 ? 'none' : fits}`];
}

/** Why a scalar breaks `schema`'s own bounds: a string's length, a number's least value. */
function scalarIssues(schema: JsonSchema, value: unknown, field: string): string[] {
  if (typeof value === 'string' && schema.minLength !== undefined && value.length < schema.minLength) {
    return [`${field}: expected at least ${schema.minLength} characters, got ${value.length}`];
  }
  if (typeof value === 'number' && schema.minimum !== undefined && value < schema.minimum) return [`${field}: expected ${schema.minimum} or more, got ${value}`];
  return [];
}

/** Every way `value` breaks `schema`, each naming its field: `questions: expected array, got string`. */
function issuesOf(schema: JsonSchema, value: unknown, path: string): string[] {
  const field = path === '' ? 'arguments' : path;
  const types = typesOf(schema);
  if (!types.some((type) => matchesType(type, value))) return [`${field}: expected ${types.join(' or ')}, got ${kindOf(value)}`];
  if (schema.enum && !schema.enum.includes(value as string)) {
    return [`${field}: expected one of ${schema.enum.join(', ')}, got ${JSON.stringify(value)}${typeof value === 'string' ? didYouMean(value, schema.enum) : ''}`];
  }
  const own = Array.isArray(value)
    ? [...countIssues(schema, value.length, field), ...(schema.items ? value.flatMap((item, index) => issuesOf(schema.items as JsonSchema, item, `${path}[${index}]`)) : [])]
    : matchesType('object', value) ? objectIssues(schema, value as Readonly<Record<string, unknown>>, path) : scalarIssues(schema, value, field);
  return [...own, ...oneOfIssues(schema, value, field, path)];
}

/** A field's type as the accepted-fields summary shows it: `string`, `"a" | "b"`, `array of string`. */
function typeLabel(schema: JsonSchema): string {
  if (schema.enum) return schema.enum.map((value) => JSON.stringify(value)).join(' | ');
  const types = typesOf(schema).map((type) => (type === 'array' && schema.items ? `array of ${typeLabel(schema.items)}` : type));
  return types.join(' or ');
}

/** What tool `name` takes: each field with its type, the required ones marked, and any exactly-one-of rule. */
function acceptedFields(name: string, schema: JsonSchema): string {
  const required = new Set(schema.required ?? []);
  const fields = Object.entries(schema.properties ?? {}).map(([key, field]) => `${key}${required.has(key) ? ' (required)' : ''}: ${typeLabel(field)}`);
  const rule = schema.oneOf === undefined ? '' : `\nGive exactly one of: ${schema.oneOf.map(alternative).join(' | ')}`;
  return `${name} takes ${fields.length === 0 ? 'no fields' : `these fields:\n${fields.map((field) => `  ${field}`).join('\n')}`}${rule}`;
}

/**
 * `schema` as `tools/list` publishes it. Runners' model APIs (Anthropic's among them) refuse a top-level `oneOf`, so
 * that rule is held on every call but left out here; each such tool's description states it instead.
 */
export const publishedSchema = (schema: JsonSchema): JsonSchema =>
  schema.oneOf === undefined ? schema : (Object.fromEntries(Object.entries(schema).filter(([key]) => key !== 'oneOf')) as JsonSchema);

/**
 * Why `args` do not fit tool `name`'s schema, or null when they do: the tool, every issue (each with a "did you mean"
 * for a near-miss name or value), then the fields it takes, so an agent can correct the call in one go. `schema` narrows
 * the check to the schema a session is shown, when that is less than the whole.
 */
export function validateToolArgs(name: string, args: unknown, schema?: JsonSchema): string | null {
  if (!Object.hasOwn(TOOL_SCHEMAS, name)) return `there is no tool named ${name}`;
  const checked = schema ?? TOOL_SCHEMAS[name as ToolName].inputSchema;
  const issues = issuesOf(checked, args, '');
  if (issues.length === 0) return null;
  return [`${name} was called with invalid arguments:`, ...issues.map((issue) => `- ${issue}`), acceptedFields(name, checked)].join('\n');
}
