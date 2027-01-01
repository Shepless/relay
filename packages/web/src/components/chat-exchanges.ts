import { PLAYBOOK_FAILURE_CAUSES, type PlaybookFailureCause, type TriggerId, AUDIT_REASONS, type AuditProgress, isId, recordTitleOf, type AbTestCard, type AbTestTrial, type RpcOutput, type RunId, type SessionId } from '@relay-v3/contract';

/** One structured item of a chat, as `chat.transcript` and the `chat` stream give it. */
export type ChatItem = NonNullable<RpcOutput<'chat.transcript'>['items']>[number];
/** Text the `chat` stream adds to a message or reasoning item it already sent. */
type TextAppend = NonNullable<RpcOutput<'chat.transcript'>['appends']>[number];
/** One turn's model, effort, state and telemetry, sent once per turn beside its items. */
export type TurnMeta = NonNullable<RpcOutput<'chat.transcript'>['turnMeta']>[number];
type Of<K extends ChatItem['kind']> = Extract<ChatItem, { kind: K }>;

export type WorkItem = Of<'reasoning'> | Of<'tool_call'> | Of<'edits'>;
export type QuestionItem = Of<'question'>;
export type ActivityItem = Of<'notice'> | Of<'user_message'>;
/** A switch to another AI tool or model, or a compaction. */
export type ModelSwitchItem = Of<'model_switch'>;
/** The milestones and slices one Lead turn saved or removed. */
export type RoadmapItem = Of<'roadmap_changes'>;
/** The brief a fresh Lead chat opens with. */
export type HandoverItem = Of<'lead_handover'>;

/** What one exchange shows below its prompt, in the order it happened. */
export type ExchangeEntry =
  /** A run of thinking, tool calls and edits, folded into one collapsible block. */
  | { readonly type: 'work'; readonly key: number; readonly items: readonly WorkItem[] }
  | { readonly type: 'answer'; readonly key: number; readonly item: Of<'assistant_message'> }
  /** A quiet divider: a notice, or a message Relay itself sent into the chat. */
  | { readonly type: 'activity'; readonly key: number; readonly item: ActivityItem }
  /** The chat moved to another AI tool or model, or was compacted: a timeline divider in place. */
  | { readonly type: 'switch'; readonly key: number; readonly item: ModelSwitchItem }
  /**
   * A release approval Lead's tool posted: one live card of that release, never a wizard question. `releaseRef` is the
   * release's id, or its milestone's on a card put up earlier; both are UUIDs, so only the `releases` view tells them apart.
   */
  | { readonly type: 'release'; readonly key: number; readonly item: QuestionItem; readonly releaseRef: string }
  /** Questions asked together, answered in one wizard. */
  | { readonly type: 'questions'; readonly key: number; readonly items: readonly QuestionItem[] }
  /** What one turn showed or kept (files, reports, designs, proposals), gathered into one card where the first came. */
  | { readonly type: 'artifacts'; readonly key: number; readonly items: readonly NoticeItem[]; readonly artifacts: readonly TurnArtifact[] }
  /** Every roadmap change of one turn, gathered into one live card where the turn's first came. */
  | { readonly type: 'roadmap'; readonly key: number; readonly items: readonly RoadmapItem[] }
  /** A playbook run's one card, rewritten in place as its steps go. */
  | { readonly type: 'playbook'; readonly key: number; readonly item: NoticeItem; readonly run: PlaybookRun }
  /** An A/B test's one scorecard, rewritten in place as its trials finish. */
  | { readonly type: 'abtest'; readonly key: number; readonly item: NoticeItem; readonly run: AbTestCard }
  /** A background Architecture review's one card, rewritten in place as it goes. */
  | { readonly type: 'archreview'; readonly key: number; readonly item: NoticeItem; readonly review: ArchitectureReview };

type NoticeItem = Of<'notice'>;

/**
 * What a turn showed or kept, as the engine's `turn_artifact` notice carries it (JSON): a file shown at its line, a
 * Living Doc, report, design, Visual QA screenshot or upload kept in the records folder, a Prototype Lead launched, or a
 * knowledge proposal waiting for the owner.
 */
export type TurnArtifact =
  | { readonly type: 'file'; readonly path: string; readonly line: number | null }
  | { readonly type: RecordType; readonly title: string; readonly path: string }
  | { readonly type: 'prototype'; readonly sessionId: SessionId; readonly title: string; readonly branch: string }
  /** `answered`: how the owner answered it, as its notice's state says (kept on the server); null while it waits. */
  | { readonly type: 'proposal'; readonly id: string; readonly pack: string; readonly file: string; readonly summary: string; readonly answered: ProposalAnswer | null };

type RecordType = 'doc' | 'report' | 'design' | 'screenshot' | 'upload';
type RecordArtifact = Extract<TurnArtifact, { type: RecordType }>;
const RECORD_TYPES: ReadonlySet<unknown> = new Set<RecordType>(['doc', 'report', 'design', 'screenshot', 'upload']);
type PlaybookStepStatus = 'pending' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'stopped';

/** One step of a playbook run as its card shows it (engine `PlaybookCard.steps`). */
export interface PlaybookStep {
  readonly name: string;
  readonly type: string;
  readonly status: PlaybookStepStatus;
  /** The docs, reports, designs, screenshots and uploads it kept. */
  readonly artifacts: readonly RecordArtifact[];
  /** The session its latest model attempt ran in; null before one starts, for a `command` step, and on older cards. */
  readonly sessionId: SessionId | null;
  /** The runner of that attempt; absent on older cards. */
  readonly runner?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly startedAt: number | null;
  readonly endedAt: number | null;
  /** What the owner said as they approved this gate step, when they said anything. */
  readonly gateNote?: string;
  /** Every model lane of a step that ran several side by side, in lane order; absent on single-model steps and older cards. */
  readonly lanes?: readonly PlaybookLane[];
}

/** One model's lane of a parallel playbook step: its own session, so its own transcript. */
export interface PlaybookLane {
  readonly lane: number;
  readonly state: 'running' | 'succeeded' | 'failed' | 'interrupted' | 'revised';
  readonly sessionId: SessionId | null;
  readonly runner?: string;
  readonly model?: string;
}

/** A playbook run, as the engine's `playbook_run` notice carries it (JSON in its text). */
export interface PlaybookRun {
  readonly cause?: PlaybookFailureCause;
  readonly triggerId?: TriggerId;
  readonly runId: RunId;
  readonly workflowSlug: string;
  readonly title: string;
  readonly objective: string;
  /** Who started it: the owner from the box, Lead, or one of the project's triggers. */
  readonly initiatedBy: 'owner' | 'lead' | 'trigger';
  readonly state: 'running' | 'awaiting_gate' | 'completed' | 'failed' | 'stopped';
  readonly steps: readonly PlaybookStep[];
  /** Why it failed or who stopped it. */
  readonly error: string | null;
}

/** A background System Architecture review, as the engine's `architecture_review` notice carries it (JSON in its text). */
export interface ArchitectureReview {
  readonly reason?: AuditProgress['reason'];
  readonly runId: string;
  readonly state: 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
  readonly label: string;
  readonly checkedAreas: number;
  readonly totalAreas: number | null;
  readonly checkedFiles: number;
  readonly totalFiles: number | null;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly runner?: string | null;
  readonly model?: string | null;
  readonly stats?: {
    readonly issues?: number | null;
    readonly boundaryBreaks?: number | null;
    readonly uncoveredFolders?: number | null;
  };
  /** Why it failed or paused. */
  readonly error?: string;
}

type ProposalAnswer = 'Accepted' | 'Dismissed';
const ANSWERS: Readonly<Record<string, ProposalAnswer>> = { accepted: 'Accepted', dismissed: 'Dismissed' };

const str = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** A file shown as `src/app.ts:42` names the line to open at. */
function shownFile(shown: string): TurnArtifact {
  const match = /^(.+):(\d+)$/.exec(shown);
  return match === null ? { type: 'file', path: shown, line: null } : { type: 'file', path: match[1] ?? shown, line: Number(match[2]) };
}

/** The artifact a notice carries; null for any other notice (or one it cannot read). Older chats' `show_file` notices name a path alone. */
function turnArtifactOf(item: NoticeItem): TurnArtifact | null {
  if (item.noticeKind === 'show_file') return shownFile(item.text);
  if (item.noticeKind !== 'turn_artifact') return null;
  try {
    return artifactFrom(JSON.parse(item.text) as Record<string, unknown>, item.state);
  } catch {
    return null;
  }
}

const isRecordType = (type: unknown): type is RecordType => RECORD_TYPES.has(type);
const isRecordArtifact = (artifact: TurnArtifact | null): artifact is RecordArtifact => artifact !== null && isRecordType(artifact.type);

/** A `turn_artifact` notice's fields as the artifact they name; null when one it needs is missing. */
function artifactFrom(raw: Record<string, unknown>, state: string | null): TurnArtifact | null {
  const { type, path, title, line } = raw;
  if (type === 'file') return str(path) ? { type, path, line: typeof line === 'number' ? line : null } : null;
  if (isRecordType(type)) return str(path) && str(title) ? { type, title, path } : null;
  if (type === 'prototype') return prototypeFrom(raw);
  return type === 'proposal' ? proposalFrom(raw, state) : null;
}

function prototypeFrom({ sessionId, title, branch }: Record<string, unknown>): TurnArtifact | null {
  return str(sessionId) && isId('session', sessionId) && str(title) && str(branch) ? { type: 'prototype', sessionId, title, branch } : null;
}

/** A proposal notice's fields, answered as its notice's `state` says; null when its id, pack or file is missing. */
function proposalFrom({ id, pack, file, summary }: Record<string, unknown>, state: string | null): TurnArtifact | null {
  if (!str(id) || !str(pack) || !str(file)) return null;
  return { type: 'proposal', id, pack, file, summary: typeof summary === 'string' ? summary : '', answered: ANSWERS[state ?? ''] ?? null };
}

const RUN_STATES: ReadonlySet<string> = new Set<PlaybookRun['state']>(['running', 'awaiting_gate', 'completed', 'failed', 'stopped']);
const LANE_STATES: ReadonlySet<string> = new Set<PlaybookLane['state']>(['running', 'succeeded', 'failed', 'interrupted', 'revised']);
const STEP_STATUSES: ReadonlySet<string> = new Set<PlaybookStepStatus>(['pending', 'running', 'waiting', 'succeeded', 'failed', 'stopped']);
const time = (value: unknown): number | null => (typeof value === 'number' ? value : null);
/** Each card read once per revision: a revised notice is a new item object, so a regroup re-reads only what changed. */
const playbookRuns = new WeakMap<NoticeItem, PlaybookRun | null>();

/** The run a `playbook_run` notice carries; null for any other notice (or one it cannot read). */
function playbookRunOf(item: NoticeItem): PlaybookRun | null {
  if (item.noticeKind !== 'playbook_run') return null;
  let run = playbookRuns.get(item);
  if (run === undefined) {
    try {
      run = playbookFrom(JSON.parse(item.text) as Record<string, unknown>);
    } catch {
      run = null;
    }
    playbookRuns.set(item, run);
  }
  return run;
}

function playbookOriginOf(initiatedBy: unknown, triggerId: unknown): Pick<PlaybookRun, 'initiatedBy' | 'triggerId'> {
  return {
    initiatedBy: initiatedBy === 'owner' || initiatedBy === 'trigger' ? initiatedBy : 'lead',
    ...(str(triggerId) && isId('trigger', triggerId) && { triggerId }),
  };
}

function playbookFrom({ cause, triggerId, runId, workflowSlug, title, objective, initiatedBy, state, steps, error }: Record<string, unknown>): PlaybookRun | null {
  if (!str(runId) || !isId('run', runId) || !str(workflowSlug) || typeof state !== 'string' || !RUN_STATES.has(state) || !Array.isArray(steps)) return null;
  const failure = PLAYBOOK_FAILURE_CAUSES.find(value => value === cause);
  return {
    ...(failure && { cause: failure }),
    ...playbookOriginOf(initiatedBy, triggerId),
    runId, workflowSlug, title: str(title) ? title : workflowSlug, objective: typeof objective === 'string' ? objective : '',
    state: state as PlaybookRun['state'], steps: steps.flatMap(playbookStepFrom), error: str(error) ? error : null,
  };
}

function playbookStepFrom(raw: unknown): PlaybookStep[] {
  if (typeof raw !== 'object' || raw === null) return [];
  const step = raw as Record<string, unknown>;
  const { name, type, status, artifacts, startedAt, endedAt, gateNote } = step;
  if (!str(name) || typeof status !== 'string' || !STEP_STATUSES.has(status)) return [];
  const kept = Array.isArray(artifacts) ? artifacts.flatMap((each: unknown) => {
    const artifact = typeof each === 'object' && each !== null ? artifactFrom(each as Record<string, unknown>, null) : null;
    return isRecordArtifact(artifact) ? [artifact] : [];
  }) : [];
  return [{
    name, type: str(type) ? type : 'agent', status: status as PlaybookStepStatus, artifacts: kept,
    ...playbookAttemptOf(step), startedAt: time(startedAt), endedAt: time(endedAt),
    ...(str(gateNote) ? { gateNote } : {}),
    ...playbookLanesOf(step.lanes),
  }];
}

/** The lanes of a parallel step; nothing for a single-model step or a card from before lanes. */
function playbookLanesOf(raw: unknown): Pick<PlaybookStep, 'lanes'> | null {
  if (!Array.isArray(raw)) return null;
  const lanes = raw.flatMap((each: unknown): PlaybookLane[] => {
    if (typeof each !== 'object' || each === null) return [];
    const { lane, state, sessionId, runner, model } = each as Record<string, unknown>;
    if (typeof lane !== 'number' || typeof state !== 'string' || !LANE_STATES.has(state)) return [];
    return [{
      lane, state: state as PlaybookLane['state'], sessionId: str(sessionId) && isId('session', sessionId) ? sessionId : null,
      ...(str(runner) ? { runner } : {}), ...(str(model) ? { model } : {}),
    }];
  });
  return lanes.length > 1 ? { lanes } : null;
}

function playbookAttemptOf({ sessionId, runner, model, effort }: Record<string, unknown>): Pick<PlaybookStep, 'sessionId' | 'runner' | 'model' | 'effort'> {
  return {
    sessionId: str(sessionId) && isId('session', sessionId) ? sessionId : null,
    ...(str(runner) ? { runner } : {}),
    ...(str(model) ? { model } : {}),
    ...(str(effort) ? { effort } : {}),
  };
}

/** Run `runId` as its card in `items` last stands; null when the items shown hold no card of it. */
export function findPlaybookRun(items: readonly ChatItem[], runId: RunId): PlaybookRun | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    const run = item?.kind === 'notice' ? playbookRunOf(item) : null;
    if (run?.runId === runId) return run;
  }
  return null;
}

const ABTEST_STATES: ReadonlySet<string> = new Set<AbTestCard['state']>(['running', 'completed', 'failed', 'stopped']);
const TRIAL_STATUSES: ReadonlySet<string> = new Set<AbTestTrial['status']>(['pending', 'running', 'completed', 'failed', 'stopped']);
const abTestRuns = new WeakMap<NoticeItem, AbTestCard | null>();

/** The A/B test a `abtest_run` notice carries; null for any other notice (or one it cannot read). */
function abTestRunOf(item: NoticeItem): AbTestCard | null {
  if (item.noticeKind !== 'abtest_run') return null;
  let run = abTestRuns.get(item);
  if (run === undefined) {
    try {
      run = abTestFrom(JSON.parse(item.text) as Record<string, unknown>);
    } catch {
      run = null;
    }
    abTestRuns.set(item, run);
  }
  return run;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** The engine writes the card from the contract's `AbTestCard`; only what the card cannot draw without is checked here. */
function abTestFrom(raw: Record<string, unknown>): AbTestCard | null {
  const { runId, state, stepName, trials, summary, challenger } = raw;
  if (!str(runId) || !isId('run', runId) || typeof state !== 'string' || !ABTEST_STATES.has(state)) return null;
  if ((stepName !== 'build' && stepName !== 'review') || !Array.isArray(trials) || !isRecord(summary) || !isRecord(challenger)) return null;
  const readable = trials.filter((trial: unknown) => isRecord(trial) && str(trial.sliceId) && typeof trial.status === 'string' && TRIAL_STATUSES.has(trial.status));
  return { ...(raw as Partial<AbTestCard>), trials: readable } as AbTestCard;
}

/** A/B test `runId` as its card in `items` last stands; null when the items shown hold no card of it. */
export function findAbTestRun(items: readonly ChatItem[], runId: RunId): AbTestCard | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    const run = item?.kind === 'notice' ? abTestRunOf(item) : null;
    if (run?.runId === runId) return run;
  }
  return null;
}

const REVIEW_STATES: ReadonlySet<string> = new Set<ArchitectureReview['state']>(['running', 'paused', 'completed', 'failed', 'cancelled']);

/** The review an `architecture_review` notice carries; null for any other notice (or one it cannot read). */
function architectureReviewOf(item: NoticeItem): ArchitectureReview | null {
  if (item.noticeKind !== 'architecture_review') return null;
  try {
    return reviewFrom(JSON.parse(item.text) as Record<string, unknown>);
  } catch {
    return null;
  }
}

function reviewFrom({ runId, state, startedAt, ...rest }: Record<string, unknown>): ArchitectureReview | null {
  if (!str(runId) || typeof state !== 'string' || !REVIEW_STATES.has(state)) return null;
  if (typeof startedAt !== 'number') return null;
  return { runId, state: state as ArchitectureReview['state'], startedAt, ...reviewProgressOf(rest), ...reviewResultOf(rest) };
}

function reviewProgressOf({ endedAt, label, checkedAreas, totalAreas, checkedFiles, totalFiles, runner, model }: Record<string, unknown>) {
  return {
    endedAt: time(endedAt),
    label: str(label) ? label : '',
    checkedAreas: typeof checkedAreas === 'number' ? checkedAreas : 0,
    totalAreas: typeof totalAreas === 'number' ? totalAreas : null,
    checkedFiles: typeof checkedFiles === 'number' ? checkedFiles : 0,
    totalFiles: typeof totalFiles === 'number' ? totalFiles : null,
    runner: str(runner) ? runner : null,
    model: str(model) ? model : null,
  };
}

function reviewResultOf({ reason, issues, boundaryBreaks, uncoveredFolders, error }: Record<string, unknown>): Pick<ArchitectureReview, 'stats' | 'error' | 'reason'> {
  const hasCounts = typeof issues === 'number' || typeof boundaryBreaks === 'number' || typeof uncoveredFolders === 'number';
  return {
    reason: AUDIT_REASONS.find(value => value === reason) ?? null,
    ...(hasCounts ? {
      stats: {
        issues: typeof issues === 'number' ? issues : null,
        boundaryBreaks: typeof boundaryBreaks === 'number' ? boundaryBreaks : null,
        uncoveredFolders: typeof uncoveredFolders === 'number' ? uncoveredFolders : null,
      },
    } : {}),
    ...(str(error) ? { error } : {}),
  };
}

/** One of the five parts of the outgoing Lead's recollection, a line to an item. */
export interface RecollectionSection {
  readonly key: string;
  readonly title: string;
  readonly lines: readonly string[];
}

/** A handover brief's two parts: the facts Relay read when it was captured, and what the outgoing Lead recalled. */
export interface HandoverBrief {
  readonly facts: Readonly<Record<string, unknown>>;
  readonly recollection: readonly RecollectionSection[];
}

const RECOLLECTION = [
  ['focus', 'Current focus'],
  ['decisions', 'Recent decisions'],
  ['deferredRejected', 'Deferred or rejected'],
  ['preferences', 'Your preferences'],
  ['openQuestions', 'Open questions and risks'],
] as const;

/** A written list's marker (`- `, `* `, `• `, `1. `), dropped since each line is drawn as its own item. */
const LIST_MARKER = /^(?:[-*•]|\d+[.)])\s+/;

/** The brief's parts from its carried text (the engine's JSON envelope); null when it cannot be split into them. */
export function parseHandoverBrief(text: string): HandoverBrief | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(raw) || !isRecord(raw['snapshot']) || !isRecord(raw['conversation'])) return null;
  const said = raw['conversation'];
  if (!RECOLLECTION.every(([key]) => str(said[key]))) return null;
  return {
    facts: raw['snapshot'],
    recollection: RECOLLECTION.map(([key, title]) => ({
      key,
      title,
      lines: String(said[key]).split('\n').map((line) => line.trim().replace(LIST_MARKER, '')).filter(Boolean),
    })),
  };
}

/** One turn of the conversation: what the owner asked (null before the first prompt) and everything Lead did about it. */
export interface Exchange {
  readonly key: number;
  readonly prompt: Of<'user_message'> | null;
  readonly entries: readonly ExchangeEntry[];
  /** Every item it was grouped from, in order: an exchange whose items are unchanged is kept as it was. */
  readonly items: readonly ChatItem[];
  /** Some item in it is still being written (the engine marks every item of a running turn). */
  readonly streaming: boolean;
  /** The turn Lead's reply ran on (its last answer's), whose `turnMeta` its footer shows; null before any reply. */
  readonly turnId: number | null;
}

/** What one `chat` stream delta changes of the items shown: items new or revised whole, and text streaming in. */
interface ItemsDelta {
  readonly items?: readonly ChatItem[];
  readonly appends?: readonly TextAppend[];
}

/**
 * Adds deltas' items to those shown, each delta in the order it came, so a later whole item is never overwritten by
 * an earlier append: a new item (past the last ordinal) goes on the end, one already shown (revised) is replaced where
 * it is, and text streaming in is added to its item's text from where the append says it starts. Revisions are of
 * recent items, so the search runs from the end.
 */
export function mergeItems(shown: readonly ChatItem[], deltas: readonly ItemsDelta[]): readonly ChatItem[] {
  if (deltas.every((delta) => !delta.items?.length && !delta.appends?.length)) return shown;
  const merged = [...shown];
  for (const { items = [], appends = [] } of deltas) {
    for (const item of items) replaceOrAdd(merged, item);
    for (const append of appends) applyAppend(merged, append);
  }
  return merged;
}

/**
 * An item not shown yet may come below the last ordinal (a steer the engine numbered before a reply already streaming),
 * so it is put in ordinal order rather than dropped; one before the first shown lies in older items not loaded, and waits
 * for them to be paged in.
 */
function replaceOrAdd(merged: ChatItem[], item: ChatItem): void {
  if (item.ordinal > (merged.at(-1)?.ordinal ?? -1)) {
    merged.push(item);
    return;
  }
  const at = merged.findLastIndex((each) => each.id === item.id);
  if (at !== -1) {
    merged[at] = item;
    return;
  }
  if (item.ordinal < (merged[0]?.ordinal ?? 0)) return;
  merged.splice(merged.findLastIndex((each) => each.ordinal < item.ordinal) + 1, 0, item);
}

/** Replaces the message or reasoning item `append` names with its text extended from where the append starts. */
function applyAppend(merged: ChatItem[], { id, from, append, at, streaming }: TextAppend): void {
  const index = merged.findLastIndex((each) => each.id === id);
  const item = merged[index];
  if (item?.kind === 'assistant_message' || item?.kind === 'reasoning') merged[index] = { ...item, text: item.text.slice(0, from) + append, at, streaming };
}

const isWork = (item: ChatItem): item is WorkItem => item.kind === 'reasoning' || item.kind === 'tool_call' || item.kind === 'edits';

type Entry<T extends ExchangeEntry['type']> = Extract<ExchangeEntry, { type: T }>;
/** An entry while it is built: a run's items are pushed in place, so a long run costs its length, not its square. */
type Building =
  | Entry<'answer'>
  | Entry<'activity'>
  | Entry<'switch'>
  | Entry<'release'>
  | (Entry<'work'> & { readonly items: WorkItem[] })
  | (Entry<'questions'> & { readonly items: QuestionItem[] })
  | (Entry<'artifacts'> & { readonly items: NoticeItem[]; readonly artifacts: TurnArtifact[] })
  | (Entry<'roadmap'> & { readonly items: RoadmapItem[] })
  | Entry<'playbook'>
  | Entry<'abtest'>
  | Entry<'archreview'>;
interface Grouping {
  readonly key: number;
  readonly prompt: Of<'user_message'> | null;
  readonly entries: Building[];
  readonly items: ChatItem[];
  streaming: boolean;
  turnId: number | null;
}

/**
 * Groups items into exchanges: each owner message opens one, and runs of work or of questions are kept together. An
 * exchange of `previous` whose items are all the same objects is kept as it was, so only an exchange that changed
 * (the one streaming, as a rule) is drawn again.
 */
export function groupExchanges(items: readonly ChatItem[], previous: readonly Exchange[] = []): readonly Exchange[] {
  const groups: Grouping[] = [];
  let current: Grouping | null = null;
  for (const item of items) {
    // the handover brief has its own card above the feed, never a row of it
    if (item.kind === 'lead_handover') continue;
    if (item.kind === 'user_message' && item.source === 'owner') {
      current = { key: item.id, prompt: item, entries: [], items: [item], streaming: item.streaming, turnId: null };
      groups.push(current);
      continue;
    }
    if (current === null || startsOwnRun(current, item)) {
      current = { key: item.id, prompt: null, entries: [], items: [], streaming: false, turnId: null };
      groups.push(current);
    }
    current.items.push(item);
    current.streaming ||= item.streaming;
    if (item.kind === 'assistant_message') current.turnId = item.turnId ?? current.turnId;
    append(current.entries, item);
  }
  return groups.map((group, index) => {
    const before = previous[index];
    if (before !== undefined && before.key === group.key && sameItems(before.items, group.items)) return before;
    return { key: group.key, prompt: group.prompt, entries: floatCards(group.entries), items: group.items, streaming: group.streaming, turnId: group.turnId };
  });
}

/** The turn a card entry belongs to; undefined for entries that are not turn cards (work, answers, dividers). */
function cardTurnId(entry: ExchangeEntry): number | null | undefined {
  switch (entry.type) {
    case 'release':
    case 'playbook':
    case 'abtest':
    case 'archreview':
      return entry.item.turnId;
    case 'questions':
    case 'artifacts':
    case 'roadmap':
      return entry.items[0]?.turnId ?? null;
    default:
      return undefined;
  }
}

/**
 * Lead's cards read below its explanation ("see the card below"), though a tool posts them while it works, before the
 * text: each turn's cards move to just after that turn's last answer, in the order they were posted. Only a turn that has
 * an answer is touched, so cards of a streaming turn or an owner/trigger run (no turn, or no answer yet) stay where they came.
 */
function floatCards(entries: Building[]): Building[] {
  const lastAnswer = new Map<number, number>();
  entries.forEach((entry, index) => {
    if (entry.type === 'answer' && entry.item.turnId !== null) lastAnswer.set(entry.item.turnId, index);
  });
  if (lastAnswer.size === 0) return entries;
  const floated = new Map<number, Building[]>();
  const rest: Array<{ readonly entry: Building; readonly index: number }> = [];
  entries.forEach((entry, index) => {
    const turnId = cardTurnId(entry);
    if (turnId === undefined || turnId === null || !lastAnswer.has(turnId)) {
      rest.push({ entry, index });
      return;
    }
    const cards = floated.get(turnId);
    if (cards === undefined) floated.set(turnId, [entry]);
    else cards.push(entry);
  });
  if (floated.size === 0) return entries;
  return rest.flatMap(({ entry, index }) => {
    const turnId = entry.type === 'answer' ? entry.item.turnId : null;
    return turnId !== null && lastAnswer.get(turnId) === index ? [entry, ...(floated.get(turnId) ?? [])] : [entry];
  });
}

/**
 * The entry Lead is writing while its exchange is live: the newest, unless only cards floated below an answer of their
 * own turn follow it, when that answer (still streaming above them) is the one being written.
 */
export function writingEntry(entries: readonly ExchangeEntry[]): ExchangeEntry | undefined {
  const last = entries.at(-1);
  const turnId = last === undefined ? undefined : cardTurnId(last);
  if (turnId === undefined || turnId === null) return last;
  for (const entry of entries.toReversed()) {
    if (entry.type === 'answer') return entry.item.turnId === turnId ? entry : last;
    if (cardTurnId(entry) !== turnId) return last;
  }
  return last;
}

/** A run the owner or a trigger started is not Lead's: it stands below the reply and footer before it, not inside that exchange. */
const startsOwnRun = (current: Grouping, item: ChatItem): boolean => {
  if (item.kind !== 'notice' || current.entries.length === 0) return false;
  const initiatedBy = (playbookRunOf(item) ?? abTestRunOf(item))?.initiatedBy;
  return initiatedBy === 'owner' || initiatedBy === 'trigger';
};

const sameItems = (a: readonly ChatItem[], b: readonly ChatItem[]): boolean => a.length === b.length && a.every((item, index) => item === b[index]);

/** Adds a release approval a tool posted as its own entry, apart from the questions beside it; false for any other item. */
function appendRelease(entries: Building[], item: ChatItem): boolean {
  if (item.kind !== 'question' || item.binding?.kind !== 'release') return false;
  entries.push({ type: 'release', key: item.id, item, releaseRef: item.binding.id });
  return true;
}

function append(entries: Building[], item: Exclude<ChatItem, HandoverItem | (Of<'user_message'> & { source: 'owner' })>): void {
  if (appendRelease(entries, item)) {
    return;
  } else if (isWork(item) || item.kind === 'question') {
    appendRun(entries, item);
  } else if (item.kind === 'assistant_message') {
    entries.push({ type: 'answer', key: item.id, item });
  } else if (item.kind === 'model_switch') {
    entries.push({ type: 'switch', key: item.id, item });
  } else if (item.kind === 'notice' && appendCard(entries, item)) {
    return;
  } else if (item.kind === 'roadmap_changes') {
    const card = entries.findLast((entry) => entry.type === 'roadmap' && entry.items[0]?.turnId === item.turnId);
    if (card?.type === 'roadmap') card.items.push(item);
    else entries.push({ type: 'roadmap', key: item.id, items: [item] });
  } else {
    entries.push({ type: 'activity', key: item.id, item });
  }
}

/** Whether a question still waits for the owner. */
const waiting = (item: QuestionItem): boolean => item.answer === null && item.state === 'open';

/**
 * Adds thinking, a tool call or edits to the work run it follows; a question joins its turn's card of questions that
 * wait as it does (opened where the first came, as roadmap and artifact cards are), or the questions it follows when it
 * has no turn. A turn's settled questions are kept apart from those still open, so the open card holds only what can be
 * answered, and is a new card (by key) once one of it settles. A question whose title the card already holds opens the
 * next card: a card keeps its answers by title, so each title on it must name one question.
 */
function appendRun(entries: Building[], item: WorkItem | QuestionItem): void {
  const last = entries.at(-1);
  if (item.kind === 'question') {
    const card =
      item.turnId === null
        ? last
        : entries.findLast((entry) => entry.type === 'questions' && entry.items[0]?.turnId === item.turnId && waiting(entry.items[0]) === waiting(item));
    if (card?.type === 'questions' && !card.items.some((each) => each.title === item.title)) card.items.push(item);
    else entries.push({ type: 'questions', key: item.id, items: [item] });
  } else if (last?.type === 'work') {
    last.items.push(item);
  } else {
    entries.push({ type: 'work', key: item.id, items: [item] });
  }
}

/**
 * Folds a kept record into the card's row for the same path, if it has one: a file saved (`save_design`, `write_report`) and then
 * shown (`show_file`) is one row, which keeps the explicit title over the one `show_file` derives from the file name.
 */
function mergeRecord(artifacts: TurnArtifact[], artifact: TurnArtifact): boolean {
  if (!isRecordArtifact(artifact)) return false;
  const at = artifacts.findIndex((each) => isRecordArtifact(each) && each.path === artifact.path);
  const kept = artifacts[at];
  if (kept === undefined || !isRecordArtifact(kept)) return false;
  if (kept.title === recordTitleOf(kept.path)) artifacts[at] = { ...kept, title: artifact.title };
  return true;
}

/** Adds a notice's artifact to its turn's card (opened where the turn's first artifact came); false when it carries none. */
function appendArtifact(entries: Building[], item: NoticeItem): boolean {
  const artifact = turnArtifactOf(item);
  if (artifact === null) return false;
  const card = entries.findLast((entry) => entry.type === 'artifacts' && entry.items[0]?.turnId === item.turnId);
  if (card?.type === 'artifacts') {
    if (mergeRecord(card.artifacts, artifact)) return true;
    card.items.push(item);
    card.artifacts.push(artifact);
  } else {
    entries.push({ type: 'artifacts', key: item.id, items: [item], artifacts: [artifact] });
  }
  return true;
}

/** Adds the card a notice carries (a turn's artifact, a playbook run, an A/B test or an Architecture review); false for a plain notice. */
const appendCard = (entries: Building[], item: NoticeItem): boolean =>
  appendArtifact(entries, item) || appendPlaybook(entries, item) || appendAbTest(entries, item) || appendArchitectureReview(entries, item);

/** Adds an Architecture review's card; false when the notice carries none. */
function appendArchitectureReview(entries: Building[], item: NoticeItem): boolean {
  const review = architectureReviewOf(item);
  if (review !== null) entries.push({ type: 'archreview', key: item.id, item, review });
  return review !== null;
}

/** Adds an A/B test's scorecard; false when the notice carries none. */
function appendAbTest(entries: Building[], item: NoticeItem): boolean {
  const run = abTestRunOf(item);
  if (run !== null) entries.push({ type: 'abtest', key: item.id, item, run });
  return run !== null;
}

/** Adds a playbook run's card; false when the notice carries none. */
function appendPlaybook(entries: Building[], item: NoticeItem): boolean {
  const run = playbookRunOf(item);
  if (run !== null) entries.push({ type: 'playbook', key: item.id, item, run });
  return run !== null;
}

/** The first line of a text, trimmed. */
const firstLine = (text: string): string => text.trim().split('\n', 1)[0]?.trim() ?? '';

const baseName = (path: string): string => path.split('/').filter(Boolean).at(-1) ?? path;

/** A command's leading words, up to its first flag, path or quote: `git status --short` reads as `git status`. */
function commandName(command: string): string {
  const words = firstLine(command).replace(/^\$\s*/, '').split(/\s+/);
  const kept: string[] = [];
  for (const word of words) {
    if (kept.length === 2 || /^[-./'"~]|[/=]/.test(word)) break;
    kept.push(word);
  }
  return kept.join(' ') || firstLine(command);
}

/** What a tool call did, in a few plain words; the raw title stays one click away. */
export function toolSummary(item: Of<'tool_call'>): string {
  const title = firstLine(item.title);
  switch (item.toolKind) {
    case 'execute':
      return `Ran ${commandName(title)}`;
    case 'read':
      return `Read ${baseName(title.replace(/^read\s+/i, ''))}`;
    case 'edit':
      return `Edited ${baseName(title.replace(/^(edit|write)\s+/i, ''))}`;
    case 'search':
      return `Searched ${title.replace(/^(search|grep|find)\s+/i, '')}`;
    case 'fetch':
      return `Fetched ${title.replace(/^fetch\s+/i, '')}`;
    default:
      return title || 'Tool call';
  }
}

/** The one-line summary a work block shows when folded: what kinds of work it holds, counted. */
export function workSummary(items: readonly WorkItem[]): string {
  const thoughts = items.filter((item) => item.kind === 'reasoning').length;
  const tools = items.filter((item) => item.kind === 'tool_call').length;
  const files = items.reduce((sum, item) => sum + (item.kind === 'edits' ? item.files.length : 0), 0);
  const parts = [
    thoughts > 0 && 'Thought',
    tools > 0 && `${tools} ${tools === 1 ? 'step' : 'steps'}`,
    files > 0 && `edited ${files} ${files === 1 ? 'file' : 'files'}`,
  ].filter((part): part is string => part !== false);
  return parts.join(' · ') || 'Worked';
}

/** An activity's one-line summary, and the rest of it when it says more than that line. */
export function activityOf(item: ActivityItem): { readonly summary: string; readonly details: string | null } {
  const summary = firstLine(item.text) || (item.kind === 'notice' ? (item.noticeKind ?? 'Notice') : 'Relay');
  const full = item.text.trim();
  return { summary, details: full !== summary ? full : null };
}

/** How a wake message's news reads: work done, parked, gone wrong, or simply said. */
export type WakeTone = 'completed' | 'held' | 'failed' | 'info';

/** One note a Lead wake delivered: who sent it, how it went, one line to say so, and whatever more it says. */
export interface WakeMessage {
  readonly sender: string;
  readonly tone: WakeTone;
  readonly headline: string;
  /** What the note says beyond its headline; empty when the headline is all of it. */
  readonly body: string;
}

// The engine's wake prompt (`compose` in engine/acp/wakes.ts): a count line, then each note as `[<kind> from <Sender>] <body>`.
const WAKE_HEAD = /^You have \d+ new messages?:\s*/;
const NOTE_HEAD = /(?:^|\n\n)\[[a-z_]+ from ([^\]\n]+)\] /g;
// The notes Relay itself writes (engine `outcomeNote`, coord-tools `finishWorker` / `reportOf`), each read for its outcome.
const SLICE_DONE = /^Slice "(.+)" completed in ([^(]+?)(?: \(commit (\w+)\))?\.$/;
const SLICE_HELD = /^Slice "(.+)" (failed \(held\)|held) after ([^:]+): ([\s\S]*)$/;
const TASK = /^Task (\S+)(?: "(.*?)")? ([a-z]+)(?:: ([\s\S]*?))?\. Dispatch \S+\.$/;
const TASK_TONE: Readonly<Record<string, WakeTone>> = { completed: 'completed', failed: 'failed', stopped: 'held', interrupted: 'held' };

type Outcome = Omit<WakeMessage, 'sender'>;

/** A slice's outcome note: completed (with its commit), held, or failed and held (with why); null for any other note. */
function sliceOutcome(text: string): Outcome | null {
  const done = SLICE_DONE.exec(text);
  if (done !== null) return { tone: 'completed', headline: `${done[1]} completed · ${done[2]}`, body: done[3] === undefined ? '' : `Commit ${done[3]}` };
  const held = SLICE_HELD.exec(text);
  if (held === null) return null;
  const tone = held[2] === 'held' ? 'held' : 'failed';
  return { tone, headline: `${held[1]} ${tone} · ${held[3]}`, body: held[4]?.trim() ?? '' };
}

/** A worker task's report: how it ended, then why and whatever the worker said; null for any other note. */
function taskOutcome(text: string): Outcome | null {
  const [lead = '', ...rest] = text.split('\n\n');
  const task = TASK.exec(lead);
  if (task === null) return null;
  const [, id, title, outcome = '', reason] = task;
  return { tone: TASK_TONE[outcome] ?? 'info', headline: `${title || `Task ${id}`} ${outcome}`, body: [reason, rest.join('\n\n').trim()].filter(Boolean).join('\n\n') };
}

/** Any other note: its first line, then the rest. */
function plainNote(text: string): Outcome {
  const [first = '', ...more] = text.split('\n');
  return { tone: 'info', headline: first.trim() || 'Message', body: more.join('\n').trim() };
}

/** The notes a Lead wake delivered, oldest first; null for any other activity, which reads as a plain notice. */
export function wakeOf(item: ActivityItem): readonly WakeMessage[] | null {
  if (item.kind !== 'user_message' || item.source !== 'system') return null;
  const head = WAKE_HEAD.exec(item.text);
  if (head === null) return null;
  const text = item.text.slice(head[0].length);
  const heads = [...text.matchAll(NOTE_HEAD)];
  if (heads.length === 0) return null;
  return heads.map((match, index) => {
    const from = match.index + match[0].length;
    const note = text.slice(from, heads[index + 1]?.index ?? text.length).trim();
    return { sender: match[1] ?? 'Relay', ...(sliceOutcome(note) ?? taskOutcome(note) ?? plainNote(note)) };
  });
}
