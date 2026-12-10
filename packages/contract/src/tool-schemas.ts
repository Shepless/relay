/**
 * Every MCP tool's JSON Schema, as `tools/list` publishes it to runners, and the one check of a call's arguments
 * against it: the schema a runner reads is the schema a call is held to, so the two never drift. A tool of several
 * actions takes the one it does as `action`, and every id as `<thing>Id`; pure reads are tools of their own, apart
 * from the tools that change things, so a runner may make read calls side by side.
 */
import { ABTEST_APPLY_TARGETS, ABTEST_MAX_SLICES, ABTEST_STEPS } from './abtest';
import { INTEGRATION_AREAS, INTEGRATION_KEYS } from './integrations';
import { LIFECYCLE_STATES } from './lifecycle';
import { ATTACHMENT_NOTE_MAX_CHARS } from './records';
import { EFFORTS, FAILURE_POLICIES, REVIEW_VERDICTS, SLICE_KINDS, SPEEDS, STEP_BRIEF_MAX_CHARS, STEP_OUTPUT_KINDS, STEP_TYPES, WORKFLOW_KINDS } from './pipeline';
import { TRIGGER_EVENT_KINDS, TRIGGER_RUNS_MAX } from './rpc/triggers';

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
/** A string that null clears. */
const strOrNull = (description: string): JsonSchema => ({ type: ['string', 'null'], description });
const int = (description: string, minimum?: number, maximum?: number): JsonSchema =>
  ({ type: 'integer', description, ...(minimum === undefined ? {} : { minimum }), ...(maximum === undefined ? {} : { maximum }) });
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

/** What one action of a tool does, the fields it must be given (`needs`) and those it may be (`takes`). */
interface Action {
  readonly does: string;
  readonly needs?: readonly string[];
  readonly takes?: readonly string[];
}

/** A tool of several actions: every field any of them uses, and each action by its name. */
interface ActionSet {
  readonly fields: Fields;
  readonly actions: Readonly<Record<string, Action>>;
}

/**
 * The input schema of `set`'s `allowed` actions: the `action` it is called with (each named with what it needs and
 * does), then only the fields those actions use; one `oneOf` alternative per action holds a call to that action's needs.
 */
function actionsSchema({ fields, actions }: ActionSet, allowed: readonly string[]): ObjectSchema {
  const chosen = allowed.map((name) => ({ name, does: actions[name]?.does ?? '', needs: actions[name]?.needs ?? [], takes: actions[name]?.takes ?? [] }));
  const used = new Set(chosen.flatMap(({ needs, takes }) => [...needs, ...takes]));
  const withNeeds = (needs: readonly string[]): string => (needs.length === 0 ? '' : ` with ${needs.join(', ')}`);
  const action = choice(allowed, `What to do. ${chosen.map(({ name, does, needs }) => `"${name}"${withNeeds(needs)}: ${does}`).join(' ')}`);
  const shown = Object.fromEntries(Object.entries(fields).filter(([name]) => used.has(name)));
  const oneOf = chosen.map(({ name, needs }): JsonSchema => ({
    type: 'object', description: `action "${name}"${withNeeds(needs)}`,
    properties: { action: choice([name], `The action ${name}.`) }, required: ['action', ...needs],
  }));
  return { ...obj({ action }, shown), oneOf };
}

const actionTool = (title: string, description: string, set: ActionSet): ToolSchema =>
  ({ title, description, inputSchema: actionsSchema(set, Object.keys(set.actions)) });

const sliceId = text('The slice id.');
const milestoneId = text('The milestone id.');
const runId = text('The run id.');
const dispatchId = text('The dispatch id.');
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
  brief: text(`A model step's playbook: instructions its task carries, at most ${STEP_BRIEF_MAX_CHARS} characters (omit when none).`),
  output: choice(STEP_OUTPUT_KINDS, 'What a model step leaves behind (omit for what its type implies): "verdict" on a review step only.'),
});
const workflow: JsonSchema = { description: 'The whole workflow saved, every step included.', ...obj({
  slug: text('The workflow\'s key: an existing slug changes it.'), title: text('The workflow\'s display name.'),
  kind: choice(WORKFLOW_KINDS, 'What the workflow is for.'), usesWorktree: bool('Whether it builds in its own git worktree.'),
  onFailure: choice(FAILURE_POLICIES, 'What happens when a step fails for good.'), steps: { ...list(workflowStep, 'Every step, in order.'), minItems: 1 },
}) };
/** How a subscription's tool is started: run without a shell, and refused shell syntax all the same. */
const launch: JsonSchema = { description: 'How its tool is started ("add" and "edit"): a custom ACP tool, or a binary already installed.', ...obj({
  command: text('The command run, without a shell.'),
}, {
  args: texts('Its arguments (default none).'),
  env: { type: 'object', description: 'Environment variables it is started with, each a string (default none).' },
}) };

/** The project's own settings, then the host's: the names `project` `set_setting` takes. */
const PROJECT_SETTINGS = [
  'check_command', 'release_by_itself', 'merge_pull_requests', 'lead_runner', 'lead_model', 'lead_effort', 'worker_retention_days',
  'inline_payload_max_bytes', 'theme', 'highlight', 'notify', 'spillWatermarkPercent', 'leadDefault', 'governorReservedCores',
  'governorTestSlots', 'governorCoresPerTest', 'updateConnectionId', 'notifyEvents.questions', 'notifyEvents.failures', 'notifyEvents.usageLimit',
  'notifyEvents.releaseReady', 'notifyEvents.milestoneReleased', 'notifyEvents.sliceCompleted', 'notifyEvents.updateAvailable',
  'notifyEvents.previewFailed', 'notifyEvents.leadReplied',
];
/** What `project` `setup` does to the project's set-up items. */
/** The record attached or detached, and what to take from it: the same two fields on the `milestone` and `slice` tools. */
const recordPath = text('The saved record ("attach", "detach"): "designs/x.html", "reports/x.md" or "qa/x.png", as artifact answers it.');
const ATTACH_NOTE = `what to take from the record ("attach"; at most ${ATTACHMENT_NOTE_MAX_CHARS} characters)`;
const ATTACHED = 'a saved record (mock-up, report or Visual QA screenshot), or replace the note of one attached already';
const DETACH = { does: 'Detach a record; its file need not exist any more.' } as const;

const SETUP_ACTS = ['list', 'fix', 'note', 'not_now', 'hide', 'forget'];

/** The `slice` tool's description carries the canonical plan template, so a plan is written right the first time. */
const SLICE_DESCRIPTION = [
  'Plan the roadmap\'s slices: save one (add it to a milestone, or change a planned one by sliceId), ask the owner to remove one, move one, '
    + 'or attach a saved record to one (or detach it) for its builders and reviewers to work from. '
    + 'Plan format (use "- [ ] " checkboxes, not plain bullets or numbers):',
  '## Outcome',
  '<what changes and why>',
  'Simpler because: <what this removes, reuses or replaces>',
  '## Acceptance',
  '- [ ] <check> (proof: tests | id: short-id)',
  '## Tasks',
  '- [ ] <task>',
].join('\n');

/**
 * Every tool of several actions, by its name. An action a role is not given is left out of the schema that role is
 * shown (`roleSchema` in tools.ts), with the fields only it uses.
 */
const ACTION_SETS = {
  roadmap: {
    fields: {
      milestoneId: text('The milestone: only it ("status"), or the one read in full ("milestone").'), sliceId: text('The slice read in full ("slice").'),
      state: choice(LIFECYCLE_STATES, 'Only slices in this state ("status").'), includeShipped: bool('Also the milestones already released ("status").'),
      includeArchived: bool('Also the archived milestones, after the rest ("status").'),
    },
    actions: {
      status: { does: 'Every unreleased milestone and its slices, each with where it stands and its outcome line.', takes: ['milestoneId', 'state', 'includeShipped', 'includeArchived'] },
      slice: { does: 'One slice in full: its plan and where it stands.', needs: ['sliceId'] },
      milestone: { does: 'One milestone in full: its code, purpose, status, slices and decisions.', needs: ['milestoneId'] },
    },
  },
  milestone: {
    fields: {
      milestoneId, title: text('The milestone\'s title ("save").'), purpose: str('What the milestone is for, as the roadmap shows it ("save").'),
      sentence: text('The decision, in one sentence ("decision").'), reason: text('Why it was decided ("decision").'),
      decision: choice(['go', 'notYet', 'dismiss'], 'The release decision (default "go"): "go" asks the owner; "notYet" and "dismiss" run at once.'),
      note: str(`Why the release is put off ("release" with "notYet" only), or ${ATTACH_NOTE}.`),
      path: recordPath,
    },
    actions: {
      save: { does: 'Add a milestone, or change one by milestoneId.', needs: ['title'], takes: ['milestoneId', 'purpose'] },
      remove: { does: 'Ask the owner to remove a milestone and its planned slices.', needs: ['milestoneId'] },
      archive: { does: 'Archive a milestone with no work in flight: it leaves the roadmap but keeps its history.', needs: ['milestoneId'] },
      unarchive: { does: 'Bring an archived milestone back onto the roadmap.', needs: ['milestoneId'] },
      decision: { does: 'Record a decision on a milestone.', needs: ['milestoneId', 'sentence', 'reason'] },
      release: { does: 'Ask the owner to release a milestone, or put its release off or dismiss it.', needs: ['milestoneId'], takes: ['decision', 'note'] },
      attach: { does: `Attach to a milestone ${ATTACHED}: every slice of it works from it.`, needs: ['milestoneId', 'path'], takes: ['note'] },
      detach: { ...DETACH, needs: ['milestoneId', 'path'] },
    },
  },
  slice: {
    fields: {
      sliceId: text('The slice: the one changed ("save"; none adds one), removed, moved, or attached to.'), title: text('The slice\'s title.'), plan: text('The plan, in Markdown.'),
      kind: choice(SLICE_KINDS, 'What kind of change the slice is.'),
      milestoneId: text('The milestone a new slice belongs to ("save"), or the one it moves to ("move").'),
      workflowSlug: strOrNull('The workflow the slice is built with, when not the one its kind names; null or "" for that one.'),
      deps: texts('The slice ids that must be merged before this one is built.'),
      afterSliceId: text('The slice it goes after ("move"); none puts it first.'),
      path: recordPath, note: str(`The note: ${ATTACH_NOTE}.`),
    },
    actions: {
      save: { does: 'Add a slice, or change a planned one.', needs: ['title', 'plan'], takes: ['sliceId', 'kind', 'milestoneId', 'workflowSlug', 'deps'] },
      remove: { does: 'Ask the owner to remove a planned slice never run.', needs: ['sliceId'] },
      move: { does: 'Move a planned slice to another milestone.', needs: ['sliceId', 'milestoneId'], takes: ['afterSliceId'] },
      attach: { does: `Attach to a slice ${ATTACHED}; its own note wins over its milestone's.`, needs: ['sliceId', 'path'], takes: ['note'] },
      detach: { ...DETACH, needs: ['sliceId', 'path'] },
    },
  },
  slice_run: {
    fields: {
      sliceId: text('The slice.'), milestoneId: text('The milestone.'),
      whenReady: bool('With sliceId: queue it to start once what it depends on is merged. With neither id: build every ready slice of the project.'),
      reason: text('Why it goes back ("put_back").'),
      decision: choice(['switch', 'allow', 'approve', 'request_changes'],
        '"switch" tries another model; "allow" lets one slice carry on past its failure; "approve" or "request_changes" answers one slice\'s gate.'),
      note: str('The note sent with a gate\'s answer ("approve" or "request_changes").'),
    },
    actions: {
      build: { does: 'Start building a slice (sliceId) or a milestone\'s ready slices (milestoneId); with neither, whenReady: true queues every ready slice.', takes: ['sliceId', 'milestoneId', 'whenReady'] },
      retry: { does: 'Try a failed slice or milestone again: exactly one of sliceId or milestoneId.', takes: ['sliceId', 'milestoneId'] },
      put_back: { does: 'Put a slice being built back to Planned.', needs: ['sliceId', 'reason'] },
      stop: { does: 'Stop a slice being built, or take a queued one out of the queue.', needs: ['sliceId'] },
      revert: { does: 'Revert a merged slice: adds the slice that reverts it.', needs: ['sliceId'] },
      settle: { does: 'Ask the owner to settle a failure, or a slice waiting at a gate: exactly one of sliceId or milestoneId.', needs: ['decision'], takes: ['sliceId', 'milestoneId', 'note'] },
    },
  },
  artifact: {
    fields: {
      path: text('The file, from the project\'s top folder; "path:line" opens it at that line.'), title: text('The report\'s or mock-up\'s title.'),
      markdown: text('The report, in Markdown.'), html: text('The mock-up, as one HTML page.'),
      target: text('What to check ("visual_qa"): a saved design ("designs/x.html", as "save_design" answers), a project .html file from the project\'s top folder, or a loopback http(s) URL such as "http://127.0.0.1:4173/".'),
      viewports: list(choice(['desktop', 'mobile'], 'One capture size: "desktop" is 1280x800, "mobile" 390x844.'), 'The sizes to capture ("visual_qa"); none is both.'),
      tints: list({ type: 'string', description: 'One tint value, 1-32 letters, digits, "-" or "_".' }, 'Tint values to cycle through, each captured at every size ("visual_qa"); at most 12 captures in all.'),
      tintAttr: choice(['data-tint', 'data-theme'], 'The <html> attribute each tint is set on ("visual_qa"); none is "data-tint".'),
      fullPage: bool('Capture the whole page, not just the first screen ("visual_qa").'),
      waitForSelector: text('A CSS selector to wait for (up to 10 s) before checking the page ("visual_qa").'),
    },
    actions: {
      show_file: { does: 'Show the owner a file, as a line in your reply that opens it; a saved report, mock-up or Visual QA screenshot ("reports/x.md", "designs/x.html", "qa/x.png") opens as its own card.', needs: ['path'], takes: ['title'] },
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
      chatIds: { ...texts('Chat ids, or the session ids of running workers ("read", "steer", "stop").'), minItems: 1 },
      chatId: text('The chat ("rename").'), title: text('The chat\'s new title ("rename").'),
      text: text('What to send or steer with.'), question: str('Only this question of the chat\'s needs ("dismiss_need"); none dismisses all.'),
      includeArchived: bool('Also the archived chats ("list").'),
    },
    actions: {
      list: { does: 'Every chat not marked done.', takes: ['includeArchived'] },
      read: { does: 'Each chat\'s latest messages.', needs: ['chatIds'] },
      send: { does: 'Post a new message to each chat, as the owner\'s message box does.', needs: ['chatIds', 'text'] },
      steer: { does: 'Redirect each chat\'s or running worker\'s turn in flight.', needs: ['chatIds', 'text'] },
      stop: { does: 'Stop each chat\'s or running worker\'s turn.', needs: ['chatIds'] },
      dismiss_need: { does: 'Dismiss what each chat needs from the owner.', needs: ['chatIds'], takes: ['question'] },
      rename: { does: 'Give a chat a new title.', needs: ['chatId', 'title'] },
      archive: { does: 'Archive each chat (never the Lead chat nor one replying): it leaves the chat list but keeps its history.', needs: ['chatIds'] },
      unarchive: { does: 'Bring each archived chat back onto the chat list.', needs: ['chatIds'] },
      delete: { does: 'Ask the owner to delete each chat permanently, with all it holds (never the Lead chat, a worker\'s, nor one replying).', needs: ['chatIds'] },
    },
  },
  workers: {
    fields: {
      objective: text('What the run is to achieve.'), specPath: str('A file holding the run\'s fuller spec, from the project\'s top folder.'),
      runId, title: text('The task\'s title.'), spec: text('Everything the agent needs to do the task.'),
      role: choice(['build', 'check', 'review', 'other'], 'What kind of task it is.'), dependsOn: texts('Ids of tasks that must be completed first.'),
      taskId: text('The task to give.'), agent: text('The agent\'s name or role (any case).'),
      worktree: choice(['run', 'current', 'new'], 'Where it works: the run\'s worktree, the current folder, or a new worktree (default: run, or current for a look-only task).'),
      sessionId: str('For a follow-up: the session of a worker that knows the work.'), dispatchId,
      outcome: choice(['completed', 'failed'], 'How the run ended.'), summary: str('What the run did, in a few lines.'),
    },
    actions: {
      create_run: { does: 'Start a run you will coordinate by giving tasks to other agents.', needs: ['objective'], takes: ['specPath'] },
      create_task: { does: 'Add a self-contained task to your run.', needs: ['runId', 'title', 'spec'], takes: ['role', 'dependsOn'] },
      start: { does: 'Give a ready task to an agent; its report arrives later as a message.', needs: ['taskId', 'agent'], takes: ['worktree', 'sessionId'] },
      stop: { does: 'Stop a worker of yours.', needs: ['dispatchId'] },
      finish_run: { does: 'Record your run as finished.', needs: ['runId', 'outcome'], takes: ['summary'] },
    },
  },
  mail: {
    fields: {
      to: text('A worker\'s dispatch id, or "coordinator".'), subject: text('The message\'s subject.'), body: text('The message, or the answer.'),
      messageId: text('The message answered.'),
    },
    actions: {
      send: { does: 'Send a message to a worker of yours (by dispatch id) or to "coordinator".', needs: ['to', 'subject', 'body'] },
      reply: { does: 'Answer a message you received.', needs: ['messageId', 'body'] },
    },
  },
  knowledge_read: {
    fields: {
      pack: text('The knowledge pack.'), file: str('One file of the pack, e.g. "pack.md"; none reads the whole pack.'),
      deep: bool('Also list each pack\'s files.'), check: bool('Also list what changed under each pack.'),
      refresh: str('Plan a refresh of "all" packs, or of one pack.'),
    },
    actions: {
      pack: { does: 'Read a knowledge pack, or one file of it.', needs: ['pack'], takes: ['file'] },
      status: { does: 'Every knowledge pack and how it stands, with the proposals waiting for the owner.', takes: ['deep', 'check', 'refresh'] },
    },
  },
  knowledge: {
    fields: {
      pack: text('The knowledge pack ("save_pack": none names a new one by its title).'),
      note: str('The note, added as the last line of the pack\'s notes ("propose").'), file: str('The pack file, e.g. "pack.md".'),
      summary: str('What the proposed file is, in one line ("propose").'), content: str('The file\'s whole text.'),
      title: str('The pack\'s display title.'), description: str('What it covers, in one line.'), covers: texts('Path globs it applies to.'),
      everyone: bool('Whether every agent reads it.'), reviewEvery: str('How often it is reviewed, e.g. "30d".'),
      minEffort: choice(['none', 'low', 'medium', 'high'], 'The least effort it is read at.'), reviewers: texts('The agents that review it.'),
      packs: { ...texts('The packs removed.'), minItems: 1 },
    },
    actions: {
      propose: { does: 'Propose a note for a pack\'s notes (note), or a whole pack file (file, summary and content), for the owner to accept.', needs: ['pack'], takes: ['note', 'file', 'summary', 'content'] },
      save_pack: {
        does: 'Add a knowledge pack, or change one; with file and content, write one Markdown file of an existing pack (pack.md must keep a head that reads).',
        takes: ['pack', 'title', 'description', 'covers', 'everyone', 'reviewEvery', 'minEffort', 'reviewers', 'file', 'content'],
      },
      remove_packs: { does: 'Ask the owner to remove knowledge packs.', needs: ['packs'] },
    },
  },
  preview_read: {
    fields: {
      includeTargets: bool('Also the branches and worktrees it can show (default true).'), service: str('Only this service.'),
      lines: int('At most this many log lines.', 1), path: str('The page\'s path, e.g. "/settings"; none takes the home page.'),
    },
    actions: {
      status: { does: 'Whether the running product (the preview) runs, where, and its services.', takes: ['includeTargets', 'service'] },
      logs: { does: 'The product\'s log lines.', takes: ['service', 'lines'] },
      snapshot: { does: 'A snapshot of one of its pages.', takes: ['path'] },
    },
  },
  preview: {
    fields: {
      target: str('The branch or folder to start or restart; none keeps the current one.'), service: text('The service.'), command: text('The command.'),
      backupId: text('The backup "backup" answered.'),
    },
    actions: {
      start: { does: 'Start the product.', takes: ['target'] }, restart: { does: 'Restart the product.', takes: ['target'] },
      stop: { does: 'Stop the product.' }, refresh: { does: 'Bring the running product up to date.' },
      pin: { does: 'Keep it running however long it is idle.' }, unpin: { does: 'Let it stop when idle.' },
      restart_service: { does: 'Restart one service.', needs: ['service'] },
      exec: { does: 'Run a command in a service.', needs: ['service', 'command'] },
      backup: { does: 'Back up the product\'s data now, with its run recipe\'s backup command; answers the backup\'s id.' },
      restore: { does: 'Ask the owner to restore the product\'s data from a backup.', needs: ['backupId'] },
    },
  },
  recipe: {
    fields: {
      start: str('The command that starts it.'), stop: str('The command that stops it.'), url: str('Where it is reached once running.'),
      content: texts('Paths of content it serves.'), backup: str('The command that backs up its data.'), restore: str('The command that restores a backup.'),
      prove: bool('Start it now to prove the recipe works.'),
      install: texts('Commands that install its dependencies.'), test: str('The command that tests it: the project check.'),
      link: texts('Paths linked into each worktree.'), copy: texts('Paths copied into each worktree.'),
      ports: list(obj({ name: text('What listens on it.'), port: int('The port number.', 1) }), 'Ports it listens on.'), data: texts('Paths holding its data.'),
      how: choice(['found', 'tag', 'command', 'registry', 'none'], 'How it is released: "found" saves what the repository suggests.'),
      command: str('The release command ("command").'), registry: str('The image registry ("registry").'), image: str('The image name ("registry").'),
      dockerfile: str('The Dockerfile, from the project\'s top folder.'), context: str('The docker build context, a folder in the repository.'),
    },
    actions: {
      run: { does: 'Save how the product is run.', takes: ['start', 'stop', 'url', 'content', 'backup', 'restore', 'prove'] },
      build: { does: 'Save how the product is built.', takes: ['install', 'test', 'link', 'copy', 'ports', 'data'] },
      release: { does: 'Save how the project is released.', needs: ['how'], takes: ['command', 'registry', 'image', 'dockerfile', 'context'] },
    },
  },
  project: {
    fields: {
      setting: choice(PROJECT_SETTINGS, 'The setting changed.'),
      value: str('The new value, as text ("set_setting": on/off for switches, a whole number for counts, "auto" or "none" to clear, JSON for leadDefault, '
        + 'a registry connection id or "none" for updateConnectionId), '
        + 'or the fix\'s value or the note ("setup").'),
      setup: choice(SETUP_ACTS, 'What to do to the set-up items: list them, or act on one.'), setupItemId: str('The set-up item acted on.'),
      scope: choice(['project', 'app'], 'This project\'s rules, or every project\'s.'), content: str('The rules\' whole new text.'), note: str('One rule added as the last line.'),
      work: choice(['later', 'merge', 'discard'], 'What happens to unmerged work.'), data: choice(['keep', 'delete'], 'Whether its files are kept.'),
    },
    actions: {
      set_setting: { does: 'Set one of the project\'s or the host\'s settings.', needs: ['setting', 'value'] },
      setup: { does: 'The project\'s set-up items: list them (the check item carries the command the repository suggests as detected; the release item its recipe source and any problem), or act on one.', needs: ['setup'], takes: ['setupItemId', 'value'] },
      house_rules: { does: 'Read the house rules, or change them with content or note.', needs: ['scope'], takes: ['content', 'note'] },
      remove: { does: 'Ask the owner to remove the project.', needs: ['work', 'data'] },
    },
  },
  agent: {
    fields: {
      name: text('The agent\'s name.'), new: bool('Add a new agent rather than change one.'),
      renameTo: str('A new name for a custom agent; built-in agents keep theirs.'), role: str('The slug workflow steps find this agent by.'),
      instructions: str('Its whole instructions (needed for a new agent).'),
      names: { ...texts('The agents removed.'), minItems: 1 },
    },
    actions: {
      save: { does: 'Add an agent (new: true), or change one.', needs: ['name'], takes: ['new', 'renameTo', 'role', 'instructions'] },
      remove: { does: 'Ask the owner to remove custom agents.', needs: ['names'] },
      reset: { does: 'Ask the owner to reset a built-in agent to its default.', needs: ['name'] },
    },
  },
  workflow: {
    fields: {
      workflow, slug: text('The workflow.'), projectScoped: bool('This project\'s override, not the host\'s own workflow.'),
      objective: text('What the run works on: the question, task or topic each of its steps is given.'), runId,
      stepName: choice(ABTEST_STEPS, 'The delivery step replayed: "build" rebuilds each slice from the commit it started at; "review" reviews what it landed.'),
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
      reset: { does: 'Reset a built-in workflow to its default.', needs: ['slug'] },
      remove: { does: 'Ask the owner to remove a custom workflow, or this project\'s override of one.', needs: ['slug'], takes: ['projectScoped'] },
      run: {
        does: 'Run a thinking workflow (a playbook) once on an objective: its steps run in order, each handed what the ones before left; you are mailed its outcome.',
        needs: ['slug', 'objective'],
      },
      stop: { does: 'Stop a playbook run or an A/B test.', needs: ['runId'] },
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
      providerKey: str('The runner it is a subscription of.'), launch, force: bool('Even when the last reading or probe is fresh.'),
      targetVersion: str('The version to update to; none takes the latest.'), methodId: str('The sign-in method.'),
    },
    actions: {
      add: { does: 'Add a subscription.', needs: ['label', 'providerKey'], takes: ['subscriptionId', 'launch'] },
      edit: { does: 'Change a subscription.', needs: ['subscriptionId'], takes: ['label', 'providerKey', 'launch'] },
      remove: { does: 'Remove a subscription.', needs: ['subscriptionId'] },
      refresh_usage: { does: 'Refresh its usage.', takes: ['subscriptionId', 'force'] },
      check_updates: { does: 'Check its tool for updates.', takes: ['subscriptionId'] },
      update: { does: 'Update its tool.', needs: ['subscriptionId'], takes: ['targetVersion'] },
      carry_on: { does: 'Carry on with the version it has.', takes: ['subscriptionId'] },
      sign_in: { does: 'Sign in to it.', needs: ['subscriptionId'], takes: ['methodId'] },
      probe: { does: 'Ask its tool (or every one\'s) which models it offers now.', takes: ['subscriptionId', 'force'] },
    },
  },
  integration: {
    fields: {
      connectionId: text('The connection, as integration list answers it.'), label: text('Its display name.'),
      registry: text('The registry\'s host[:port], e.g. docker.io or ghcr.io.'), username: text('The user it signs in as.'),
      scheme: choice(['auto', 'https', 'http'], 'How the registry is reached (default auto: HTTPS, plain HTTP only for a local registry).'),
      image: text('An image repository: the one to check push access to ("test") or to publish to ("bind"), e.g. acme/app.'),
      area: choice(INTEGRATION_AREAS, 'What an integration serves in this project.'),
      integrationKey: choice(INTEGRATION_KEYS, 'The integration that serves it, as integration list answers it.'),
      mode: choice(['none', 'tag', 'command'], 'How Relay itself releases ("relay" deployment): nothing, a git tag, or a shell command.'),
      command: text('The shell command that releases ("relay" deployment, mode "command").'),
      dockerfile: text('The Dockerfile, a file inside the repository (deployment through a registry).'),
      context: text('The docker build context, a folder inside the repository (deployment through a registry).'),
    },
    actions: {
      list: { does: 'List the integrations Relay knows and the host\'s connections to them (never a secret).' },
      add: {
        does: 'Add a Docker / OCI registry connection without its access token: the owner enters the token in System → Integrations.',
        needs: ['label', 'registry', 'username'], takes: ['scheme'],
      },
      edit: { does: 'Change a connection\'s name or registry settings; its token is left as it is.', needs: ['connectionId'], takes: ['label', 'registry', 'username', 'scheme'] },
      remove: { does: 'Ask the owner to remove a connection.', needs: ['connectionId'] },
      test: { does: 'Sign in to a saved connection\'s registry, checking push access to image when given.', needs: ['connectionId'], takes: ['image'] },
      bindings: { does: 'Read which integration serves each Area (work, deployment, preview, events) of this project, and how the deployment publishes.' },
      bind: {
        does: 'Bind an Area of this project to an integration. A deployment through "docker-registry" needs its connectionId; through a registry it needs registry and image.',
        needs: ['area', 'integrationKey'], takes: ['connectionId', 'mode', 'command', 'registry', 'image', 'dockerfile', 'context'],
      },
      unbind: { does: 'Drop an Area\'s saved binding: it goes back to the default, and a deployment to what the repository suggests.', needs: ['area'] },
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
} satisfies Readonly<Record<string, ActionSet>>;

type ActionTool = keyof typeof ACTION_SETS;

/** Each tool's schema, by name: the registry in `tools.ts` is keyed by exactly these names. */
export const TOOL_SCHEMAS = {
  // The roadmap as a plan, and slices in execution
  roadmap: actionTool('Roadmap', 'Read the roadmap: where it stands, or one slice or milestone in full.', ACTION_SETS.roadmap),
  milestone: actionTool('Milestone', 'Plan the roadmap\'s milestones: save one, record a decision, archive or unarchive one, ask to remove or release one, attach or detach a saved record.', ACTION_SETS.milestone),
  slice: actionTool('Slice', SLICE_DESCRIPTION, ACTION_SETS.slice),
  slice_run: actionTool('Run slice', 'Build slices, and act on those being built: retry, put back, stop, revert or settle.', ACTION_SETS.slice_run),
  tests_run: tool('Run tests', 'Run the project\'s tests on a slice, a milestone or the project as it is; their outputs together are clipped to 16,000 characters (each check run keeps its whole output).', {}, {
    sliceId, milestoneId,
    wait: bool('Wait for the checks to end (default true); false answers at once with a jobId, for a long check.'),
    jobId: str('A job started with wait false: read whether it still runs, or its results.'),
  }),
  // An agent's own: questions, artifacts, chats and mail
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
  artifact: actionTool('Artifact', 'Show the owner a file, or keep a report or a mock-up in Relay\'s records; each shows on your turn\'s card.', ACTION_SETS.artifact),
  chat_history: tool('Chat history', 'Read back this chat: a page of its latest messages (and `more.before` to page back; a page can begin mid-exchange, and `limit` counts items, so a few very large messages can still make a long page), or the newest matching words.', {}, {
    query: str('Words to search for; none reads the latest.'), limit: int('At most this many, 1 to 200 (default 50).', 1),
    before: int('Only messages before this ordinal: the `more.before` of the page read last, or just past a match\'s ordinal. Not with query.'),
  }),
  chat: actionTool('Chats', 'List the project\'s chats, read, send to or stop them, steer chats and running workers, dismiss what a chat needs, rename, archive or unarchive chats, or ask to delete them.', ACTION_SETS.chat),
  inbox: tool('Inbox', 'Your messages: the unread ones (oldest first, then marked read), by default. When `more` is `{ repeat: true }`, call again for the next unread ones; with includeRead, `more.before` pages back.', {}, {
    includeRead: bool('Also read messages already read (newest first).'), limit: int('At most this many, 1 to 200 (default 50).', 1),
    before: int('Only messages with a lower id; for includeRead only: the `more.before` of the page read last.'),
    markRead: bool('Mark the unread ones read (default true).'),
  }),
  mail: actionTool('Mail', 'Send a message to a worker of yours or your coordinator, or answer one you received.', ACTION_SETS.mail),
  // Coordination: runs, tasks and workers
  worker_read: tool('Read worker', 'Read any step dispatch of this project, read-only: a worker\'s, or a pipeline slice or release step (its route, outcome, findings, transcript most recent last, and newest check runs).', { dispatchId }, {
    limit: int('At most this many transcript items, 1 to 200 (default 50).', 1), before: int('Only items before this ordinal: the `more.before` of the page read last.', 0),
  }),
  workers: actionTool('Workers', 'Coordinate a run of your own: create it and its tasks, start and stop workers on them, and finish it.', ACTION_SETS.workers),
  // Knowledge
  knowledge_read: actionTool('Read knowledge', 'Read a knowledge pack, or how every pack stands.', ACTION_SETS.knowledge_read),
  knowledge: actionTool('Knowledge', 'Propose a lasting learning to a knowledge pack, or add, write and remove packs.', ACTION_SETS.knowledge),
  // The running product
  preview_read: actionTool('Read preview', 'Look at the running product: its status, its log, or a snapshot of a page.', ACTION_SETS.preview_read),
  preview: actionTool('Preview', 'Start, stop, restart, refresh or pin the running product, restart or run a command in one of its services, or back up and restore its data.', ACTION_SETS.preview),
  recipe: actionTool('Recipe', 'Save how the product is run or built, or how the project is released.', ACTION_SETS.recipe),
  // Settings, set-up and the host's AI tools
  project: actionTool('Project', 'The project\'s settings, set-up items and house rules, and asking the owner to remove it.', ACTION_SETS.project),
  ai_tools: tool('AI tools', 'The host\'s AI tools (subscriptions) and its workflows; its agents, the presets and registry agents a subscription can be added '
    + 'from, and the host\'s live settings (theme, Lead default, spill watermark, resource governor cores and test slots), only when asked.', {}, {
    include: list(choice(['subscriptions', 'workflows', 'agents', 'presets', 'registry', 'settings'], 'One part.'), 'What to list (default: subscriptions and workflows).'),
    agentName: str('One agent to read in full.'),
  }),
  agent: actionTool('Agent', 'Add or change an agent, or ask the owner to remove custom agents or reset a built-in one.', ACTION_SETS.agent),
  workflow: actionTool('Workflow', 'Save or reset a workflow, ask the owner to remove one, run or stop a playbook (a thinking workflow run once), A/B test a challenger model on a delivery step, or manage the triggers that run a playbook on an event or a schedule.', ACTION_SETS.workflow),
  subscription: actionTool('Subscription', 'Add, edit, remove, update, sign in to or probe a subscription, or refresh its usage.', ACTION_SETS.subscription),
  integration: actionTool('Integration', 'List the host\'s integrations and connections, add, edit or test a registry connection, or ask the owner to remove one; read, bind or unbind which integration serves each Area of this project. Access tokens are the owner\'s alone, entered in System → Integrations.', ACTION_SETS.integration),
  command_run: tool('Run command', 'Ask the owner to run a command.', { command: text('The command.'), summary: text('What it does and why, for the owner.') }, {
    cwd: str('The folder it runs in, from the project\'s top folder.'),
  }),
  // Git, health and efficiency
  git_status: tool('Git status', 'What git holds, for the project or one slice.', {}, { sliceId: text('Only this slice\'s worktree.') }),
  git_tidy: actionTool('Tidy git', 'Tidy git: drop a stash, remove a copy, or commit first.', ACTION_SETS.git_tidy),
  relay_health: tool('Relay health', 'What Relay noticed going wrong with itself.', {}, { dismiss: bool('Dismiss what it shows now.') }),
  efficiency_report: tool('Efficiency report', 'What the steps cost, ranked by model, how each check command ran by phase, where the money and time went, how dispatches failed and were judged, each model\'s cache use, the newest releases, and suggestions for spending less; the last 30 days by default. With `releaseId`, that release\'s slices instead; with `sliceId`, that slice\'s step waterfall.', {}, {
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
  // A worker's own: its report, verdict, ticks and questions (the task and dispatch are known from its session: it never names them)
  verdict: tool('Give verdict', 'Give your one verdict on the review step you were given.', { verdict: choice(REVIEW_VERDICTS, 'Your verdict on the work.') }, {
    summary: str('Your review in a few lines.'), findings,
    checks: list(obj({ checkId: text('The acceptance check\'s id, as the plan gives it.'), met: bool('Whether the work meets it.') }, {
      reason: str('Why it is met or not.'),
    }), 'Your ruling on each of the slice\'s acceptance checks, with why.'),
  }),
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
  return [`${field}: expected exactly one of ${schema.oneOf.map(alternative).join(' | ')}, got ${fits === 0 ? 'none' : fits}`];
}

/** Why a scalar breaks `schema`'s own bounds: a string's length, a number's least and greatest value. */
function scalarIssues(schema: JsonSchema, value: unknown, field: string): string[] {
  if (typeof value === 'string' && schema.minLength !== undefined && value.length < schema.minLength) {
    return [`${field}: expected at least ${schema.minLength} characters, got ${value.length}`];
  }
  if (typeof value === 'number' && schema.minimum !== undefined && value < schema.minimum) return [`${field}: expected ${schema.minimum} or more, got ${value}`];
  if (typeof value === 'number' && schema.maximum !== undefined && value > schema.maximum) return [`${field}: expected ${schema.maximum} or less, got ${value}`];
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
