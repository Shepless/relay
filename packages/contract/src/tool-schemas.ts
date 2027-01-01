/**
 * Every MCP tool's JSON Schema, as `tools/list` publishes it to runners, and the one check of a call's arguments
 * against it: the schema a runner reads is the schema a call is held to, so the two never drift. A tool of several
 * actions takes the one it does as `action`, and every id as `<thing>Id`; pure reads are tools of their own, apart
 * from the tools that change things, so a runner may make read calls side by side.
 */
import { ENGINEERING_LIMITS } from './engineering';
import { AUDIT_PAGE_LIMITS } from './architecture-audit';
import { GITHUB_ALERT_KINDS, INBOX_ALERT_KEYS, INBOX_PRIORITIES } from './inbox-policy';
import { CANONICAL_UUID } from './ids';
import { ABTEST_APPLY_TARGETS, ABTEST_MAX_SLICES, ABTEST_STEPS } from './abtest';
import { INTEGRATION_AREAS, INTEGRATION_KEYS } from './integrations';
import { MAX_PROJECT_CHECKS } from './checks';
import { COMPANION_PUBLISH_POLICIES, COMPANION_TAG_MODES, MAX_COMPANION_IMAGES } from './companions';
import { MCP_ROLE_SCOPES } from './mcp';
import { LIFECYCLE_STATES } from './lifecycle';
import { ATTACHMENT_NOTE_MAX_CHARS } from './records';
import { EFFORTS, FAILURE_POLICIES, REVIEW_VERDICTS, SLICE_BATCH_MAX, SLICE_KINDS, SPEEDS, STEP_BRIEF_MAX_CHARS, STEP_OUTPUT_KINDS, STEP_TYPES, WORKFLOW_KINDS } from './pipeline';
import { EXTERNAL_DESTINATIONS, EXTERNAL_LIST_FILTERS, EXTERNAL_REACT_ACTIONS, EXTERNAL_WORK_SOURCES } from './rpc/external';
import { MACHINE_LABEL_LIMIT } from './environment';
import { SETUP_LIMITS } from './setup';
import { CLEANUP_BUCKETS, FILE_KINDS, FILES_DELETE_MAX } from './rpc/files';
import { LEGACY_RELAY_MODES } from './rpc/project';
import { TEST_IMAGES_MAX } from './rpc/integrations';
import { TRIGGER_EVENT_KINDS, TRIGGER_RUNS_MAX } from './rpc/triggers';
import { TOOL_BRIDGES } from './subscriptions';
import { WORKER_AI_TOOLS, WORKER_LIMITS, WORKER_PROVISIONABLE_TOOLS, WORKER_RUNNABLE_AI_TOOLS } from './worker';

type JsonType = 'object' | 'array' | 'string' | 'integer' | 'number' | 'boolean' | 'null';

/**
 * The part of JSON Schema the tools use. An object with `additionalProperties: false` is strict: a key its `properties`
 * do not name is refused. A field that may be cleared with null names both types. `oneOf` lists alternatives of which
 * exactly one must fit as well (an alternative naming no `additionalProperties` only adds its own rules; an action
 * tool's alternatives each name theirs, so a call is refused a sibling action's field).
 */
export interface JsonSchema {
  readonly type: JsonType | readonly JsonType[];
  readonly description?: string;
  readonly enum?: readonly (string | number)[];
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: false;
  readonly items?: JsonSchema;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly minLength?: number;
  /** Only ever `CANONICAL_UUID`'s source: a refusal words it as one. */
  readonly pattern?: string;
  readonly minimum?: number;
  readonly maximum?: number;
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
const uuid = (description: string): JsonSchema => ({ type: 'string', description, pattern: CANONICAL_UUID.source });
/** A string that null clears. */
const strOrNull = (description: string): JsonSchema => ({ type: ['string', 'null'], description });
const int = (description: string, minimum?: number, maximum?: number): JsonSchema =>
  ({ type: 'integer', description, ...(minimum === undefined ? {} : { minimum }), ...(maximum === undefined ? {} : { maximum }) });
const num = (description: string): JsonSchema => ({ type: 'number', description });
const bool = (description: string): JsonSchema => ({ type: 'boolean', description });
const usageDays: JsonSchema = { type: 'integer', enum: [7, 30, 90], description: 'With usage: how many UTC days of token and cache burn to total, 7, 30 or 90 (default 30).' };
const choice = (values: readonly string[], description: string): JsonSchema => ({ type: 'string', enum: values, description });
const auditEntityRef: JsonSchema = {
  description: 'A module, edge, or concern reference on the map.',
  ...obj({ type: choice(['module', 'edge', 'concern'], 'Item kind.'), id: text('64-character lowercase item ID.') }),
};
const auditExpectedIssue: JsonSchema = {
  description: 'The issue version and snapshot currently viewed.',
  ...obj({
    rev: int('Current issue revision.', 0),
    snapshot: text('Current snapshot ID returned in head.'),
    status: choice(['open', 'ignored', 'resolved'], 'Expected effective status.'),
  }),
};
const auditExpectedOpen: JsonSchema = {
  description: 'The open issue version and snapshot currently viewed.',
  ...obj({
    rev: int('Current issue revision.', 0),
    snapshot: text('Current snapshot ID returned in head.'),
    status: choice(['open'], 'Must currently be open.'),
  }),
};
const auditExpectedClosed: JsonSchema = {
  description: 'The ignored or resolved issue version and snapshot currently viewed.',
  ...obj({
    rev: int('Current issue revision.', 0),
    snapshot: text('Current snapshot ID returned in head.'),
    status: choice(['ignored', 'resolved'], 'Must currently be ignored or resolved.'),
  }),
};
const list = (items: JsonSchema, description: string, maxItems?: number): JsonSchema => ({ type: 'array', items, description, ...(maxItems === undefined ? {} : { maxItems }) });
const texts = (description: string): JsonSchema => list({ type: 'string' }, description);

/** A strict object of `required` fields and `optional` ones. */
function obj(required: Fields, optional: Fields = {}): ObjectSchema {
  const names = Object.keys(required);
  return { type: 'object', properties: { ...required, ...optional }, ...(names.length > 0 ? { required: names } : {}), additionalProperties: false };
}

const hostPosition = {
  priority: choice(INBOX_PRIORITIES, 'Item priority.'), occurredAt: int('Occurrence time.', 0),
  kind: text('Item kind.'), entityId: text('Item identifier.'), occurrence: text('Current occurrence.'),
};
const inboxAfter: JsonSchema = {
  type: 'object', description: 'Pass each cursor in "more" unchanged in a separate inbox call. Follow each page until its "more" is empty.',
  oneOf: [
    obj({
      source: choice(['question', 'slice', 'parkedPlaybook', 'release', 'failedPlaybook', 'urgentChat', 'snoozed'], 'Project list.'),
      at: int('Cursor time.', 0), id: text('Cursor identifier.'),
    }),
    obj({ source: choice(['host'], 'Open host items.'), position: { ...obj(hostPosition), description: 'Last open item.' } }),
    obj({ source: choice(['hostSnoozed'], 'Snoozed host items.'), position: { ...obj({ ...hostPosition, until: int('Snooze end.', 0) }), description: 'Last snoozed item.' } }),
  ],
};

/** Exactly one of `fields` is given: each alternative requires its own. */
const exactlyOne = (...fields: readonly string[]): readonly JsonSchema[] => fields.map((field) => ({ type: 'object', required: [field] }));

const tool = (title: string, description: string, required: Fields = {}, optional: Fields = {}, oneOf?: readonly JsonSchema[]): ToolSchema => ({
  title, description, inputSchema: { ...obj(required, optional), ...(oneOf === undefined ? {} : { oneOf }) },
});

/** What one action of a tool does, the fields it must be given (`needs`) and those it may be (`takes`). */
interface Action {
  readonly does: string;
  readonly needs?: readonly string[];
  readonly takes?: readonly string[];
  /** Narrow a shared field when its shape depends on the action. */
  readonly narrow?: Fields;
}

/** A tool of several actions: every field any of them uses, and each action by its name. */
interface ActionSet {
  readonly fields: Fields;
  readonly actions: Readonly<Record<string, Action>>;
}

/** Any value at all. */
const ANY: JsonSchema = { type: ['object', 'array', 'string', 'integer', 'number', 'boolean', 'null'] };

/**
 * The input schema of `set`'s `allowed` actions: the `action` it is called with (each named with what it needs and
 * does), then only the fields those actions use; one `oneOf` alternative per action holds a call to that action's needs
 * and refuses the fields it neither needs nor takes. Shared types and bounds live in the top-level properties.
 * An alternative can narrow a union to the shape its action uses.
 */
function actionsSchema({ fields, actions }: ActionSet, allowed: readonly string[]): ObjectSchema {
  const chosen = allowed.map((name) => ({ name, does: actions[name]?.does ?? '', needs: actions[name]?.needs ?? [], takes: actions[name]?.takes ?? [] }));
  const used = new Set(chosen.flatMap(({ needs, takes }) => [...needs, ...takes]));
  const withNeeds = (needs: readonly string[]): string => (needs.length === 0 ? '' : ` with ${needs.join(', ')}`);
  const action = choice(allowed, `What to do. ${chosen.map(({ name, does, needs }) => `"${name}"${withNeeds(needs)}: ${does}`).join(' ')}`);
  const shown = Object.fromEntries(Object.entries(fields).filter(([name]) => used.has(name)));
  const oneOf = chosen.map(({ name, needs, takes }): JsonSchema => ({
    type: 'object', description: `action "${name}"${withNeeds(needs)}`,
    properties: { action: choice([name], `The action ${name}.`), ...Object.fromEntries([...needs, ...takes].map((field) => [field, actions[name]?.narrow?.[field] ?? ANY])) },
    required: ['action', ...needs], additionalProperties: false,
  }));
  return { ...obj({ action }, shown), oneOf };
}

const actionTool = (title: string, description: string, set: ActionSet): ToolSchema =>
  ({ title, description, inputSchema: actionsSchema(set, Object.keys(set.actions)) });

/** The two voices of a plan and a report: what the owner reads is everyday words, what a Coder needs stays exact. */
const OWNER_WORDS = 'in plain everyday English for the owner, with no file paths or code identifiers';
const PLAN_VOICE = `Outcome and Acceptance are ${OWNER_WORDS}; exact file paths, symbols and tests go only under "## Tasks".`;

const sliceId = text('The slice id.');
const milestoneId = text('The milestone id.');
const runId = text('The run id.');
const dispatchId = text('The dispatch id.');
const choiceLabel = str('One choice, as a plain string (never an object), in everyday words.');
const upload: JsonSchema = { description: 'Let the owner attach files to the answer.', ...obj({}, {
  hint: str('A short plain hint saying which files the owner may attach.'),
  accept: str('Which files may be attached, e.g. ".png,.pdf".'),
  multiple: bool('Whether several files may be attached (default true).'),
}) };
/** Strict: a `header`, or any other field it does not name, is refused. */
const question = obj({ question: text(`What is asked, ${OWNER_WORDS}; worded differently from any other question in the same call.`) }, {
  options: list(choiceLabel, 'Plain string choices, e.g. ["Yes", "No"]; none asks for a written answer. Never objects.'),
  multiSelect: bool('Whether several options may be picked (default: one).'),
  upload,
});
const finding = obj({ text: text('What is wrong and what to do about it.') }, {
  defectClass: text('For each "must" finding on a slice with no unmet check, give a stable lowercase slug such as stale-cache-read (up to 64 letters, digits and hyphens). Reuse it across reviews.'),
  severity: choice(['must', 'small'], '"must" blocks approval; "small" is a fix worth making.'),
  file: str('The file it is in, from the project\'s top folder.'), line: int('The line it is at.', 1),
});
const findings = list(finding, 'What you found, one entry per issue.');
const lookClosely = list(obj({ file: text('The file, from the project\'s top folder.'), note: text('Why the owner should look at this hunk.') }, { line: int('The line it starts at.', 1) }), 'Up to 5 hunks of the diff the owner should read closely (most important first).', 5);

/** One ordered fallback model of a workflow step, as `global.workflows.change` takes it. */
const stepModel = obj({ runner: text('The subscription it runs on.'), model: text('The model id.') }, {
  effort: choice(EFFORTS, 'How hard it thinks: "default" (or none) is the runner\'s own; the rest must be one its subscription '
    + 'advertises (its thought_level option in ai_tools), as "xhigh" and "max" are only on some runners.'),
  speed: choice(SPEEDS, 'How fast it answers. Default: the runner\'s.'),
});
/** One workflow step: what runs it (a role and its models, or an adapter) and its limits. Absent adapter or time limit: none. */
const workflowStep = obj({
  step_name: text('The step\'s name, unique in its workflow.'), step_type: choice(STEP_TYPES, 'What kind of step it is.'),
  enabled: bool('A disabled step keeps its models but is skipped.'),
  models: list(stepModel, 'Ordered fallbacks for an agent, review or repair step; [] for an adapter step.'),
  max_retries: int('Retries after a failure.', 0),
}, {
  adapter: str('What an adapter step runs (omit when none).'),
  timeout_ms: { type: ['integer', 'null'], minimum: 1, description: 'Total time in milliseconds. Omit or set to null for no limit.' },
  idle_timeout_ms: int('How long in milliseconds the step may go quiet (omit when none).', 1), token_or_cost_cap: num('The step\'s spending cap, above 0.'),
  checkBeforeMerge: bool('A merge step only: run the project\'s checks before merging. Omit for on.'),
  brief: str(`A model step's playbook: instructions its task carries, at most ${STEP_BRIEF_MAX_CHARS} characters. Omit to keep the saved one; "" clears it.`),
  output: choice(STEP_OUTPUT_KINDS, 'What a model step leaves behind (omit for what its type implies): "verdict" on a review step only.'),
  parallelModels: int('2 or 3 run that many of the top models at once; 1 (default) runs one. Only a review step, or a thinking step that outputs a report, slices or nothing, may use 2 or 3.', 1, 3),
});
const workflow: JsonSchema = { description: 'The whole workflow saved, every step included.', ...obj({
  slug: text('The workflow\'s key: an existing slug changes it.'), title: text('The workflow\'s display name.'),
  kind: choice(WORKFLOW_KINDS, 'What the workflow is for.'), usesWorktree: bool('Whether it builds in its own git worktree.'),
  onFailure: choice(FAILURE_POLICIES, 'What happens when a step fails for good.'), steps: { ...list(workflowStep, 'Every step, in order.'), minItems: 1 },
}) };
/** One companion image of a registry deployment; `validateCompanionImages` holds the rest of its rules. */
const companionItem = obj(
  {
    id: text('Its id: lower case letters, digits, "-" or "_" (never "primary").'), label: text('Its display name.'),
    image: text('Its repository path in the same registry, e.g. acme/updater.'),
    tagMode: choice(COMPANION_TAG_MODES, '"release" pushes :<version> (and :latest); "fixed" pushes only its fixedTag.'),
    publishPolicy: choice(COMPANION_PUBLISH_POLICIES, 'When a release pushes it: always, only when its watchPaths changed, only when missing from the registry, or only when the owner picks it.'),
  },
  {
    dockerfile: str('Its Dockerfile, a file inside the repository (default Dockerfile).'), context: str('Its build context, a folder inside the repository (default ".").'),
    target: str('The Docker build stage to build.'), platforms: list({ type: 'string' }, 'The one platform to build, like linux/amd64.', 1),
    fixedTag: str('The one tag a "fixed" companion pushes.'), alsoLatest: bool('Whether a "release" companion also pushes :latest (default true).'),
    watchPaths: list({ type: 'string' }, 'Repository paths or globs whose change publishes an "on_change" companion.', 32),
    verifyCommand: str('Owner-only, set in Project Settings: Lead cannot add or change it (a saved one is kept as it is). A shell command run on the built image before anything is pushed; {{image}} is the built image.'),
  },
);
const envMap: JsonSchema = { type: 'object', description: 'Environment variables it is started with, each a string (default none).' };
const previewService = obj({ name: text('The service\'s name, unique in the preview.'), command: text('The shell command that serves it on $PORT.') }, {
  cwd: str('The folder it runs in, relative to the checkout (default its root).'),
  port: { type: ['string', 'integer'], description: '"auto" (default: given as $PORT) or the port number it listens on.' },
  env: envMap, entry: bool('Whether the page is shown from this service (at most one; default the first).'),
});
/** What the preview runs, one alternative per kind of preview. */
const previewConfig: JsonSchema = {
  type: 'object', description: 'What the preview runs: "web-process" (shell commands that serve a page), "web-compose" (a Docker Compose file), "console" (a command whose output is read) or "external" (an integration\'s page).',
  oneOf: [
    obj({ kind: choice(['web-process'], 'Shell commands that serve a page.'), services: { ...list(previewService, 'Its services, one to eight.'), minItems: 1, maxItems: 8 } }, { devBridge: bool('Whether the page loads the Relay annotation bridge (default false).') }),
    obj({ kind: choice(['web-compose'], 'A Docker Compose file.'), composeFile: text('The Compose file inside the checkout, e.g. "docker-compose.yml".') }, {
      primaryService: text('The service the page is shown from (default "web", else the first that publishes a port).'), devBridge: bool('Whether the page loads the Relay annotation bridge (default false).'),
    }),
    obj({ kind: choice(['console'], 'A command whose output is read.'), name: text('What the console is called.'), command: text('The command run.') }, {
      args: texts('Its arguments (default none).'), cwd: str('The folder it runs in, relative to the checkout.'), env: envMap,
    }),
    obj({ kind: choice(['external'], 'An integration\'s own page.'), integrationKey: text('The integration that serves it.') }, {
      connectionId: strOrNull('The connection it uses.'), url: str('The http:// or https:// address of the page.'), embedMode: choice(['iframe', 'handoff'], 'Whether it is framed in the window (default) or opened on its own.'),
    }),
  ],
};
/** How a subscription's tool is started: run without a shell, and refused shell syntax all the same. */
const launch: JsonSchema = { description: 'How its tool is started ("add" and "edit"): a custom ACP tool, or a binary already installed.', ...obj({
  command: text('The command run, without a shell.'),
}, {
  args: texts('Its arguments (default none).'),
  env: envMap,
}) };

/** The project's own settings, then the host's: the names `project` `set_setting` takes. */
const PROJECT_SETTINGS = [
  'check_command', 'release_by_itself', 'merge_pull_requests', 'target_branch', 'delivery_mode', 'pr_merge_mode', 'milestone_merge_mode', 'release_policy', 'auto_push',
  'lead_runner', 'lead_model', 'lead_effort', 'worker_retention_days', 'file_retention_days', 'parallel_checks',
  'inline_payload_max_bytes', 'theme', 'accent', 'notify', 'spillWatermarkPercent', 'leadDefault', 'architectureModel',
  'governorReservedCores',
  'governorTestSlots', 'governorCoresPerTest', 'governorMaxParallelSlices', 'updateConnectionId', 'notifyEvents.questions', 'notifyEvents.failures', 'notifyEvents.usageLimit',
  'notifyEvents.releaseReady', 'notifyEvents.milestoneReleased', 'notifyEvents.sliceCompleted', 'notifyEvents.updateAvailable',
  'notifyEvents.previewFailed', 'notifyEvents.leadReplied', 'notifyEvents.highLoad',
  ...INBOX_ALERT_KEYS.map((key) => `notifyEvents.${key}`),
];
const ONBOARDING_ACTS = ['status', 'complete', 'dismiss', 'setLegacyMode'] as const;
/** What `project` `setup` does to the project's set-up items. */
/** The record attached or detached, and what to take from it: the same two fields on the `milestone` and `slice` tools. */
const recordPath = text('The project file ("attach", "detach"): "docs/x.md", "reports/x.md", "designs/x.html", "qa/x.png" or "uploads/x", as files_read list answers it.');
const ATTACH_NOTE = `what to take from the record ("attach"; at most ${ATTACHMENT_NOTE_MAX_CHARS} characters)`;
const ATTACHED = 'a project file (Living Doc, report, mock-up, Visual QA screenshot or upload), or replace the note of one attached already';
const DETACH = { does: 'Detach a record; its file need not exist any more.' } as const;

const SETUP_ACTS = ['list', 'fix', 'note', 'not_now', 'hide', 'forget'];

/** The `slice` tool's description carries the canonical plan template, so a plan is written right the first time. */
const SLICE_DESCRIPTION = [
  'Plan the roadmap\'s slices: save one (add it to a milestone, or change a planned one by sliceId), ask the owner to remove one, move one, '
    + 'or attach a saved record to one (or detach it) for its builders and reviewers to work from. '
    + 'Plan format (use "- [ ] " checkboxes, not plain bullets or numbers):',
  `The title, "## Outcome" and "## Acceptance" are ${OWNER_WORDS}; exact file paths, function names and test instructions go only under "## Tasks".`,
  '## Outcome',
  '<what changes and why, in plain words>',
  'Simpler because: <what this removes, reuses or replaces, in plain words>',
  '## Acceptance',
  '- [ ] <new behaviour a new or extended test shows> (proof: tests | id: short-id)',
  '- [ ] <something the existing project check already covers> (proof: check | id: other-id)',
  '- [ ] <something only reading the change shows> (proof: review | id: third-id)',
  '## Tasks',
  '- [ ] <technical task: files, symbols, tests>',
].join('\n');

/**
 * Every tool of several actions, by its name. An action a role is not given is left out of the schema that role is
 * shown (`roleSchema` in tools.ts), with the fields only it uses.
 */
/** One slice of a `slice` `save_batch`: its `key` names it for the `deps` of the batch's other slices. */
const BATCH_SLICE = obj({ title: text(`The slice\'s title, ${OWNER_WORDS}.`), plan: text(`The plan, in Markdown. ${PLAN_VOICE}`) }, {
  key: text('A name unique in the batch, for other slices\' deps to refer to this one.'), kind: choice(SLICE_KINDS, 'What kind of change the slice is.'),
  workflowSlug: strOrNull('The workflow the slice is built with, when not the one its kind names; null or "" for that one.'),
  deps: texts('Keys of other slices in the batch, or ids of existing slices, that must be merged before this one is built: only where this one needs their merged code or edits the same files.'),
});

/** The fields `external_read` and `external` share, so a field is described and bounded once. */
const EXTERNAL_FIELDS: Fields = {
  remoteId: text('The GitHub issue\'s id, as "list" answers it.'),
  search: str('Words to search the issues\' titles and text for ("list").'),
  filter: choice(EXTERNAL_LIST_FILTERS, 'Which issues: all open ones (default), those work has started from, or those assigned to the signed-in GitHub user ("list").'),
  cursor: str('The "next" a previous "list" or "pulls" answered, to read the page after it.'),
  limit: int('How many issues or pull requests one page lists (default 30).', 1, 100),
  sliceId: text('Only the links of this slice ("links").'),
  milestoneId: text('Only the links of this milestone ("links").'),
  sessionId: text('Only the links of this pairing conversation ("links").'),
  workSource: choice(EXTERNAL_WORK_SOURCES, 'The Work binding in Project Settings. "local" selects Relay (relay-local) and "github" selects GitHub Issues.'),
  githubPrAlerts: bool('Whether GitHub pull-request alerts (failed checks, reviews, merge conflicts) reach the Inbox ("set_settings").'),
  githubIssueFilter: { description: 'The saved GitHub issue search: any of state, mine, label, milestone and text ("set_settings").', ...obj({}, {
    state: choice(['open', 'closed', 'all'], 'Which issues by state.'), mine: bool('Only issues assigned to the signed-in user.'),
    label: str('Only this label.'), milestone: str('Only this GitHub milestone.'), text: str('Only issues matching these words.'),
  }) },
  requestId: text('Your own id for this start: sending it again answers the work already made instead of making more ("import", "react").'),
  destination: choice(EXTERNAL_DESTINATIONS, 'What to start from the issue: a Quick task, a pairing workspace, or a milestone to plan ("import").'),
  includeOutsiderCommentIds: texts('Ids of outside contributors\' comments to share with the agent; none are shared unless named ("import", "react").'),
  linkId: text('The link between an issue and the work started from it, as "links" or "inspect" answers it ("unlink").'),
  refresh: bool('Also ask GitHub for its latest delivery record before answering ("webhook").'),
  prNumber: int('The pull request\'s number ("pull_status", "own", "react").', 1),
  alertKind: choice(GITHUB_ALERT_KINDS, 'Which alert: github_ci (failed checks), github_review or github_conflict ("react").'),
  fingerprint: text('The alert\'s fingerprint from the Inbox; an alert that has since changed is refused ("react").'),
  reaction: choice(EXTERNAL_REACT_ACTIONS, 'What to start from the alert: a Quick task, a pairing workspace on the pull request\'s branch, or a turn of Lead\'s ("react").'),
};
const externalFields = (...names: readonly string[]): Fields => Object.fromEntries(names.map((field) => [field, EXTERNAL_FIELDS[field] as JsonSchema]));

const standardRow = obj({ do: text('What to do.'), dont: text('What to avoid.') });
const ownerRow = obj({
  id: text('Stable owner ID. Keep it when editing.'), job: text('The job this subsystem owns.'),
  paths: list(text('Relative file or folder. End folders with a slash.'), 'Owner paths.', ENGINEERING_LIMITS.paths),
  protectedPatterns: list(text('Call or import.'), 'Protected uses.', ENGINEERING_LIMITS.patterns),
  pureRoots: list(obj({
    path: text('Relative folder ending in /.'),
    forbiddenPatterns: list(text('Call or import.'), 'Forbidden uses.', ENGINEERING_LIMITS.patterns),
  }), 'Folders with forbidden uses.', ENGINEERING_LIMITS.pureRoots),
});
const standardRows = { rows: list(standardRow, 'Ordered standards.', ENGINEERING_LIMITS.standards) };
const ownerPaging = {
  cursor: text('Pass nextCursor unchanged to continue the same owner lookup or preview.'),
  limit: int('Sites per page (default 50).', 1, 200),
};
const ownerRows = { rows: list(ownerRow, 'Ordered owners.', ENGINEERING_LIMITS.owners) };

const ACTION_SETS = {
  roadmap: {
    fields: {
      milestoneId: text('The milestone: only it ("status"), or the one read in full ("milestone").'), sliceId: text('The slice read in full ("slice").'),
      state: choice(LIFECYCLE_STATES, 'Only slices in this state ("status").'), includeShipped: bool('Also the milestones already released ("status").'),
      includeArchived: bool('Also the archived milestones after the rest, the archived slices of live milestones and archived quick tasks, each listed apart ("status").'),
      verbose: bool('The full plan, as before: every slice with its outcome line, finished ones too, and every attachment ("status").'),
    },
    actions: {
      status: { does: 'Every unreleased milestone with its slice counts and its unfinished or held slices (with the running step\'s elapsed time); finished slices too when a state or milestoneId is set; outcome lines and full details only with verbose.', takes: ['milestoneId', 'state', 'includeShipped', 'includeArchived', 'verbose'] },
      slice: { does: 'One slice in full: its plan and where it stands.', needs: ['sliceId'] },
      milestone: { does: 'One milestone in full: its revision, code, purpose, status, slices and decisions.', needs: ['milestoneId'] },
      releases: { does: 'The releases, open and shipped, newest first, with the slices ready for the next one.' },
    },
  },
  release: {
    fields: {
      releaseId: text('The release ("edit_notes", "set_version", "decide"); "decide" may name its milestoneId instead.'), milestoneId: text('The milestone: the one whose release is decided on, or whose branch is landed ("land_milestone").'),
      title: text('What the train is called ("cut"; default "Release").'), notes: str('The release notes, in Markdown ("edit_notes"): they stay the owner\'s over what later steps write.'),
      version: text('The semver version, e.g. "1.0.0" or "v1.0.0" ("set_version"; optional on "cut", else Relay picks one).'),
      decision: choice(['go', 'notYet', 'dismiss', 'abort', 'retry', 'set_images', 'reprobe'], 'What to do with the release: "go" asks the owner and "retry" runs a held release again; "notYet", "dismiss" and "abort" (before it reaches git), "set_images" and "reprobe" run at once.'),
      note: str('Why the release is put off ("decide" with "notYet" only).'),
      imageOverrides: { type: 'object', description: 'Companion image toggles by companion id (true to include, false to skip; the primary image cannot be excluded), for "decide" with "set_images" or "go".' },
      mode: choice(['direct', 'pull_request'], 'How the milestone branch lands ("land_milestone"): straight onto the target branch, or as one pull request (default: the project\'s setting).'),
    },
    actions: {
      cut: { does: 'Cut a train: a release of every slice ready now, whichever its milestone; only while no release is open.', takes: ['title', 'version'] },
      set_version: { does: 'Choose the open release\'s version, before it is published.', needs: ['releaseId', 'version'] },
      edit_notes: { does: 'Write the open release\'s notes, before it is published.', needs: ['releaseId', 'notes'] },
      decide: { does: 'Answer a release: ask the owner to release it ("go", with any imageOverrides), put it off, dismiss it, abort it before git, retry a held one, choose which companion images it pushes ("set_images"), or ask the registry again what it holds ("reprobe").', takes: ['releaseId', 'milestoneId', 'decision', 'note', 'imageOverrides'] },
      land_milestone: { does: 'Land a milestone\'s own branch on the target branch, directly or as one combined pull request. A direct landing answers "started" at once and saves its outcome on the milestone.', needs: ['milestoneId'], takes: ['mode'] },
      sync_prs: { does: 'Settle the pull requests GitHub has merged or closed and fast-forward the local target branch (no "git pull" needed).' },
    },
  },
  milestone: {
    fields: {
      milestoneId, title: text(`The milestone\'s title ("save"), ${OWNER_WORDS}.`), purpose: str(`What the milestone is for, as the roadmap shows it ("save"), ${OWNER_WORDS}.`),
      revision: int('The revision `roadmap` "milestone" showed when it was read (required by "save" with milestoneId): the save is refused if the milestone changed since.', 1),
      sentence: text('The decision, in one sentence ("decision").'), reason: text('Why it was decided ("decision").'),
      decision: choice(['go', 'notYet', 'dismiss'], 'The release decision (default "go"): "go" asks the owner; "notYet" and "dismiss" run at once.'),
      note: str(`Why the release is put off ("release" with "notYet" only), or ${ATTACH_NOTE}.`),
      milestoneIds: { ...texts('Milestone ids, 1 to 100, for a batch ("archive", "unarchive"): give them or milestoneId.'), minItems: 1, maxItems: 100 },
      path: recordPath,
    },
    actions: {
      save: { does: 'Add a milestone, or change one by milestoneId; to change one, its revision is required, so a newer edit is not overwritten.', needs: ['title'], takes: ['milestoneId', 'revision', 'purpose'] },
      remove: { does: 'Ask the owner to remove a milestone and its planned slices.', needs: ['milestoneId'] },
      archive: { does: 'Archive a milestone with no work in flight, or each of milestoneIds: it leaves the roadmap but keeps its history. One of milestoneId and milestoneIds is needed.', takes: ['milestoneId', 'milestoneIds'] },
      unarchive: { does: 'Bring an archived milestone, or each of milestoneIds, back onto the roadmap. One of milestoneId and milestoneIds is needed.', takes: ['milestoneId', 'milestoneIds'] },
      archive_shipped: { does: 'Archive every released milestone still on the roadmap, in one call.' },
      decision: { does: 'Record a decision on a milestone.', needs: ['milestoneId', 'sentence', 'reason'] },
      release: { does: 'Act on a milestone\'s open release (cut a release first if none is open): ask the owner to release it once it waits at its approval gate, or put it off or dismiss it.', needs: ['milestoneId'], takes: ['decision', 'note'] },
      attach: { does: `Attach to a milestone ${ATTACHED}: every slice of it works from it.`, needs: ['milestoneId', 'path'], takes: ['note'] },
      detach: { ...DETACH, needs: ['milestoneId', 'path'] },
    },
  },
  slice: {
    fields: {
      sliceId: text('The slice: the one changed ("save"; none adds one), removed, moved, promoted, or attached to.'), title: text(`The slice\'s title, ${OWNER_WORDS}.`), plan: text(`The plan, in Markdown. ${PLAN_VOICE}`),
      kind: choice(SLICE_KINDS, 'What kind of change the slice is.'),
      milestoneId: text('The milestone a new slice belongs to ("save") or new slices belong to ("save_batch"), or the one it moves to ("move").'),
      workflowSlug: strOrNull('The workflow the slice is built with, when not the one its kind names; null or "" for that one.'),
      deps: texts('The slice ids that must be merged before this one is built.'),
      afterSliceId: text('The slice it goes after ("move"); none puts it first.'),
      slices: { ...list(BATCH_SLICE, `The planned slices, 1 to ${SLICE_BATCH_MAX}, each with its own title and plan ("save_batch").`, SLICE_BATCH_MAX), minItems: 1 },
      path: recordPath, note: str(`The note: ${ATTACH_NOTE}.`),
      revision: int('The revision `roadmap` "slice" showed when its plan was read (required by "save" with sliceId, and by "promote"): refused if the slice changed since.', 1),
      milestoneTitle: text(`The new milestone's title ("promote"; default the task's title), ${OWNER_WORDS}.`),
      sliceIds: { ...texts('Slice ids, 1 to 100, for a batch ("archive", "unarchive"): give them or sliceId.'), minItems: 1, maxItems: 100 },
      stopIfActive: bool('Stop a queued, building or held quick task and remove its unfinished worktree before promoting ("promote") or archiving ("archive") it.'),
    },
    actions: {
      save: { does: 'Add a slice, or change a planned one; to change one, its revision is required, so a newer edit is not overwritten.', needs: ['title', 'plan'], takes: ['sliceId', 'revision', 'kind', 'milestoneId', 'workflowSlug', 'deps'] },
      remove: { does: 'Ask the owner to remove a planned slice never run.', needs: ['sliceId'] },
      save_batch: { does: 'Add 1 to 25 planned slices to a milestone in one atomic write: all are saved or none. A slice\'s deps may name another slice of the batch by its key, or an existing slice id. '
        + 'Plan a contract-first diamond (A → {B, C} → D) so slices build in parallel: name the files each edits, and never chain them by list order. Answers each slice\'s wave and the batch\'s parallelism.', needs: ['milestoneId', 'slices'] },
      move: { does: 'Move a planned slice to another milestone.', needs: ['sliceId', 'milestoneId'], takes: ['afterSliceId'] },
      promote: { does: 'Turn a quick task that outgrew itself into a new milestone, keeping its history and attachments. It is not built by "Build ready" until you plan it with "save". A queued, building or held one needs stopIfActive, which discards its unfinished work.', needs: ['sliceId', 'revision'], takes: ['milestoneTitle', 'stopIfActive'] },
      archive: { does: 'Archive a planned, completed or released slice or quick task (not one in an open release): it leaves the active lists but keeps its history; its dependencies are dropped. A queued or building one needs stopIfActive. Give sliceId or a batch of sliceIds.', takes: ['sliceId', 'sliceIds', 'stopIfActive'] },
      unarchive: { does: 'Bring an archived slice or quick task back (or each of sliceIds). One of sliceId and sliceIds is needed.', takes: ['sliceId', 'sliceIds'] },
      attach: { does: `Attach to a slice ${ATTACHED}; its own note wins over its milestone's.`, needs: ['sliceId', 'path'], takes: ['note'] },
      detach: { ...DETACH, needs: ['sliceId', 'path'] },
    },
  },
  slice_run: {
    fields: {
      sliceId: text('The slice.'), milestoneId: text('The milestone.'),
      whenReady: bool('With sliceId: queue it to start once what it depends on is merged. With neither id: build every ready slice of the project.'),
      reason: text('Why it goes back ("put_back").'),
      intent: text('What to change, in a sentence or two of plain words, at most 1,500 bytes ("quick").'),
      title: text('A short plain-English title for the Work list, with no file paths or code identifiers ("quick").'),
      fileHints: texts('Up to 12 files the change is likely in, as paths from the project\'s top folder ("quick").'),
      requestKey: text('Your own key for this request: sending it again answers the same task instead of making a second ("quick").'),
      decision: choice(['switch', 'allow', 'approve', 'request_changes'],
        '"switch" tries another model; "allow" lets one slice carry on past its failure; "approve" or "request_changes" answers one slice\'s gate.'),
      note: str('The note sent with a gate\'s answer ("approve", or "request_changes", which needs it: it goes to the slice\'s repair step as feedback), or with "switch" on one slice held for a decision: it goes to its repair step as feedback.'),
    },
    actions: {
      build: { does: 'Start building a slice (sliceId), or a milestone (milestoneId: queues all its unheld planned slices, each starting once its deps are merged); with neither, whenReady: true queues only the project\'s ready slices.', takes: ['sliceId', 'milestoneId', 'whenReady'] },
      quick: { does: 'Fix one small thing: creates a standalone quick task (no milestone, plan or checks) and starts building it at once.', needs: ['intent'], takes: ['title', 'fileHints', 'requestKey'] },
      retry: { does: 'Try a failed slice or milestone again: exactly one of sliceId or milestoneId.', takes: ['sliceId', 'milestoneId'] },
      put_back: { does: 'Put a slice being built back to Planned.', needs: ['sliceId', 'reason'] },
      stop: { does: 'Stop a slice being built, or take a queued one out of the queue.', needs: ['sliceId'] },
      revert: { does: 'Revert a merged slice: adds the slice that reverts it.', needs: ['sliceId'] },
      settle: { does: 'Ask the owner to settle a failure, or a slice waiting at a gate: exactly one of sliceId or milestoneId.', needs: ['decision'], takes: ['sliceId', 'milestoneId', 'note'] },
    },
  },
  artifact: {
    fields: {
      path: text('The file, from the project\'s top folder; "path:line" opens it at that line.'), title: text(`The report\'s or mock-up\'s title, ${OWNER_WORDS}.`),
      markdown: text('The report, in Markdown: open with what it means for the owner in plain everyday English; keep exact paths, code and evidence in the details below.'), html: text('The mock-up, as one HTML page, its wording in plain everyday English.'),
      target: text('What to check ("visual_qa"): a saved design ("designs/x.html", as "save_design" answers), a project .html file from the project\'s top folder, or a loopback http(s) URL such as "http://127.0.0.1:4173/".'),
      viewports: list(choice(['desktop', 'mobile'], 'One capture size: "desktop" is 1280x800, "mobile" 390x844.'), 'The sizes to capture ("visual_qa"); none is both.'),
      tints: list({ type: 'string', description: 'One tint value, 1-32 letters, digits, "-" or "_".' }, 'Tint values to cycle through, each captured at every size ("visual_qa"); at most 12 captures in all.'),
      tintAttr: choice(['data-tint', 'data-theme'], 'The <html> attribute each tint is set on ("visual_qa"); none is "data-tint".'),
      fullPage: bool('Capture the whole page, not just the first screen ("visual_qa").'),
      waitForSelector: text('A CSS selector to wait for (up to 10 s) before checking the page ("visual_qa").'),
    },
    actions: {
      show_file: { does: 'Show the owner a file, as a line in your reply that opens it; a project file ("docs/x.md", "reports/x.md", "designs/x.html", "qa/x.png", "uploads/x") must be saved and opens as its own card.', needs: ['path'], takes: ['title'] },
      write_report: { does: 'Keep a written report in Relay\'s records.', needs: ['title', 'markdown'] },
      save_design: { does: 'Keep a mock-up for the owner to look at before a build.', needs: ['title', 'html'] },
      visual_qa: {
        does: 'Open a page in a real headless browser, check its layout (overflow, clipped overlays, broken images, script errors) and keep a screenshot of each size and tint as "qa/*.png" in Relay\'s records, shown on your turn\'s card.',
        needs: ['target'], takes: ['title', 'viewports', 'tints', 'tintAttr', 'fullPage', 'waitForSelector'],
      },
    },
  },
  chat: {
    fields: {
      after: inboxAfter,
      chatIds: { ...texts('Chat ids, or a step\'s session id ("read" only: steer or stop a step through its slice or workflow run).'), minItems: 1 },
      chatId: text('The chat ("rename" and the handover actions; for "handover_read", the chat that took over).'), title: text('The chat\'s new title ("rename").'),
      text: text('What to send or steer with.'), question: str('Only this question of the chat\'s needs ("dismiss_need"); none dismisses all.'),
      includeArchived: bool('Also the archived chats ("list").'),
      requestId: uuid('A new lowercase UUID naming this handover attempt ("handover_start"), or the attempt cancelled ("handover_cancel").'),
      previousRequestId: { type: ['string', 'null'], pattern: CANONICAL_UUID.source, description: 'The last attempt\'s requestId as "handover_status" gives it; null when there was none ("handover_start").' },
      draftRevision: int('The chat\'s draft revision as "handover_status" gives it ("handover_start").', 0, Number.MAX_SAFE_INTEGER),
      choice: choice(['not_now'], 'What to do with the suggestion to start a fresh chat ("handover_suggestion"): "not_now" puts it off.'),
    },
    actions: {
      list: { does: 'Every chat not marked done.', takes: ['includeArchived'] },
      inbox: { does: 'Read this project\'s Inbox as the owner sees it, including host alerts and snoozes. If incomplete, retry this call for missing host items. Only the owner snoozes or dismisses.', takes: ['after'] },
      read: { does: 'Each chat\'s latest messages.', needs: ['chatIds'] },
      send: { does: 'Post a new message to each chat, as the owner\'s message box does.', needs: ['chatIds', 'text'] },
      steer: { does: 'Redirect each chat\'s turn in flight.', needs: ['chatIds', 'text'] },
      stop: { does: 'Stop each chat\'s turn.', needs: ['chatIds'] },
      dismiss_need: { does: 'Dismiss what each chat needs from the owner.', needs: ['chatIds'], takes: ['question'] },
      fix_checks: { does: 'Ask the owner to start a reviewed, safety-ruled build that speeds up this project\'s checks (from the Check Health findings in "efficiency_report").' },
      snooze_checks: { does: 'Put off acting on the Check Health findings of now; "efficiency_report" still lists them, and "fix_checks" waits for new or worse ones.' },
      rename: { does: 'Give a chat a new title.', needs: ['chatId', 'title'] },
      archive: { does: 'Archive each chat (never the Lead chat nor one replying): it leaves the chat list but keeps its history.', needs: ['chatIds'] },
      unarchive: { does: 'Bring each archived chat back onto the chat list.', needs: ['chatIds'] },
      delete: { does: 'Ask the owner to delete each chat permanently, with all it holds (never the Lead chat, a worker\'s, nor one replying).', needs: ['chatIds'] },
      handover_status: { does: 'Where the Lead chat\'s handover to a fresh chat stands, and whether one can start.', needs: ['chatId'] },
      handover_start: { does: 'Hand the Lead chat over to a fresh chat, only when the owner asks; from your own chat it starts once your reply ends.', needs: ['chatId', 'requestId', 'previousRequestId', 'draftRevision'] },
      handover_cancel: { does: 'Cancel a handover still being prepared.', needs: ['chatId', 'requestId'] },
      handover_suggestion: { does: 'Put off the suggestion to start a fresh chat.', needs: ['chatId', 'choice'] },
      handover_read: { does: 'The handover brief a fresh Lead chat was given.', needs: ['chatId'] },
    },
  },
  reminder: {
    fields: {
      note: text('What the reminder says when it wakes this chat ("set").'),
      at: text('Future ISO-8601 timestamp with timezone offset (e.g. "2026-12-21T15:00:00Z"); give exactly one of at, afterSeconds or cron ("set").'),
      afterSeconds: int('Positive number of whole seconds from now before firing once; give exactly one of at, afterSeconds or cron ("set").', 1),
      cron: text('5-field UTC cron expression (minute hour day-of-month month day-of-week) for a recurring reminder; give exactly one of at, afterSeconds or cron ("set").'),
      includeFired: bool('Also include already-fired and disabled reminders ("list"; default false).'),
      reminderId: text('The reminder id ("cancel").'),
    },
    actions: {
      set: { does: 'Schedule a durable one-shot (at or afterSeconds) or recurring (cron) reminder that returns at once and wakes this chat when due.', needs: ['note'], takes: ['at', 'afterSeconds', 'cron'] },
      list: { does: 'List active reminders (or all, including fired and disabled ones, with includeFired: true); non-Lead chats see only their own.', takes: ['includeFired'] },
      cancel: { does: 'Cancel and remove a reminder by id; non-Lead chats may cancel only their own.', needs: ['reminderId'] },
      clear_sent: { does: 'Delete every already-fired and disabled reminder; non-Lead chats clear only their own.' },
    },
  },
  preview_read: {
    fields: {
      includeTargets: bool('Also the branches and worktrees it can show (default true).'), service: str('Only this service.'),
      lines: int('At most this many log lines.', 1), path: str('The page\'s path, e.g. "/settings"; none takes the home page.'),
      viewport: choice(['desktop', 'tablet', 'mobile'], 'The screen size (default desktop).'), fullPage: bool('The whole page, not just the first screen.'),
    },
    actions: {
      status: { does: 'Whether the running product (the preview) runs, where, and its services.', takes: ['includeTargets', 'service'] },
      logs: { does: 'The product\'s log lines.', takes: ['service', 'lines'] },
      snapshot: { does: 'A snapshot of one of its pages: its text, title and the errors it raised, read in a real browser (or plain HTTP when none can start).', takes: ['path', 'viewport'] },
      screenshot: { does: 'A screenshot of one of its pages, kept in the records\' qa/ folder.', takes: ['path', 'viewport', 'fullPage'] },
      detect: { does: 'Scan the project\'s manifests for what it runs (frameworks, services, Compose files, workers) and the preview config that would run it; nothing is saved.' },
    },
  },
  preview: {
    fields: {
      target: str('The branch or folder to start, restart or rebuild; none keeps the current one.'), service: text('The service.'), command: text('The command.'),
      args: texts('Arguments to run a console preview\'s command with, this once.'), data: text('The text to write to a console preview\'s input.'),
      config: previewConfig, startNew: bool('Start the product afresh with it now.'),
    },
    actions: {
      start: { does: 'Start the product.', takes: ['target', 'args'] }, restart: { does: 'Restart the product.', takes: ['target', 'args'] },
      rebuild: { does: 'Rebuild the product from scratch and start it.', takes: ['target'] },
      stop: { does: 'Stop the product.' }, refresh: { does: 'Bring the running product up to date.' },
      pin: { does: 'Keep it running however long it is idle.' }, unpin: { does: 'Let it stop when idle.' },
      restart_service: { does: 'Restart one service.', needs: ['service'] },
      exec: { does: 'Run a command in a service.', needs: ['service', 'command'] },
      stdin: { does: 'Write text to a console preview\'s input.', needs: ['data'] },
      clear_logs: { does: 'Empty the logs shown.' },
      open_browser: { does: 'Launch or focus the host Preview Browser on the running web preview.' },
      close_browser: { does: 'Close the host Preview Browser for this project.' },
      configure: { does: 'Save what the preview runs.', needs: ['config'], takes: ['startNew'] },
    },
  },
  recipe: {
    fields: {
      start: str('The command that starts it.'), stop: str('The command that stops it.'), url: str('Where it is reached once running.'),
      content: texts('Paths of content it serves.'), backup: str('The command that backs up its data.'), restore: str('The command that restores a backup.'),
      prove: bool('Start it now to prove the recipe works.'),
    },
    actions: {
      run: { does: 'Save how the product is run.', takes: ['start', 'stop', 'url', 'content', 'backup', 'restore', 'prove'] },
    },
  },
  project: {
    fields: {
      setting: choice(PROJECT_SETTINGS, 'The setting changed.'),
      value: str('The new value, as text ("set_setting": on/off for switches, a whole number for counts, "auto" or "none" to clear, JSON (or null) for leadDefault and architectureModel, '
        + 'a registry connection id or "none" for updateConnectionId, a whole number of days or "off" for file_retention_days, "on" or "off" for parallel_checks: separate subfolder checks side by side), '
        + 'or the fix\'s value or the note ("setup").'),
      setup: choice(SETUP_ACTS, 'What to do to the set-up items: list them, or act on one.'), setupItemId: choice(['check', 'release', 'docs'], 'The set-up item acted on.'),
      expectedRev: int('Revision returned by owners, host_standards or project_standards for the scope being saved.', 0),
      base: text('Full target commit returned by owners.'),
      ...ownerPaging,
      rows: list({ type: 'object', oneOf: [standardRow, ownerRow] },
        `Complete ordered replacement. For preview_owners and save_owners send definitions without counts. For standards send do/dont pairs of up to ${ENGINEERING_LIMITS.cell} characters per cell.`,
        Math.max(ENGINEERING_LIMITS.standards, ENGINEERING_LIMITS.owners)),
      onboarding: choice(ONBOARDING_ACTS, 'What to do with the first-run onboarding.'),
      legacyMode: choice(LEGACY_RELAY_MODES, 'With "setLegacyMode": "keep" reads .relay/release.json again; "paused" or "migrated" skips it.'),
      machineSetup: { description: 'The command that prepares a computer to run this project\'s work, with the tools folders it puts on PATH and the systems it supports; null clears all of it together.', ...obj(
        {
          command: text(`The command, at most ${SETUP_LIMITS.command} characters.`),
          path: list({ type: 'string' }, 'Folders under the tools folder put on PATH, first wins; [] for none.', SETUP_LIMITS.toolPaths),
          os: list(choice(['linux', 'darwin', 'win32'], 'A system it supports.'), 'Systems it supports; [] means any.', 3),
        },
      ), type: ['object', 'null'] },
      workspaceSetup: strOrNull('The command run in each new workspace; null clears it.'),
      localFiles: list({ type: 'string' }, 'Repository files copied into each workspace; replaces the list.', SETUP_LIMITS.localFiles),
      iconAction: choice(['set', 'detect', 'clear'], '"icon": use the repository file at `path`, find one in the repository, or remove the custom icon.'),
      path: str('With iconAction "set": the image file, relative to the repository (PNG, SVG, WebP, JPEG or ICO, at most 256 KB).'),
      name: str('With "rename": the project\'s new display name, 1 to 80 characters.'),
      work: choice(['later', 'merge', 'discard'], 'What happens to unmerged work.'), data: choice(['keep', 'delete'], 'Whether its files are kept.'),
      listenMode: choice(['local', 'network'], 'Where the host listens: this machine only, or the network (which needs token or Cloudflare sign-in).'),
      port: int('The port the host listens on, 1 to 65535.', 1, 65_535),
      authMode: choice(['local', 'token', 'cloudflare'], 'Who is let in: this machine only, anyone with the access token, or Cloudflare Access.'),
      cloudflare: { description: 'The whole Cloudflare Access setup.', ...obj({
        teamDomain: text('The team domain, e.g. "myteam.cloudflareaccess.com".'), audience: texts('The application audience tags.'), allowedEmails: texts('The emails let in; none lets in everyone Cloudflare passes.'),
      }) },
      previewDomain: strOrNull('The domain previews are served under, or null to clear it.'),
      publicUrl: strOrNull('The public https address of this host (https://host[:port], no path), where GitHub delivers webhooks; null clears it.'),
      connectedWebhooks: bool('"host_access": list the healthy connected repositories one page at a time instead of reading the access.'),
      webhookQuery: str('With "connectedWebhooks": only repositories whose name contains this text.'),
      webhookOffset: int('With "connectedWebhooks": how many repositories to skip.', 0, 1_000_000),
      webhookLimit: int('With "connectedWebhooks": the page size, 1 to 50.', 1, 50),
      recheckWebhooks: bool('"host_access": read every webhook that is not yet working back from GitHub now ("Check again").'),
      testCloudflareDomain: str('A Cloudflare team domain whose Access certs are checked instead of reading the access settings.'),
      testPreviewDomain: str('A preview domain whose wildcard route (https://preview-relay-check.<domain>/__relay_preview_ping) is checked against this Relay server.'),
      checks: list(
        obj({ command: text('The shell command to run.') }, { cwd: str('The folder it runs in, relative to the repository ("." or left out for the repository root).') }),
        `The project's whole ordered list of checks ("checks": it replaces every saved check, [] clears them, at most ${MAX_PROJECT_CHECKS}); left out, "checks" only reads them.`,
        MAX_PROJECT_CHECKS,
      ),
    },
    actions: {
      checks: { does: 'Read the project\'s checks with the baseline standing and whether subfolder checks run side by side, or replace all its checks when `checks` is given.', takes: ['checks'] },
      set_setting: { does: 'Set one of the project\'s or the host\'s settings.', needs: ['setting', 'value'] },
      setup: { does: 'The project\'s set-up items: list them (the release item its recipe source and any problem), or act on one.', needs: ['setup'], takes: ['setupItemId', 'value'] },
      host_standards: { does: 'Read engineering standards for every project and their revision.' },
      save_host_standards: { does: 'Replace engineering standards for every project at the revision read.', needs: ['expectedRev', 'rows'], narrow: standardRows },
      owners: { does: 'Read this project’s Subsystem Owner List, revision, target commit and outside counts.' },
      preview_owners: { does: 'Check proposed owners for missing paths and newly exposed uses without saving.', needs: ['expectedRev', 'base', 'rows'], takes: ['cursor', 'limit'], narrow: ownerRows },
      save_owners: { does: 'Ask the owner to approve the full Subsystem Owner List. The first list must have at least one row.', needs: ['expectedRev', 'base', 'rows'], narrow: ownerRows },
      draft_owners: { does: 'Scan committed code for proposed subsystem owners without using model tokens or saving changes.' },
      project_standards: { does: 'Read this project’s engineering standards and their revision.' },
      save_project_standards: { does: 'Replace this project’s engineering standards at the revision read.', needs: ['expectedRev', 'rows'], narrow: standardRows },
      setup_commands: { does: 'Read the project\'s setup (machine setup, workspace setup, local files, and which connected computers fit its system requirement, or why none does), or change only the fields given.', takes: ['machineSetup', 'workspaceSetup', 'localFiles'] },
      onboarding: { does: 'First-run readiness (branch, checks, .env copying, Living Docs, any legacy .relay/ folder): read it ("status"), mark the onboarding done ("complete") or dismissed ("dismiss"), or set whether legacy .relay/ files are read ("setLegacyMode").', needs: ['onboarding'], takes: ['legacyMode'] },
      icon: { does: 'Set the project\'s icon from a file of its repository, detect one there, or clear it.', needs: ['iconAction'], takes: ['path'] },
      rename: { does: 'Rename the project everywhere it is shown, its preview address included; its folder and repository are untouched.', needs: ['name'] },
      remove: { does: 'Ask the owner to remove the project.', needs: ['work', 'data'] },
      host_access: { does: 'Read how the host listens and signs people in (the access token only as a hint), check a Cloudflare team\'s certs, or check that a preview domain\'s wildcard route reaches this server. The read includes the webhook summary (exact counts and every repository needing attention); "connectedWebhooks" pages the healthy connected repositories (filter with webhookQuery), and "recheckWebhooks" ("Check again") reads every unverified webhook back from GitHub now.', takes: ['testCloudflareDomain', 'testPreviewDomain', 'connectedWebhooks', 'webhookQuery', 'webhookOffset', 'webhookLimit', 'recheckWebhooks'] },
      // Recognize owner-only fields so the handler can direct callers to settings before asking for approval.
      set_host_access: { does: 'Request approval for port or previewDomain only. Only the owner can change listenMode, authMode, cloudflare or publicUrl in System Settings → Server & Updates.', takes: ['listenMode', 'port', 'authMode', 'cloudflare', 'previewDomain', 'publicUrl'] },
    },
  },
  workflow: {
    fields: {
      workflow, slug: text('The workflow.'), projectScoped: bool('This project\'s override, not the host\'s own workflow.'),
      objective: text('What the run works on: the question, task or topic each of its steps is given.'), runId,
      approve: bool('"settle_gate": true carries the playbook on past its gate; false stops it (or, with revise, redoes the step before the gate).'),
      revise: bool('"settle_gate": with approve false and a note, sends the step before the gate back to be redone with the note as feedback, instead of stopping the playbook.'),
      note: str('"settle_gate": steering the owner\'s approval hands to the steps after the gate (or why it is stopped), at most 4000 characters.'),
      stepName: choice(ABTEST_STEPS, 'The delivery step replayed: "build" rebuilds each slice from the commit it started at; "review" reviews what it landed.'),
      model: { ...stepModel, description: '"run": a one-off route for every model step of this run only (replaces their models; the saved workflow is unchanged).' },
      challenger: { ...stepModel, description: 'The route replayed against the step\'s recorded one (the Control).' },
      sliceIds: { ...texts('Completed slices to replay, from abtest_candidates (default: the latest).'), minItems: 1, maxItems: ABTEST_MAX_SLICES },
      count: int('How many of the latest completed slices to replay when sliceIds names none (default 3).', 1, ABTEST_MAX_SLICES),
      target: choice(ABTEST_APPLY_TARGETS, '"project": the challenger first in this project\'s step; "global": first in the host\'s; "keep": keep the Control.'),
      triggerId: text('The trigger id.'),
      name: str('The trigger\'s title, at most 120 characters (empty: none, so it shows as its workflow\'s); left out on a change, it keeps its own.'),
      eventKind: choice(TRIGGER_EVENT_KINDS, 'The internal event that fires the trigger; give this or cron, never both.'),
      cron: text('A 5-field UTC cron expression (minute hour day-of-month month day-of-week) that fires the trigger; give this or eventKind, never both.'),
      enabled: bool('Whether the trigger fires (default true for a new one).'),
      cooldownMs: int('The least time between two firings, in milliseconds (default 0: none).', 0),
      limit: int(`How many of the trigger's newest runs to read, 1 to ${TRIGGER_RUNS_MAX} (default 10).`, 1, TRIGGER_RUNS_MAX),
    },
    actions: {
      save: { does: 'Add a workflow, or change one, given whole.', needs: ['workflow'], takes: ['projectScoped'] },
      reset: { does: 'Reset a built-in workflow to its default (a project override is reset by removing it: "remove" with projectScoped).', needs: ['slug'] },
      remove: { does: 'Ask the owner to remove a custom workflow, or this project\'s override of one.', needs: ['slug'], takes: ['projectScoped'] },
      run: {
        does: 'Run a thinking workflow (a playbook) once on an objective: its steps run in order, each handed what the ones before left; you are mailed its outcome.',
        needs: ['slug', 'objective'], takes: ['model'],
      },
      stop: { does: 'Stop a playbook run or an A/B test.', needs: ['runId'] },
      settle_gate: {
        does: 'Ask the owner to settle a playbook paused at its human gate: approve to carry on (the note is handed to the steps after it), stop the playbook, '
          + 'or revise: send the step before the gate back to be redone with the note as feedback (approve false, revise true, a note required).',
        needs: ['runId', 'approve'], takes: ['note', 'revise'],
      },
      abtest_candidates: { does: 'List the completed slices a delivery workflow\'s step can be A/B tested on.', needs: ['slug', 'stepName'] },
      abtest_start: {
        does: 'A/B test a challenger model on a delivery workflow\'s build or review step: it is replayed on 1 to 3 completed slices and compared '
          + 'with what their own runs recorded; its card goes in your chat and you are mailed how it ends.',
        needs: ['slug', 'stepName', 'challenger'], takes: ['sliceIds', 'count'],
      },
      abtest_status: { does: 'Read an A/B test\'s scorecard.', needs: ['runId'] },
      abtest_apply: { does: 'Settle an ended A/B test: put its challenger first in this project\'s step or the host\'s, or keep the Control.', needs: ['runId', 'target'] },
      list_triggers: { does: 'List the project\'s triggers: what starts a playbook on its own, when each last fired and next fires, and which have unread output.' },
      save_trigger: {
        does: 'Add a trigger that runs a playbook on an objective when an internal event happens or a cron schedule is due, or change one.',
        needs: ['slug', 'objective'], takes: ['triggerId', 'name', 'eventKind', 'cron', 'enabled', 'cooldownMs'],
      },
      remove_trigger: { does: 'Remove a trigger.', needs: ['triggerId'] },
      toggle_trigger: { does: 'Turn a trigger on or off.', needs: ['triggerId', 'enabled'] },
      test_trigger: { does: 'Fire a trigger once now, as a test: its playbook runs on its objective, and its cooldown is left alone.', needs: ['triggerId'] },
      trigger_runs: {
        does: 'Read a trigger\'s newest runs, newest first: each one\'s steps, records kept, cost, error and the head of its last report.',
        needs: ['triggerId'], takes: ['limit'],
      },
      mark_trigger_read: { does: 'Mark a trigger\'s output read as of now, clearing its unread mark until a run of it ends after this.', needs: ['triggerId'] },
    },
  },
  subscription: {
    fields: {
      subscriptionId: text('The subscription; none for every one, where that is allowed.'), label: str('Its display name.'),
      providerKey: str('The runner it is a subscription of.'), launch,
      toolBridge: choice(TOOL_BRIDGES, 'How its agents reach Relay\'s tools: "mcp" (default) or "cli" (a relay-tool command on PATH).'),
      force: bool('Even when the last reading or probe is fresh.'),
      targetVersion: str('The version to update to; none takes the latest.'), methodId: str('The sign-in method.'),
      envKey: text('The stored credential env variable name to clear ("clear_secret"), e.g. CLAUDE_CODE_OAUTH_TOKEN.'),
    },
    actions: {
      add: { does: 'Add a subscription.', needs: ['label', 'providerKey'], takes: ['subscriptionId', 'launch', 'toolBridge'] },
      edit: { does: 'Change a subscription.', needs: ['subscriptionId'], takes: ['label', 'providerKey', 'launch', 'toolBridge'] },
      remove: { does: 'Ask the owner to remove a subscription.', needs: ['subscriptionId'] },
      refresh_usage: { does: 'Refresh its usage.', takes: ['subscriptionId', 'force'] },
      check_updates: { does: 'Check its tool for updates.', takes: ['subscriptionId'] },
      update: { does: 'Update its tool.', needs: ['subscriptionId'], takes: ['targetVersion'] },
      carry_on: { does: 'Carry on with the version it has.', takes: ['subscriptionId'] },
      sign_in: { does: 'Start signing in to it.', needs: ['subscriptionId'], takes: ['methodId'] },
      cancel_sign_in: { does: 'Cancel an active sign-in flow for it.', needs: ['subscriptionId'] },
      sign_out: { does: 'Sign out of it and clear its stored credentials.', needs: ['subscriptionId'] },
      clear_secret: { does: 'Remove one stored credential env variable from it.', needs: ['subscriptionId', 'envKey'] },
      probe: { does: 'Ask its tool (or every one\'s) which models it offers now.', takes: ['subscriptionId', 'force'] },
    },
  },
  integration: {
    fields: {
      connectionId: text('The connection, as integration list answers it.'), label: text('Its display name.'),
      registry: text('The registry\'s host[:port], e.g. docker.io or ghcr.io.'), username: text('The user it signs in as.'),
      scheme: choice(['auto', 'https', 'http'], 'How the registry is reached (default auto: HTTPS, plain HTTP only for a local registry).'),
      image: text('An image repository: the one to check push access to ("test") or to publish to ("bind"), e.g. acme/app.'),
      images: { ...list({ type: 'string', minLength: 1 }, 'Image repositories to check push access to in one call ("test"), e.g. a primary image and its companions.', TEST_IMAGES_MAX), minItems: 1 },
      area: choice(INTEGRATION_AREAS, 'What an integration serves in this project.'),
      integrationKey: choice(INTEGRATION_KEYS, 'The integration that serves it, as integration list answers it.'),
      mode: choice(['none', 'tag', 'command'], 'How Relay itself releases ("relay" deployment): nothing, a git tag, or a shell command.'),
      command: text('The shell command that releases ("relay" deployment, mode "command").'),
      dockerfile: text('The Dockerfile, a file inside the repository (deployment through a registry).'),
      context: text('The docker build context, a folder inside the repository (deployment through a registry).'),
      companions: list(companionItem, `The companion images one release pushes beside the primary one ("bind" through a registry; [] clears them, at most ${MAX_COMPANION_IMAGES}); "bind" replaces the whole binding, so left out means none.`, MAX_COMPANION_IMAGES),
      githubRelease: bool('Also create a GitHub Release with gh ("bind" of a "relay" mode "tag" or registry deployment); "bind" replaces the whole binding, so left out means off.'),
      serverId: text('The external MCP server, as mcp_list answers it.'),
      name: text('The MCP server\'s display name.'),
      url: text('The MCP server\'s https:// (or local http://) endpoint.'),
      authMode: choice(['none', 'oauth'], 'How the MCP server signs a caller in: not at all, or by the owner\'s OAuth sign-in. Header tokens are the owner\'s alone.'),
      scope: choice(MCP_ROLE_SCOPES, 'Which agents get an MCP server: Lead and playbooks, or every agent.'),
      enabled: bool('Whether this project uses the MCP server.'),
    },
    actions: {
      list: { does: 'List the integrations Relay knows and the host\'s connections to them (never a secret).' },
      add: {
        does: 'Add a Docker / OCI registry connection without its access token: the owner enters the token in System → Integrations.',
        needs: ['label', 'registry', 'username'], takes: ['scheme'],
      },
      edit: { does: 'Change a connection\'s name or registry settings; its token is left as it is.', needs: ['connectionId'], takes: ['label', 'registry', 'username', 'scheme'] },
      remove: { does: 'Ask the owner to remove a connection.', needs: ['connectionId'] },
      test: { does: 'Sign in to a saved connection\'s registry, checking push access to image and to each of images when given.', needs: ['connectionId'], takes: ['image', 'images'] },
      bindings: { does: 'Read which integration serves each Area (work, deployment, preview, events) of this project, including any problem with the saved backlog source, how the deployment publishes, and the companion images the repository suggests (suggestedCompanions).' },
      bind: {
        does: 'Bind an Area of this project to an integration. A deployment through "docker-registry" needs its connectionId; through a registry it needs registry and image.',
        needs: ['area', 'integrationKey'], takes: ['connectionId', 'mode', 'command', 'registry', 'image', 'dockerfile', 'context', 'companions', 'githubRelease'],
      },
      unbind: { does: 'Drop an Area\'s saved binding: it goes back to the default, and a deployment to what the repository suggests.', needs: ['area'] },
      mcp_list: { does: 'List the host\'s external MCP servers: endpoint, status, tools and how many projects use each (never a secret).' },
      mcp_add: {
        does: 'Add an external HTTP MCP server without any credential: the owner enters header tokens, signs in (OAuth) and adds local-command servers in System → Integrations.',
        needs: ['name', 'url', 'authMode'], takes: ['scope'],
      },
      mcp_edit: { does: 'Change an HTTP MCP server\'s name, endpoint, sign-in mode or scope; its stored credentials are left as they are.', needs: ['serverId'], takes: ['name', 'url', 'authMode', 'scope'] },
      mcp_test: { does: 'Connect to a saved MCP server as stored and count its tools.', needs: ['serverId'] },
      mcp_sign_out: { does: 'Sign out of an OAuth MCP server and clear its stored tokens.', needs: ['serverId'] },
      mcp_bindings: { does: 'Read which external MCP servers this project has switched on, and for which agents.' },
      mcp_enable: { does: 'Switch an MCP server on or off for this project; scope omitted keeps its scope or takes its default.', needs: ['serverId', 'enabled'], takes: ['scope'] },
      mcp_remove: { does: 'Ask the owner to remove an MCP server from the host (every project loses it).', needs: ['serverId'] },
    },
  },
  remote_workers: {
    fields: {
      workerId: text('The worker machine, as "list" answers it.'),
      name: text('The new machine\'s display name, at most 64 characters.'),
      paused: bool('True to pause the worker, false to resume it ("set_paused").'),
      host: text('Where to reach a new Linux or macOS machine over SSH from this computer: user@host or an SSH alias.'),
      requestId: text('A machine asking to join, as "list" answers it under requests.'),
      serverUrl: text('The http(s) address the new machine reaches this Relay server at, to complete the join command.'),
      aiTool: choice(WORKER_AI_TOOLS, 'Which AI tool on the worker ("agy" is Gemini, "copilot" is GitHub Copilot).'),
      methodId: text('How to sign in, when the tool offers more than one way (claude: claudeai, console, sso).'),
      tools: list(choice(WORKER_PROVISIONABLE_TOOLS, 'One tool.'), 'Only these tools ("provision"); none is every missing base one.', 16),
      lines: int(`How many of the latest log lines to read, 1 to ${WORKER_LIMITS.logLines} (default 200).`, 1),
      ignoredTools: list(choice(WORKER_RUNNABLE_AI_TOOLS, 'One AI tool to leave signed out.'), 'The AI tools to leave signed out on the machine ("set_ignored_tools"); [] clears it.', WORKER_RUNNABLE_AI_TOOLS.length),
      labels: list(text('One machine label: lowercase letters, digits, ".", "_", "+" or "-".'), 'The machine\'s complete label list ("set_labels"); [] clears it.', MACHINE_LABEL_LIMIT),
    },
    actions: {
      list: { does: 'List the paired worker machines (status, what each probed, jobs running); every project shares them and jobs are balanced automatically.' },
      set_paused: { does: 'Pause a worker so it takes no new jobs while those it is running finish, or resume it.', needs: ['workerId', 'paused'] },
      revoke: { does: 'Cut a worker off for good, for every project; the machine must be paired again to return.', needs: ['workerId'] },
      sign_in: { does: 'Start signing an AI tool on a worker in; the owner finishes it in Server Settings → Workers.', needs: ['workerId', 'aiTool'], takes: ['methodId'] },
      cancel_sign_in: { does: 'Cancel a sign-in running on a worker.', needs: ['workerId', 'aiTool'] },
      sign_out: { does: 'Sign an AI tool out on a worker.', needs: ['workerId', 'aiTool'] },
      install_tool: { does: 'Install Claude, Codex, Gemini ("agy") or Copilot into an online worker\'s own tools folder, without admin rights (can take a few minutes); an already installed AI tool is updated to its latest version in place. "agy" and "copilot" need a worker that supports provisioning.', needs: ['workerId', 'aiTool'] },
      provision: { does: 'Install the base tools an online worker is missing (Git, a browser, Claude, Codex, Gemini), or only the named ones (Python, Rust, OpenSCAD and Copilot only when named); can take up to 15 minutes. A worker also installs the base tools by itself when it connects.', needs: ['workerId'], takes: ['tools'] },
      drop_admin: { does: 'Remove the permanent admin rights Relay\'s old setup left on an online Linux worker (its Admin rights row in Workers says so); the worker keeps working without them. Answers ok, error and the admin rights it then has (`other` when a separate grant remains). Refused when the worker has none or has admin rights from another setup, or while it is installing tools.', needs: ['workerId'] },
      update: { does: 'Update an online worker to this server\'s Relay release now; it restarts on success, and refuses while it is running jobs (workers also update themselves when idle).', needs: ['workerId'] },
      provision_local: { does: 'Install what the main Relay host ("list" answers it under localHost) is missing of the base tools (Git, a browser, Claude, Codex, Gemini), or only the named ones (an AI tool named is updated in place); can take up to 15 minutes.', takes: ['tools'] },
      reprobe_local: { does: 'Scan the main Relay host\'s tools and capabilities again now.' },
      reprobe: { does: 'Scan an online worker\'s tools and capabilities again now (can take a few minutes).', needs: ['workerId'] },
      set_labels: { does: 'Replace the custom machine labels a project\'s "requires" is matched against, on a worker or (workerId omitted) the main Relay host; "list" answers them under labels.', needs: ['labels'], takes: ['workerId'] },
      set_ignored_tools: { does: 'Replace the AI tools intentionally left signed out ("Leave signed out") on a worker or (workerId omitted) the main Relay host, so they are not reported as needing sign-in; "list" answers them under ignoredTools.', needs: ['ignoredTools'], takes: ['workerId'] },
      logs: { does: 'Read an online worker daemon\'s recent log lines, secrets removed.', needs: ['workerId'], takes: ['lines'] },
      pair: { does: 'Ask the owner to issue a single-use pairing code (valid ten minutes) for a new worker machine.', takes: ['name', 'serverUrl'] },
      setup_over_ssh: { does: 'Ask the owner to install, pair and start a worker on a Linux or macOS machine over SSH; progress shows in "list" under setups.', needs: ['host', 'serverUrl'], takes: ['name'] },
      approve_join: { does: 'Ask the owner to let a machine that asked to join become a worker.', needs: ['requestId'] },
      deny_join: { does: 'Turn away a machine that asked to join.', needs: ['requestId'] },
    },
  },
  files_read: {
    fields: {
      kind: choice(FILE_KINDS, 'Only files of this kind ("list"); none lists every kind.'),
      ownerId: text('The saved subsystem owner ID ("owner_sites").'),
      ...ownerPaging,
      name: choice(['testing', 'boundaries', 'performance', 'hygiene'], 'The built-in practice guide to read ("guide").'),
      path: text('The Living Doc read ("read_doc"): "docs/x.md".'),
    },
    actions: {
      list: { does: 'The project\'s files of every kind, with what each is attached to (milestones, slices) and what made it (a trigger, a playbook, Visual QA), and the auto-clean window.', takes: ['kind'] },
      read_doc: { does: 'One Living Doc whole: its title, summary, whether it is always included, and its body.', needs: ['path'] },
      guide: { does: 'Read one built-in engineering practice guide.', needs: ['name'] },
      owner_sites: { does: 'Find exact matches outside one owner’s paths in this workspace. Remote jobs see their starting snapshot.', needs: ['ownerId'], takes: ['cursor', 'limit'] },
      cleanup_preview: { does: 'What a clean-up would delete now: each bucket\'s file count and bytes, and the auto-clean window in days (null: off). Living Docs and files attached to a milestone or slice that is not archived are never in a bucket.' },
    },
  },
  files: {
    fields: {
      path: text('The Living Doc changed ("save_doc"): "docs/x.md"; none adds one, named from its title.'),
      title: text('The Living Doc\'s title ("save_doc"; at most 200 characters).'),
      summary: str('One line saying what it holds ("save_doc"; at most 280 characters). Left out: an existing doc keeps its own, a new one has none.'),
      alwaysInclude: bool('Whether every agent\'s first prompt carries it whole ("save_doc"). Left out: an existing doc keeps its own, a new one is on demand.'),
      body: str('The doc\'s Markdown ("save_doc"; at most 512 KB).'),
      paths: { ...texts('The project files deleted ("delete"): "docs/x.md", "qa/x.png", "uploads/x"...'), minItems: 1, maxItems: FILES_DELETE_MAX },
      buckets: { ...list(choice(CLEANUP_BUCKETS, 'One bucket of files.'), 'The buckets cleaned up ("cleanup"), as files_read cleanup_preview names them.'), minItems: 1, maxItems: CLEANUP_BUCKETS.length },
    },
    actions: {
      save_doc: { does: 'Write a Living Doc: change one by path, or add one from its title. Plain Markdown in records/docs/.', needs: ['title', 'body'], takes: ['path', 'summary', 'alwaysInclude'] },
      delete: { does: 'Ask the owner to delete project files permanently; they are detached from every milestone and slice they were attached to.', needs: ['paths'] },
      cleanup: { does: 'Ask the owner to delete every file in the chosen buckets (see files_read cleanup_preview): the owner\'s card shows how many files and how much space, and nothing is deleted without their click.', needs: ['buckets'] },
    },
  },
  git_tidy: {
    fields: {
      stash: str('The stash dropped, as git lists it (e.g. stash@{0}).'), copyId: str('The id of the worktree copy removed (see git_status).'),
      message: str('The commit message.'),
    },
    actions: {
      drop_stash: { does: 'Drop a stash.', needs: ['stash'] },
      remove_copy: { does: 'Remove a worktree copy Relay made.', needs: ['copyId'] },
      commit_first: { does: 'Make the repository\'s first commit.', takes: ['message'] },
    },
  },
  architecture: {
    fields: {
      expectedRev: int('Expected configuration revision ("configure", "run") or review control revision ("pause", "resume", "cancel").', 0),
      enabled: bool('Whether to turn the System Architecture map on or off ("configure").'),
      afterMilestone: bool('Whether to automatically queue a review when a milestone completes ("configure"; requires enabled: true).'),
      runId: text('The review run ID ("pause", "resume", "cancel").'),
      id: text('The 64-character lowercase issue ID ("ignore", "resolve", "reopen").'),
      expected: auditExpectedIssue,
      reason: text('Plain-English reason, 1 to 240 trimmed characters ("ignore", "resolve").'),
      expiresOn: text('UTC calendar date in YYYY-MM-DD format when the ignore expires ("ignore").'),
      fixRef: text('Full Git commit SHA proving the fix ("resolve").'),
    },
    actions: {
      configure: { does: 'Ask the owner to enable or disable System Architecture and milestone reviews.', needs: ['expectedRev', 'enabled', 'afterMilestone'] },
      run: { does: 'Start or join a System Architecture map and review run.', needs: ['expectedRev'] },
      pause: { does: 'Pause a running review cleanly after its current step.', needs: ['runId', 'expectedRev'] },
      resume: { does: 'Ask the owner to resume a paused or interrupted review.', needs: ['runId', 'expectedRev'] },
      cancel: { does: 'Stop a running review now and save the unfinished range as paused.', needs: ['runId', 'expectedRev'] },
      ignore: { does: 'Ask the owner to ignore an open issue until a future UTC date.', needs: ['id', 'expected', 'reason', 'expiresOn'], narrow: { expected: auditExpectedOpen } },
      resolve: { does: 'Ask the owner to mark an open issue resolved with a commit SHA.', needs: ['id', 'expected', 'reason', 'fixRef'], narrow: { expected: auditExpectedOpen } },
      reopen: { does: 'Ask the owner to reopen an ignored or resolved issue.', needs: ['id', 'expected'], narrow: { expected: auditExpectedClosed } },
    },
  },
  workspace: {
    fields: {
      sessionId: text('The pairing conversation whose workspace this is; leave it out of "start" to open a new one.'),
      milestoneId: text('The milestone the workspace is started for ("start").'),
      sliceId: text('The slice the workspace is started for ("start").'),
      path: text('Only this file\'s changes ("diff"), a path relative to the workspace.'),
      fullFile: bool('With path: include the unchanged context too ("diff").'),
      title: text('The title of a new prototype ("start"), or the title the slice is given ("hand_off", default the conversation\'s title).'),
      prompt: text('The first message a new prototype is started with ("start").'),
      intent: text('What the slice is for ("hand_off"); default is the conversation\'s title.'),
      mode: choice(['review', 'quick'], 'How the handed-off changes land ("hand_off"): reviewed, or quick-merged.'),
    },
    actions: {
      list: { does: 'Every pairing workspace being worked in, and the newest few handed off or discarded, with their branch and state.' },
      start: { does: 'Open the pairing workspace of a conversation, or a new prototype with a title and starter prompt, on its own branch from the target branch.', takes: ['sessionId', 'milestoneId', 'sliceId', 'title', 'prompt'] },
      diff: { does: 'Read what a workspace has changed so far, committed or not, as parsed hunks (a path reads one file in full).', needs: ['sessionId'], takes: ['path', 'fullFile'] },
      hand_off: { does: 'Ask the owner to hand a workspace to review and merge: its changes are committed and queued as a slice, and the conversation becomes read-only. Refused unless nothing is running or waiting in it.', needs: ['sessionId'], takes: ['title', 'intent', 'mode'] },
      discard: { does: 'Ask the owner to throw a workspace away with everything not handed off (refused once handed off).', needs: ['sessionId'] },
    },
  },
  work: {
    fields: {
      source: text('The backlog an item lives in, as "list" and "read" answer it (relay-local for Relay\'s own).'),
      namespace: str('The board or repository the item is in; "" when the backlog has one.'),
      remoteId: text('The item\'s id in its backlog.'),
      cursor: str('The "next" a previous "list" answered, to read the page after it.'),
      limit: int('How many items one page lists (default 30).', 1, 100),
      title: text('The item\'s title ("create", "edit"), or the Quick task\'s title ("quick").'),
      body: str('The item\'s text ("create", "edit").'),
      rev: text('The revision "read" answered; an edit of an item that changed since is refused ("edit").'),
      previewDigest: text('The digest of the text the owner was shown; a start whose text no longer matches is refused ("quick", "plan", "pair").'),
      requestId: text('Your own id for this start: sending it again answers the work already made instead of making more ("quick", "plan", "pair").'),
      intent: text('What to change, in a sentence or two of plain words ("quick").'),
      fileHints: texts('Up to 12 files the change is likely in ("quick").'),
      milestoneTitle: text('The milestone the plan is saved as ("plan").'),
      goal: str('What the milestone is for ("plan").'),
      slices: { ...list(BATCH_SLICE, `The planned slices, 1 to ${SLICE_BATCH_MAX}, as "slice" save_batch takes them ("plan").`, SLICE_BATCH_MAX), minItems: 1 },
      sessionId: text('The pairing conversation the item is started in ("pair").'),
    },
    actions: {
      list: { does: 'One page of the open items of the project\'s backlog, with how far the work started from each has come, and whether the backlog can be edited here.', takes: ['cursor', 'limit'] },
      read: { does: 'One backlog item in full, with the revision to edit it against.', needs: ['source', 'remoteId'], takes: ['namespace'] },
      create: { does: 'Add an item to the backlog (refused when the backlog is read-only here).', needs: ['title'], takes: ['body'] },
      edit: { does: 'Change an item\'s title and text, if it is unchanged since the revision you read (refused when the backlog is read-only here).', needs: ['source', 'remoteId', 'title', 'body', 'rev'], takes: ['namespace'] },
      quick: { does: 'Start a Quick task from an item, linked to it. The same requestId starts it once.', needs: ['source', 'remoteId', 'requestId', 'intent'], takes: ['namespace', 'title', 'fileHints', 'previewDigest'] },
      plan: { does: 'Start a Build Plan from an item: a milestone with its slices, linked to the item. The same requestId starts it once.', needs: ['source', 'remoteId', 'requestId', 'milestoneTitle', 'slices'], takes: ['namespace', 'goal', 'previewDigest'] },
      pair: { does: 'Start a pairing conversation from an item, in its own workspace, linked to the item. The same requestId starts it once.', needs: ['source', 'remoteId', 'requestId', 'sessionId'], takes: ['namespace', 'previewDigest'] },
    },
  },
  external_read: {
    fields: externalFields('prNumber', 'remoteId', 'search', 'filter', 'cursor', 'limit', 'sliceId', 'milestoneId', 'sessionId', 'refresh'),
    actions: {
      settings: { does: 'Read the Work binding, GitHub pull-request alerts and issue search. If the source is unavailable, use integration bindings to inspect the saved choice and problem.' },
      list: { does: 'One page of GitHub issues, with whether work has started from each.', takes: ['search', 'filter', 'cursor', 'limit'] },
      pulls: { does: 'One page of the repository\'s open pull requests, newest activity first, each with its checks, review, conflict state, who owns it here and, where it cannot be taken over, why.', takes: ['cursor', 'limit'] },
      pull_status: { does: 'Read saved checks, review and threads for one pull request in this project without contacting GitHub. A null status means no cached result.', needs: ['prNumber'] },
      webhook: { does: 'The project\'s GitHub webhook for instant pull-request alerts: its state, any problem, the webhook address and the last delivery.', takes: ['refresh'] },
      inspect: { does: 'One issue in full, as cleaned text, with its team and outside-contributor comments (marked as such) and the work already started from it.', needs: ['remoteId'] },
      links: { does: 'The links between issues and work: those of one slice, milestone or pairing conversation, or every one when none is given.', takes: ['sliceId', 'milestoneId', 'sessionId'] },
    },
  },
  external: {
    fields: externalFields('workSource', 'githubPrAlerts', 'githubIssueFilter', 'remoteId', 'requestId', 'destination', 'includeOutsiderCommentIds', 'linkId', 'prNumber', 'alertKind', 'fingerprint', 'reaction'),
    actions: {
      set_settings: { does: 'Set or replace the backlog source, change pull-request alerts or save the issue search. Supply at least one setting. Changes save together and omitted settings stay unchanged.', takes: ['workSource', 'githubPrAlerts', 'githubIssueFilter'] },
      import: { does: 'Start work from a GitHub issue, linked to it. The same requestId starts it once. Outside contributors\' comments are shared only when named.', needs: ['remoteId', 'requestId', 'destination'], takes: ['includeOutsiderCommentIds'] },
      own: { does: 'Own an open pull request of a teammate (or your own) so this project watches it and can fix it. Refused, with the reason, for fork, read-only, main-branch or other-base pull requests, when alerts are off or when another project owns it. Owning cannot be undone.', needs: ['prNumber'] },
      webhook_register: { does: 'Set up (or set up again) the project\'s GitHub webhook so pull-request alerts arrive instantly.' },
      webhook_remove: { does: 'Remove the project\'s GitHub webhook; alerts go back to arriving within a few minutes.' },
      unlink: { does: 'Remove the link between an issue and the work started from it; the work itself stays.', needs: ['linkId'] },
      react: { does: 'Act on a GitHub pull-request alert: start a Quick task or pairing workspace on its branch, or hand it to Lead. The same requestId starts it once.', needs: ['requestId', 'prNumber', 'alertKind', 'fingerprint', 'reaction'], takes: ['includeOutsiderCommentIds'] },
    },
  },
} satisfies Readonly<Record<string, ActionSet>>;

type ActionTool = keyof typeof ACTION_SETS;

/** Each tool's schema, by name: the registry in `tools.ts` is keyed by exactly these names. */
export const TOOL_SCHEMAS = {
  // The roadmap as a plan, and slices in execution
  roadmap: actionTool('Roadmap', 'Read the roadmap: where it stands, or one slice or milestone in full.', ACTION_SETS.roadmap),
  milestone: actionTool('Milestone', 'Plan the roadmap\'s milestones: save one, record a decision, archive or unarchive one, ask to remove or release one, attach or detach a saved record.', ACTION_SETS.milestone),
  release: actionTool('Release', 'Release the work: cut a train of the slices ready, edit its notes, ask the owner to release it, put it off, dismiss, abort or retry it, and land a milestone\'s branch.', ACTION_SETS.release),
  slice: actionTool('Slice', SLICE_DESCRIPTION, ACTION_SETS.slice),
  slice_run: actionTool('Run slice', 'Build slices, and act on those being built: retry, put back, stop, revert or settle.', ACTION_SETS.slice_run),
  tests_run: tool('Run tests', 'Run the project\'s tests on a slice, a milestone or the project as it is; their outputs together are clipped to 16,000 characters (each check run keeps its whole output).', {}, {
    sliceId, milestoneId,
    wait: bool('Wait for the checks to end (default true); false answers at once with a jobId, for a long check.'),
    jobId: str('A job started with wait false: read whether it still runs, or its results.'),
  }),
  // An agent's own: questions, artifacts and chats
  ask_user: tool(
    'Ask owner',
    'Ask the owner 1 to 4 questions as one card in the chat; their answers arrive as your next message. Pass exactly one of '
    + '"questions" (1 to 4) or "question". Options are plain strings (e.g. ["Yes", "No"]), never objects with a label or '
    + 'description; there is no "header" field. The card always adds its own "Other…" choice for a written answer.',
    {},
    {
      questions: { ...list(question, 'The questions, 1 to 4 of them, shown as one stepped card.'), minItems: 1, maxItems: 4 },
      question: text(`One question alone, ${OWNER_WORDS}, instead of "questions".`),
      options: list(choiceLabel, 'Plain string choices for "question"; none asks for a written answer.'),
      multiSelect: bool('Whether several of "options" may be picked.'),
      upload,
    },
    exactlyOne('questions', 'question'),
  ),
  artifact: actionTool('Artifact', 'Show the owner a file, or keep a report or a mock-up in Relay\'s records; each shows on your turn\'s card.', ACTION_SETS.artifact),
  chat_history: tool('Chat history', 'Read back this chat: a page of its latest messages (and `more.before` to page back; a page can begin mid-exchange, and `limit` counts items, so a few very large messages can still make a long page), or the newest matching words.', {}, {
    query: str('Words to search for; none reads the latest.'), limit: int('At most this many, 1 to 200 (default 50).', 1),
    before: int('Only messages before this ordinal: the `more.before` of the page read last, or just past a match\'s ordinal. Not with query.'),
    previousSessionId: uuid('Read or search instead the archived chat this one took over from (only that immediate predecessor).'),
  }),
  chat: actionTool('Chats', 'List the project\'s chats, read, send to, steer or stop them, read a step\'s transcript, dismiss what a chat needs, fix or put off the efficiency report\'s Check Health findings, rename, archive or unarchive chats, ask to delete them, or hand the Lead chat over to a fresh one.', ACTION_SETS.chat),
  reminder: actionTool('Reminder', 'Schedule durable one-shot or recurring reminders that persist across restarts and wake this chat when due, list them, cancel one, or clear the sent ones.', ACTION_SETS.reminder),
  remote_workers: actionTool('Worker machines', 'See the remote worker machines (shared by all projects; jobs are balanced across them and this computer automatically), install or sign its AI tools in, re-probe it or read its logs, pause, resume or revoke one, set one up over SSH, approve or deny one asking to join, or ask the owner to issue a pairing code.', ACTION_SETS.remote_workers),
  files_read: actionTool('Read files', 'List the project\'s files (Living Docs, reports, mock-ups, Visual QA screenshots and uploads) with what each is attached to and what made it, read one Living Doc or practice guide, find sites outside a subsystem, or preview a clean-up of unlinked files.', ACTION_SETS.files_read),
  files: actionTool('Files', 'Write a Living Doc (plain Markdown agents read on demand, or always), ask the owner to delete project files, or to clean up whole buckets of unlinked or archived ones.', ACTION_SETS.files),
  // Step dispatches of slices, playbooks, A/B tests and releases
  worker_read: tool('Read worker', 'Read any step dispatch of this project, read-only: a slice, playbook, A/B test or release step, or a past worker\'s (its route, outcome, findings, transcript most recent last, and newest check runs). '
    + 'Give a `dispatchId` to read one, or a `runId` instead to list every dispatch of that run (its parallel lanes included) with its step, lane, model and state; never both.', {}, {
    dispatchId, runId,
    limit: int('At most this many transcript items, 1 to 200 (default 50).', 1), before: int('Only items before this ordinal: the `more.before` of the page read last.', 0),
    includeHandoff: bool('Also read the full text this step was handed by the one before it (default: left out).'),
  }),
  // The running product
  preview_read: actionTool('Read preview', 'Look at the running product: its status, its log, a snapshot of a page, or what its repository suggests it runs.', ACTION_SETS.preview_read),
  preview: actionTool('Preview', 'Start, stop, restart, rebuild, refresh or pin the running product, set what it runs, or restart, write to or run a command in one of its services.', ACTION_SETS.preview),
  workspace: actionTool('Pairing workspace', 'List, start and read the live changes of pairing workspaces (a conversation working in its own checkout), and ask the owner to hand one to review and merge or to discard it.', ACTION_SETS.workspace),
  work: actionTool('Work backlog', 'Browse the project\'s backlog (Relay\'s own or a connected tracker), read and, where it can be edited here, add or change items, and start a Quick task, a Build Plan or a pairing conversation from one.', ACTION_SETS.work),
  external_read: actionTool('Read GitHub', 'Read the project\'s GitHub setup and Issues: its Work Source settings, a page of issues or open pull requests, one issue in full, and the links between issues and work.', ACTION_SETS.external_read),
  external: actionTool('GitHub', 'Change the Work Source and GitHub alert settings, start work from an issue, remove an issue link, and act on a GitHub pull-request alert.', ACTION_SETS.external),
  recipe: actionTool('Recipe', 'Save how the product is run.', ACTION_SETS.recipe),
  // Settings, set-up and the host's AI tools
  project: actionTool('Project', 'The project\'s settings, set-up items, project and host engineering standards, subsystem owners, how the host listens and signs people in, and asking the owner to remove it.', ACTION_SETS.project),
  ai_tools: tool('AI tools', 'The host\'s AI tools (subscriptions) and its workflows; the presets and registry agents a subscription can be added '
    + 'from, and the host\'s live settings (theme, Lead default, spill watermark, resource governor cores, test slots and max parallel slices) and host-wide token usage, only when asked.', {}, {
    include: list(choice(['subscriptions', 'workflows', 'presets', 'registry', 'settings', 'usage'], 'One part.'), 'What to list (default: subscriptions and workflows).'),
    includeBriefs: bool('Keep each workflow step\'s full brief (default: left out).'),
    usageDays,
  }),
  workflow: actionTool('Workflow', 'Save or reset a workflow, ask the owner to remove one, run or stop a playbook (a thinking workflow run once), A/B test a challenger model on a delivery step, or manage the triggers that run a playbook on an event or a schedule.', ACTION_SETS.workflow),
  subscription: actionTool('Subscription', 'Add, edit, update, sign in to or probe a subscription, refresh its usage, or ask the owner to remove one.', ACTION_SETS.subscription),
  integration: actionTool('Integration', 'List the host\'s integrations and connections, add, edit or test a registry connection, or ask the owner to remove one; list, add, edit, test, switch on or ask the owner to remove external HTTP MCP servers; read, bind or unbind which integration serves each Area of this project. Access tokens, header values, OAuth sign-in and local commands are the owner\'s alone, entered in System → Integrations.', ACTION_SETS.integration),
  command_run: tool('Run command', 'Ask the owner to run a command.', { command: text('The exact command.'), summary: text(`What it does and why, ${OWNER_WORDS}.`) }, {
    cwd: str('The folder it runs in, from the project\'s top folder.'),
  }),
  // Git, health and efficiency
  git_status: tool('Git status', 'What git holds, for the project or one slice; with includeDiff or a releaseId, what changed.', {}, {
    target: choice(['working', 'milestone'], 'working: the project\'s diff, branch and recent commits. milestone: a milestone integration worktree\'s. Omit sliceId and releaseId.'),
    milestoneId: str('With target milestone: the milestone, as milestoneWorktrees lists it.'),
    includeTree: bool('With target working or milestone, also list tracked and non-ignored untracked paths (working: and the active worktrees).'),
    fullFile: bool('With path and target, sliceId or releaseId, include the entire file with inline changes within the single-file limits.'),
    sliceId: text('Only this slice\'s worktree.'),
    releaseId: text('Read the combined diff for this release.'),
    includeDiff: bool('When true with sliceId, returns the structured diff (changed files, stats and hunks).'),
    path: text('With target, includeDiff or releaseId: return only this relative file path\'s diff.'),
  }),
  git_tidy: actionTool('Tidy git', 'Tidy git: drop a stash, remove a copy, or commit first.', ACTION_SETS.git_tidy),
  relay_health: tool('Relay health', 'What Relay noticed going wrong with itself.', {}, { dismiss: bool('Dismiss what it shows now.'), refreshProbe: bool('Scan the host\'s tools (AI CLIs, git, gh, Docker) again instead of reading the last scan.') }),
  efficiency_report: tool('Efficiency report', 'What the steps cost, ranked by model, how each check command ran by phase, where the money and time went, how dispatches failed and were judged, each model\'s cache use, the newest releases, check health (suites that mostly wait, slowdowns, flaky test files and machines whose checks fail where they pass on another computer), and suggestions for spending less; the last 30 days by default. With `releaseId`, that release\'s slices instead; with `sliceId`, that slice\'s step waterfall.', {}, {
    workflowSlug: str('Only this workflow.'), workflowKind: choice(WORKFLOW_KINDS, 'Only workflows of this kind.'), stepName: str('Only this step.'),
    sliceKind: choice(SLICE_KINDS, 'Only slices of this kind.'),
    since: int('From this time, in epoch milliseconds.', 0), until: int('Until this time, in epoch milliseconds.', 0),
    includeSuggestions: bool('Add suggestions for spending less (default true).'),
    releaseLimit: int('Most releases to include in the overview (1-50, default 20).', 1, 50),
    releaseId: str('Drill down: this release\'s slices, each with its cost, time and verdict.'),
    sliceId: str('Drill down: this slice\'s step waterfall, with its runs, check runs and events.'),
    runId: str('With `sliceId`: the run whose steps to show (default the newest).'),
    limit: int('With `releaseId` or `sliceId`: most slices or steps to return (1-100, default 50).', 1, 100),
  }),
  architecture_read: tool('Read architecture', 'Read the project\'s System Architecture Map, Shared Concerns strip, verified issues, and audit progress. Defaults to "summary" when called with {}. Every other op takes snapshot from head.', {}, {
    op: choice(['summary', 'map', 'modules', 'edges', 'concerns', 'entity', 'links', 'issueIds', 'facts', 'issues', 'detail', 'affected', 'evidence', 'areas'], 'What to read (default "summary").'),
    snapshot: text('Snapshot ID returned in head (required for every op except "summary").'),
    cursor: text('Continuation cursor from a previous page.'),
    limit: int(`Page size (1-${AUDIT_PAGE_LIMITS.max}, default ${AUDIT_PAGE_LIMITS.default}).`, 1, AUDIT_PAGE_LIMITS.max),
    scopeId: { type: ['string', 'null'], description: 'Optional parent module ID to scope map or edges.' },
    focusId: { type: ['string', 'null'], description: 'Optional focused module ID for map.' },
    parentId: { type: ['string', 'null'], description: 'Optional parent module ID for modules.' },
    uncovered: bool('Filter modules to uncovered folders only.'),
    moduleId: text('Filter edges by module ID.'),
    direction: choice(['in', 'out'], 'Filter module edges by direction (requires moduleId).'),
    violation: choice(['bypass', 'pure'], 'Filter edges to bypass or pure violations.'),
    bundleId: text('Filter edges inside a bundle ID.'),
    projection: choice(['direct', 'bundle'], 'Edge projection mode.'),
    ref: auditEntityRef,
    relation: choice(['paths', 'ownerIds', 'ownerModuleIds', 'moduleIds', 'edgeIds', 'participants'], 'Linked relation to page ("links").'),
    group: choice(['reference', 'bypass', 'pure', 'uncovered', 'doc', 'rule', 'gap', 'history'], 'Fact group to page ("facts").'),
    status: choice(['open', 'ignored', 'resolved'], 'Filter issues by effective status ("issues").'),
    id: text('64-character lowercase item ID ("detail", "affected", "evidence").'),
    type: choice(['module', 'edge', 'concern'], 'Affected item kind ("affected").'),
    subject: choice(['issue', 'fact'], 'Evidence subject kind ("evidence").'),
    runId: text('Review run ID ("areas").'),
    state: choice(['pending', 'running', 'done', 'blocked'], 'Filter areas by state ("areas").'),
  }),
  architecture: actionTool('Architecture', 'Enable or disable the Architecture map, scan the codebase (zero tokens), run incremental plain-English AI review on changed parts, or toggle "Keep as-is" on a finding.', ACTION_SETS.architecture),
  // A worker's own: its verdict and ticks (the step and dispatch are known from its session: it never names them)
  verdict: tool('Give verdict', 'Give your one verdict on the review step you were given.', { verdict: choice(REVIEW_VERDICTS, '"approve": every acceptance check met and no "must" finding (optional "small" notes are fine). "changes_needed": any "must" finding or unmet check. "needs_decision": a product question only the owner can answer.') }, {
    summary: str('Your review in a few lines.'), findings, lookClosely,
    checks: list(obj({ checkId: text('The acceptance check\'s id, as the plan gives it.'), met: bool('Whether the work meets it.') }, {
      reason: str('Why it is met or not.'),
    }), 'Your ruling on each of the slice\'s acceptance checks, with why.'),
  }),
  task_done: tool('Tick task', 'Tick one of your slice plan\'s tasks as done.', { task: int('The task\'s number in the plan, from 1.', 1) }),
} satisfies Readonly<Record<string, ToolSchema>>;

/** The actions tool `name` takes; none for a tool that has no `action` argument. */
export const actionsOf = (name: string): readonly string[] => (Object.hasOwn(ACTION_SETS, name) ? Object.keys(ACTION_SETS[name as ActionTool].actions) : []);

/** The input schema of action tool `name` with only its `allowed` actions, and the fields they use. */
export const actionSchema = (name: string, allowed: readonly string[]): JsonSchema => actionsSchema(ACTION_SETS[name as ActionTool], allowed);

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
  const rule = `${field}: expected exactly one of ${schema.oneOf.map(alternative).join(' | ')}, got ${fits === 0 ? 'none' : fits}`;
  const chosen = actionAlternative(schema.oneOf, value);
  if (chosen === undefined) return [rule];
  // A sibling's field is named on its own (a field no action has is already `unknown`); the rule follows only when a need is unmet too.
  const given = value as Readonly<Record<string, unknown>>;
  const stray = Object.keys(given).filter((key) => Object.hasOwn(schema.properties ?? {}, key) && !Object.hasOwn(chosen.schema.properties ?? {}, key))
    .map((key) => `${at(path, key)}: not a field of action "${chosen.action}"`);
  const unmet = (chosen.schema.required ?? []).some((key) => given[key] === undefined);
  if (unmet) return [...stray, rule];
  // The outer object already reports unknown fields. Preserve errors from narrower action fields too.
  const narrowed = Object.entries(chosen.schema.properties ?? {}).flatMap(([key, constraint]) =>
    key === 'action' || constraint === ANY || given[key] === undefined ? [] : issuesOf(constraint, given[key], at(path, key)));
  return [...stray, ...narrowed];
}

/** The alternative of the action `value` names, in an action tool's `oneOf`; none for any other rule. */
function actionAlternative(alternatives: readonly JsonSchema[], value: unknown): { action: string; schema: JsonSchema } | undefined {
  const action = (value as { readonly action?: unknown } | null)?.action;
  if (typeof action !== 'string') return undefined;
  const schema = alternatives.find((option) => option.properties?.action?.enum?.includes(action));
  return schema === undefined ? undefined : { action, schema };
}

/** Why a string breaks `schema`'s own bounds: its length, or its form. */
function stringIssues(schema: JsonSchema, value: string, field: string): string[] {
  if (schema.minLength !== undefined && value.length < schema.minLength) return [`${field}: expected at least ${schema.minLength} characters, got ${value.length}`];
  if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) return [`${field}: expected a lowercase UUID, got ${JSON.stringify(value)}`];
  return [];
}

/** Why a number breaks `schema`'s own bounds: its least and greatest value. */
function numberIssues(schema: JsonSchema, value: number, field: string): string[] {
  if (schema.minimum !== undefined && value < schema.minimum) return [`${field}: expected ${schema.minimum} or more, got ${value}`];
  if (schema.maximum !== undefined && value > schema.maximum) return [`${field}: expected ${schema.maximum} or less, got ${value}`];
  return [];
}

/** Why a scalar breaks `schema`'s own bounds; only strings and numbers have any. */
function scalarIssues(schema: JsonSchema, value: unknown, field: string): string[] {
  if (typeof value === 'string') return stringIssues(schema, value, field);
  return typeof value === 'number' ? numberIssues(schema, value, field) : [];
}

/** Every way `value` breaks `schema`, each naming its field: `questions: expected array, got string`. */
function issuesOf(schema: JsonSchema, value: unknown, path: string): string[] {
  const field = path === '' ? 'arguments' : path;
  const types = typesOf(schema);
  if (!types.some((type) => matchesType(type, value))) return [`${field}: expected ${types.join(' or ')}, got ${kindOf(value)}`];
  if (schema.enum && !schema.enum.includes(value as string | number)) {
    return [`${field}: expected one of ${schema.enum.join(', ')}, got ${JSON.stringify(value)}${typeof value === 'string' ? didYouMean(value, schema.enum.filter((option) => typeof option === 'string')) : ''}`];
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
