// The Relay tools the engine serves to its chats' agents through the ToolServer (which still decides, default-deny, who may call which): questions
// put to the owner as cards in the chat, the roadmap read and planned, decisions, reports, designs, files shown, chat
// history, and the host's agents as it last pushed them. Each answers through the store, procedure or snapshot that already owns its data; the owner's
// next message settles its open questions and runs the approval cards it approved. `assembleLeadTools` composes every Lead tool.
import { computeSliceWaves, findingAreaOf, isId, LIFECYCLE_STATES, recordKindOf, recordTitleOf, RPC_CATALOG, SLICE_KINDS, validatePlan, type RecordKind, type RpcHandlerMap, type RpcInput, type RpcName, type RpcOutput, type SliceId } from '@relay-v3/contract';
import { ItemPayloads, readOnboarding, RoadmapStore, sweepOrphanBlobs, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import type { RoadmapChange } from '../acp/stream';
import { canReadProjectOwners, ownerReadTool } from './owner-read';
import { draftOwners } from '../guardrails/draft';
import { onboardingHandlers } from '../views/onboarding-handlers';
import { settingsHandlers } from '../views/settings-handlers';
import { readGuide } from '../guardrails/guides';
import type { Worktrees } from '../git/worktrees';
import { cdpBrowserDriver } from '../visual-qa/cdp';
import { runVisualQa } from '../visual-qa/runner';
import type { BrowserDriver, TintAttr, ViewportName, VisualQaRequest } from '../visual-qa/types';
import { ChatReads, searchChat } from '../views/chat-reads';
import { OPEN_QUESTION, settleCards, supersedeOpenQuestions } from '../views/chat-queue';
import { tookOverFrom } from '../views/handover-cutover';
import { planSource, quickTasksSource, roadmapMilestone, roadmapPlan } from '../views/plan';
import { projectHandlers, releasesSource } from '../views/project-handlers';
import type { LeaseClient, Snapshots } from '../views/session';
import type { ReminderEngine } from '../pipeline/reminders';
import type { ArchitectureService } from '../architecture/service';
import type { CheckJobs } from '../pipeline/remote';
import type { RemoteCapture, RemoteJobs } from '../pipeline/remote-jobs';
import { readActiveDispatches } from './active-dispatches';
import { composeTools, type ToolParts } from './actions';
import { approvalTools, executeApproval, offerOwners, type ApprovalsRun } from './approval-tools';
import { externalTools } from './external-tools';
import { hostTools } from './host-tools';
import { workTools } from './work-tools';
import { workspaceTools } from './workspace-tools';
import { opsTools } from './ops-tools';
import { hideFromRemoteSteps, onWorker } from './remote-bridge';
import { assertSavedRecord, keepRecord } from './records';
import { limitOf, transcriptPage } from './paging';
import { idOf, optionalId, optionalText, pipelineTools, text, workflowSlugOf, type Args, type HostCall, type PipelineToolPlaces } from './pipeline-tools';
import type { HostBridge } from './preview';
import type { ToolCaller, ToolHandler } from './server';
import { missingSlices, saveSliceBatch } from './slice-batch';
import { taskDoneTool } from './task-done';
import { TestsJobs } from './tests-jobs';
import { workerReadTool } from './worker-read';

/** The pipeline and chat procedures Lead's tools act through, as the owner's window calls them. */
const PROCEDURES = ['pipeline.build', 'pipeline.stop', 'pipeline.retry', 'pipeline.putBack', 'pipeline.revert', 'pipeline.resolve', 'pipeline.runWorkflow', 'pipeline.abTest', 'release.decide', 'release.cut', 'release.editNotes', 'release.setVersion', 'release.landMilestone', 'release.pullRequests',
  'triggers.list', 'triggers.save', 'triggers.remove', 'triggers.toggle', 'triggers.test', 'triggers.runs', 'triggers.markRead',
  'chat.list', 'chat.item', 'chat.transcript', 'chat.itemBlob', 'chat.inbox', 'chat.send', 'chat.end', 'chat.update',
  'roadmap.rules', 'files.list', 'files.readDoc', 'files.saveDoc', 'files.delete', 'files.cleanup', 'files.settings', 'git.diff', 'pipeline.dispatchHandoff',
  'architecture.get', 'architecture.act', 'roadmap.promote', 'roadmap.archiveSlice', 'git.workspace', 'work.get', 'work.act', 'external.items', 'external.react'] as const;
type Procedures = Pick<RpcHandlerMap, (typeof PROCEDURES)[number]>;
type FilesProcedure = 'roadmap.rules' | 'files.list' | 'files.readDoc' | 'files.saveDoc' | 'files.cleanup' | 'files.settings';
/** An item for the turn in flight (`AcpSession.post`), shaped as an ACP `session/update`. */
type Update = Readonly<Record<string, unknown>> & { readonly sessionUpdate: string };

interface LeadToolPlaces {
  readonly conn: SqlConnection;
  readonly blobs: BlobStore;
  /** The project's Markdown records: reports and designs are kept beside the roadmap's. */
  readonly recordsDir: string;
  /** The repository the project's chats and builds work in. */
  readonly repoDir: string;
  /** Writes `update` into chat `sessionId`'s turn in flight; false when it has none. */
  readonly post: (sessionId: string, update: Update) => boolean;
  /** The host's latest pushes (`EngineSession.snapshots`): its subscriptions, workflows and agents. */
  readonly snapshots: () => Readonly<Snapshots>;
  /** The browser `artifact` "visual_qa" drives; the real headless Chromium unless a test hands in its own. */
  readonly visualQaDriver?: BrowserDriver;
  /** Where a step on a remote worker has its `visual_qa` captured; without it every capture runs here. */
  readonly remoteJobs?: Pick<RemoteJobs, 'captureFor'> & Partial<CheckJobs>;
  readonly now?: () => number;
}

/** What a turn showed or kept, as a `turn_artifact` notice's text (JSON): the chat draws a turn's together as one card. */
type TurnArtifact = { readonly type: 'file'; readonly path: string; readonly line?: number } | { readonly type: RecordKind; readonly title: string; readonly path: string };

/** At most this many questions in one card, as the owner's card steps through them. */
const MOST_QUESTIONS = 4;
const CURRENT = { slice: 'SELECT state, milestone_id AS milestoneId, revision FROM slices WHERE id = ?', milestone: 'SELECT revision, code FROM milestones WHERE id = ?' } as const;
/** The slice the dispatch's run builds (none for a run Lead coordinates itself), through the dispatch's primary key. */
const DISPATCH_LANE = "SELECT json_extract(config_json, '$.lane') AS lane FROM step_dispatches WHERE id = ? AND json_extract(config_json, '$.round') IS NOT NULL";
const DISPATCH_SLICE = 'SELECT r.slice_id AS sliceId FROM step_dispatches AS d JOIN runs AS r ON r.id = d.run_id WHERE d.id = ? AND r.slice_id IS NOT NULL';
interface Current { slice: { state: string; milestoneId: string; revision: number }; milestone: { revision: number; code: string | null } }
const ADD_DECISION = `INSERT INTO decisions (id, milestone_id, n, sentence, reason, created_at)
  SELECT ?1, ?2, coalesce(max(n), 0) + 1, ?3, ?4, ?5 FROM decisions WHERE milestone_id = ?2 RETURNING id, n`;
const DECISIONS = `SELECT id AS decisionId, n, sentence, reason, investigation_id AS investigationId, created_at AS at
  FROM decisions WHERE milestone_id = ? ORDER BY n`;
/** Whether slice `?2` is reached from the slices `?1` lists, following what each depends on: a cycle if it became their dependent. */
const REACHES = `WITH RECURSIVE reach(id) AS (SELECT value FROM json_each(?1)
  UNION SELECT d.depends_on_id FROM slice_dependencies AS d JOIN reach AS r ON d.slice_id = r.id) SELECT 1 AS yes FROM reach WHERE id = ?2 LIMIT 1`;
/** The owner's messages in turn `?`, through `items_turn`. */
const TURN_MESSAGES = "SELECT id, ordinal FROM items WHERE turn_id = ? AND kind = 'user_message' ORDER BY ordinal";
/** Whether turn `?` is an owner turn (not a system wake or compaction). */
const OWNER_TURN = "SELECT created_at AS queuedAt FROM turns WHERE id = ? AND source IN ('owner', 'steer', 'retry', 'user')";

/** `deps` as `slice` `save` takes it: absent, or a list of distinct slice ids. */
function depsOf({ deps }: Args): string[] | undefined {
  if (deps !== undefined && (!Array.isArray(deps) || !deps.every((dep) => typeof dep === 'string' && isId('slice', dep)))) throw new Error('deps must be a list of slice ids');
  return deps === undefined ? undefined : [...new Set(deps as string[])];
}

/** `args` checked as procedure `name` takes them, so a tool and the owner's screen accept the same thing. */
/** `args[list]` (1 to 100 ids, each once) for a batch; refused when `args[single]` is also given or the list is empty or too long. */
function batchOf(args: Args, list: string, single: string): unknown[] {
  const ids = args[list];
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100) throw new Error(`${list} must name 1 to 100 ids`);
  if (args[single] !== undefined) throw new Error(`give ${single} or ${list}, not both`);
  return [...new Set(ids)];
}
const input = <N extends RpcName>(name: N, args: Args): RpcInput<N> => RPC_CATALOG[name].input.parse(args) as RpcInput<N>;

/**
 * Whether `path` is shaped like a project file: a record folder, then a name that folder takes. Deliberately ignores
 * what lies between, so one that climbs or nests is still refused as no saved record (`assertSavedRecord`), never shown
 * as a plain repository file.
 */
function looksLikeRecord(path: string): boolean {
  const [folder, ...rest] = path.split('/');
  // the `x` keeps a hidden or dot-only name from reading as "no record"
  return rest.length > 0 && recordKindOf(`${folder}/x${basename(path).slice(-100)}`) !== undefined;
}
/** Visual QA screenshots are kept in this folder of the records. */
const QA_DIR = 'qa';

/** The `visual_qa` arguments as a request takes them; the runner validates every value, so a bad viewport, tint or selector comes back as its `invalid_request` result. */
function visualQaOptions(args: Args): Omit<VisualQaRequest, 'target' | 'root' | 'outDir'> {
  const title = optionalText(args, 'title');
  const selector = optionalText(args, 'waitForSelector');
  return {
    ...(title === undefined ? {} : { title }),
    ...(args.viewports === undefined ? {} : { viewports: args.viewports as ViewportName[] }),
    ...(args.tints === undefined ? {} : { tints: args.tints as string[] }),
    ...(args.tintAttr === undefined ? {} : { tintAttr: args.tintAttr as TintAttr }),
    ...(args.fullPage === undefined ? {} : { fullPage: args.fullPage === true }),
    ...(selector === undefined ? {} : { waitForSelector: selector }),
  };
}

/** One question as `ask_user` takes it: what it asks, its options (none: a written answer), and whether several may be picked. */
function questionOf(raw: unknown, at: number): Update {
  const asked = (typeof raw === 'object' && raw !== null ? raw : {}) as Args;
  const title = text(asked, 'question');
  const options = asked.options === undefined ? [] : asked.options;
  if (!Array.isArray(options) || !options.every((option) => typeof option === 'string' && option.trim() !== '')) {
    throw new Error(`questions[${at}].options must be a list of non-empty strings`);
  }
  const questionKind = options.length === 0 ? 'text' : asked.multiSelect === true ? 'multi' : 'choice';
  return {
    sessionUpdate: 'question', title, questionKind, state: 'open', answer: null,
    options: options.map((label, index) => ({ id: String(index + 1), label: label as string })),
  };
}

/** The questions `args` asks: 1 to MOST_QUESTIONS (`questions`, or one as `question` beside its `options`), each told apart by its wording. */
function questionsOf(args: Args): Update[] {
  const asked = args.questions ?? (args.question !== undefined ? [args] : undefined);
  if (!Array.isArray(asked) || asked.length === 0 || asked.length > MOST_QUESTIONS) {
    throw new Error(`questions must list 1 to ${MOST_QUESTIONS} questions`);
  }
  const questions = asked.map(questionOf);
  if (new Set(questions.map((question) => question.title)).size !== questions.length) throw new Error('each question must be worded differently');
  return questions;
}

function leadTools(places: LeadToolPlaces, procedures: Pick<Procedures, FilesProcedure | 'roadmap.promote' | 'roadmap.archiveSlice'>): ToolParts {
  const { conn } = places;
  const now = places.now ?? Date.now;
  const attachments = new RoadmapStore(conn, now);
  const reads = new ChatReads(conn, (hash) => places.blobs.read(hash));
  /** Adds `artifact` to the card of the caller's turn in flight; false when it has none (a worker outside any chat turn). */
  const showArtifact = (caller: ToolCaller, artifact: TurnArtifact, extra: Readonly<Record<string, unknown>> = {}): boolean =>
    places.post(caller.sessionId, { sessionUpdate: 'notice', noticeKind: 'turn_artifact', text: JSON.stringify(artifact), ...extra });
  /** The 0-based parallel lane a worker's dispatch runs in (tagged in its `config_json`); undefined for a single-model step or a session outside a run. */
  const laneOfDispatch = (dispatchId: string | null): number | undefined => {
    if (dispatchId === null) return undefined;
    const row = conn.prepare(DISPATCH_LANE).get(dispatchId) as { lane: number | null } | undefined;
    return row?.lane ?? undefined;
  };
  /** Keeps a report (Markdown) or design (HTML) in the project's records folder, shown on the turn's card. */
  const keep = async (type: 'report' | 'design', args: Args, caller: ToolCaller): Promise<{ path: string }> => {
    const title = text(args, 'title');
    const path = await keepRecord(conn, places.recordsDir, type, title, text(args, type === 'report' ? 'markdown' : 'html'), laneOfDispatch(caller.dispatchId));
    showArtifact(caller, { type, title, path });
    return { path };
  };
  /** A worker's screenshots become evidence on the slice it builds: attached, they show at the gate and the retention cleanup keeps them. Nothing for a session outside a slice's run. */
  const attachToSlice = ({ dispatchId }: ToolCaller, paths: readonly string[]): void => {
    if (dispatchId === null) return;
    const slice = conn.prepare(DISPATCH_SLICE).get(dispatchId) as { sliceId: string } | undefined;
    if (!slice) return;
    for (const path of paths) {
      const { revision } = conn.prepare('SELECT revision FROM slices WHERE id = ?').get(slice.sliceId) as { revision: number };
      attachments.attachRecord('slices', slice.sliceId, revision, path, 'Visual QA');
    }
  };
  /** Where `caller`'s captures run. A step on a worker is captured there, never falling back to this computer's copy of the build. */
  const captureFor = (caller: ToolCaller): RemoteCapture => {
    if (!onWorker(conn, caller)) return (request) => runVisualQa(request, places.visualQaDriver ?? cdpBrowserDriver());
    const remote = places.remoteJobs?.captureFor(caller.dispatchId as string);
    if (!remote) throw new Error('The step has ended: its screenshots are not kept');
    return remote;
  };
  /** Checks and screenshots `target` in a real browser; each capture is kept in the records' `qa/` folder and shown on the turn's card (nowhere outside a chat turn, the run standing). */
  const visualQa: ToolHandler = async (args, caller) => {
    const capture = captureFor(caller);
    const target = text(args, 'target');
    // a saved design ("designs/x.html", as `save_design` answers) lives in the records, not the repo; the runner still keeps it inside that root
    const design = target.startsWith('designs/') && looksLikeRecord(target);
    const request = { ...visualQaOptions(args), target, root: design ? places.recordsDir : places.repoDir, outDir: join(places.recordsDir, QA_DIR) };
    const result = await capture(request, design);
    if (!result.ok) return result;
    const captures = result.captures.map(({ viewport, tint, file }) => ({ viewport, tint, path: `${QA_DIR}/${basename(file)}` }));
    for (const { path } of captures) showArtifact(caller, { type: 'screenshot', title: recordTitleOf(path), path });
    attachToSlice(caller, captures.map(({ path }) => path));
    return { ok: true, captures, issues: result.issues };
  };
  const roadmap = roadmapTools(conn, places.blobs, places.recordsDir, now, (caller, change) => void places.post(caller.sessionId, change), () => places.snapshots().workflows, procedures);
  return {
    ...roadmap,
    ...filesTools(procedures, places),
    /** Puts the questions to the owner as one card in the chat; the chat waits on them once the turn ends (`ChatRunner.idle`), not while Lead is still replying. */
    ask_user: (args, caller) => {
      const questions = questionsOf(args);
      if (!places.post(caller.sessionId, questions[0] as Update)) throw new Error('ask_user is only for a chat turn under way');
      for (const question of questions.slice(1)) places.post(caller.sessionId, question);
      return { asked: questions.length, next: 'End your turn now: the owner\'s answers arrive as your next message.' };
    },
    artifact: {
      show_file: async (args, caller) => {
        const shown = text(args, 'path');
        const [, path = shown, line] = /^(.+):(\d+)$/.exec(shown) ?? []; // `src/app.ts:42` opens at its line
        if (looksLikeRecord(path)) await assertSavedRecord(places.recordsDir, path);
        const found = recordKindOf(path);
        // A project file of any of the 5 kinds opens as its own card through its record URL; anything else is a repo file.
        const card: TurnArtifact = found !== undefined
          ? { type: found, title: optionalText(args, 'title') ?? recordTitleOf(path), path }
          : { type: 'file', path, ...(line === undefined ? {} : { line: Number(line) }) };
        if (!showArtifact(caller, card)) throw new Error('show_file is only for a chat turn under way');
        return { shown };
      },
      write_report: (args, caller) => keep('report', args, caller),
      save_design: (args, caller) => keep('design', args, caller),
      visual_qa: visualQa,
    },
    /**
     * A bounded page of this chat (or of the one it took over from, `previousSessionId`), newest last, with the cursor to
     * the page before it; or its newest matches of `query`.
     */
    chat_history: (args, caller) => {
      const query = optionalText(args, 'query');
      const previous = optionalText(args, 'previousSessionId');
      if (previous !== undefined && !tookOverFrom(conn, caller.sessionId, previous)) throw new Error('previousSessionId must be the chat this one took over from');
      const sessionId = previous ?? caller.sessionId;
      if (query === undefined) return transcriptPage(reads, sessionId, args);
      // A match names its ordinal: reading with `before` just past it shows its context.
      if (args.before !== undefined) throw new Error('before pages the latest messages, not a search: read with before set past a match\'s ordinal instead');
      return searchChat(conn, input('chat.search', { sessionId, query, limit: limitOf(args) }));
    },
  };
}

/**
 * Reading the project's files (and what a clean-up would delete) and writing its Living Docs, through the owner's own procedures. A doc saved by its path with a summary or
 * `alwaysInclude` left out keeps the doc's own, so an edit of its body never clears them (a path with no doc yet starts them empty).
 */
function filesTools(procedures: Pick<Procedures, FilesProcedure>, places: LeadToolPlaces): ToolParts {
  const scopedRead = ownerReadTool(places);
  return {
    files_read: {
      list: (args) => procedures['files.list'](input('files.list', args)),
      read_doc: (args) => procedures['files.readDoc'](input('files.readDoc', args)),
      guide: (args) => readGuide(text(args, 'name')),
      owner_sites: (args, caller) => {
        if (!canReadProjectOwners(places.conn, caller)) {
          return scopedRead(args, caller);
        }
        const { ownerId, ...page } = args;
        return procedures['roadmap.rules'](input('roadmap.rules', { ...page, op: 'lookupOwner', id: ownerId }));
      },
      cleanup_preview: async () => {
        const [preview, { retentionDays }] = await Promise.all([procedures['files.cleanup']({ op: 'preview' }), procedures['files.settings']({ op: 'get' })]);
        return { ...preview, retentionDays };
      },
    },
    files: {
      save_doc: async (args) => {
        const asked = input('files.saveDoc', { summary: '', alwaysInclude: false, ...args });
        const keeps = args.summary === undefined || args.alwaysInclude === undefined;
        const kept = asked.path === undefined || !keeps ? undefined : await procedures['files.readDoc']({ path: asked.path }).catch((error: unknown) => {
          if (error instanceof Error && error.message.startsWith('no saved record')) return undefined; // a doc to add at that path
          throw error;
        });
        return procedures['files.saveDoc']({
          ...asked, summary: args.summary === undefined ? kept?.summary ?? '' : asked.summary, alwaysInclude: args.alwaysInclude === undefined ? kept?.alwaysInclude ?? false : asked.alwaysInclude,
        });
      },
    },
  };
}

/** The `reminder` tool: durable one-shot and cron reminders, session-scoped for non-Lead chats. */
function reminderTools(reminders: LeadAssemblyPlaces['reminders']): ToolParts {
  return {
    reminder: {
      set: (args, caller) => reminders.set(caller.sessionId, {
        note: text(args, 'note'),
        ...(args.at === undefined ? {} : { at: String(args.at) }),
        ...(args.afterSeconds === undefined ? {} : { afterSeconds: args.afterSeconds as number }),
        ...(args.cron === undefined ? {} : { cron: String(args.cron) }),
      }),
      list: (args, caller) => ({
        reminders: reminders.list(caller.role === 'lead' ? null : caller.sessionId, { includeFired: args.includeFired === true }),
      }),
      cancel: (args, caller) => reminders.cancel(text(args, 'reminderId'), caller.role === 'lead' ? null : caller.sessionId),
      clear_sent: (_args, caller) => reminders.clearSent(caller.role === 'lead' ? null : caller.sessionId),
    },
  };
}

const MAX_ARCH_SUMMARY_BYTES = 15_500;

type ArchitectureView = RpcOutput<'architecture.get'>;

const fitsSummary = (summary: object): boolean => Buffer.byteLength(JSON.stringify(summary)) <= MAX_ARCH_SUMMARY_BYTES;
const clip = (value: string, max: number): string => (value.length <= max ? value : `${value.slice(0, max - 1)}…`);

function findingCountsOf(findings: ArchitectureView['findings']) {
  const active = findings.filter((f) => !f.keptAsIs);
  const open = active.filter((f) => f.status !== 'may_be_fixed');
  return {
    total: findings.length, open: open.length, mayBeFixed: active.length - open.length,
    trouble: open.filter((f) => f.severity === 'trouble').length, watch: open.filter((f) => f.severity === 'watch').length,
    keptAsIs: findings.filter((f) => f.keptAsIs).length,
  };
}

/** Open findings ahead of may-be-fixed ones, so a cut drops the doubtful first. */
function openFirst(findings: ArchitectureView['findings']): ArchitectureView['findings'] {
  const fixed = (f: ArchitectureView['findings'][number]): boolean => f.status === 'may_be_fixed';
  return [...balancedFindings(findings.filter((f) => !fixed(f))), ...balancedFindings(findings.filter(fixed))];
}

/** "Trouble" first, then the two areas and the unclassified in turn, so a cut never drops a whole group. */
function balancedFindings(findings: ArchitectureView['findings']): ArchitectureView['findings'] {
  const rest = findings.filter((f) => f.severity !== 'trouble');
  const groups = ['bug', 'structure', null].map((area) => rest.filter((f) => findingAreaOf(f) === area));
  const turns = Array.from({ length: Math.max(0, ...groups.map((group) => group.length)) }, (_, at) => groups.flatMap((group) => group.slice(at, at + 1)));
  return [...findings.filter((f) => f.severity === 'trouble'), ...turns.flat()];
}

/** What the running review is doing now, such as the folder a Deep audit is reading. */
function runningLabel({ active, steps }: ArchitectureView['checking']): string | undefined {
  const label = active ? steps?.find((step) => step.status === 'running')?.label : undefined;
  return label && clip(label, 120);
}

/** The review's counts and model. A Deep audit's folder progress is a core fact; another review's label is an extra. */
function checkingSummary(checking: ArchitectureView['checking']) {
  const { active, done, total, progressPct, depth, runner, model, effort, error, audit } = checking;
  const label = audit ? runningLabel(checking) : undefined;
  return {
    active, done, total, progressPct, depth, runner, model, effort, error: error && clip(error, 512),
    ...(audit ? { audit } : {}), ...(label ? { label } : {}),
  };
}

function baseArchitectureSummary(view: ArchitectureView) {
  return {
    enabled: view.enabled, autoRefresh: view.autoRefresh, lastAutoRefreshAt: view.lastAutoRefreshAt, schedule: view.schedule, nextRunAt: view.nextRunAt, hasSnapshot: view.hasSnapshot, commitSha: view.commitSha, reviewCommitId: view.reviewCommitId,
    historyUnavailable: view.historyUnavailable, hasBuildHistory: view.hasBuildHistory ?? false, truncated: view.truncated,
    windowDays: view.windowDays, scannedAt: view.scannedAt, fileCount: view.fileCount, auditableFileCount: view.auditableFileCount,
    healthPct: view.healthPct, watchPct: view.watchPct, troublePct: view.troublePct,
    troubleCount: view.troubleCount, watchCount: view.watchCount, cycleCount: view.cycleCount,
    outdatedDocCount: view.outdatedDocCount, changedFiles: view.changedFiles, changedFilesSinceReview: view.changedFilesSinceReview,
    systemSummary: view.systemSummary, review: view.review, patternSummary: view.patternSummary, findingCounts: findingCountsOf(view.findings),
    bugCount: view.bugCount, structureCount: view.structureCount,
    checking: checkingSummary(view.checking),
    parts: view.parts.map(({ id, name, path, fileCount, totalLines, troubleCount, watchCount, tone, statusLabel, summary }) => (
      { id, name, path, fileCount, totalLines, troubleCount, watchCount, tone, statusLabel, summary }
    )),
    links: view.links.slice(0, 20),
    tiers: view.tiers ?? [],
    roles: (view.roles ?? []).map(({ id, tierId, kind, optional, name, summary, paths, troubleCount, watchCount, tone, statusLabel, partId }) => (
      { id, tierId, kind, optional, name, summary, paths: paths.slice(0, 2), troubleCount, watchCount, tone, statusLabel, partId }
    )),
    flows: (view.flows ?? []).slice(0, 20),
    patterns: (view.patterns ?? []).slice(0, 16).map((p) => ({
      id: p.id, category: p.category, patternKind: p.patternKind, title: p.title, status: p.status, driftCount: p.driftCount, driftingFiles: p.driftingFiles.slice(0, 3),
    })),
    findings: openFirst(view.findings.filter((f) => !f.keptAsIs && Buffer.byteLength(f.key) < MAX_ARCH_SUMMARY_BYTES)).slice(0, 20)
      .map((f) => {
        const { key, kind, label, severity, path, partId, why, stats, source } = f;
        return { key, kind, area: findingAreaOf(f) ?? undefined, label, severity, path, partId, why, stats, source };
      }),
    history: view.history.slice(-5),
  };
}

/** Same entries, fewer words: what an agent can look up with `detail: "full"` goes first. */
function leanArchitectureSummary(base: ReturnType<typeof baseArchitectureSummary>) {
  return {
    ...base, summaryTruncated: true, history: [], links: [],
    parts: base.parts.slice(0, 40).map(({ id, name, fileCount, troubleCount, watchCount, tone }) => ({ id, name, fileCount, troubleCount, watchCount, tone })),
    roles: base.roles.slice(0, 20).map(({ id, tierId, name, summary, paths, troubleCount, watchCount, partId }) => (
      { id, tierId, name, summary: clip(summary, 80), paths: paths.slice(0, 1), troubleCount, watchCount, partId }
    )),
    flows: base.flows.map(({ fromRoleId, toRoleId, label }) => ({ fromRoleId, toRoleId, label: clip(label, 60) })),
    patterns: base.patterns.map(({ id, patternKind, title, status, driftCount }) => ({ id, patternKind, title, status, driftCount })),
    findings: base.findings.map(({ key, kind, area, severity, path, why }) => ({ key, kind, area, severity, path, why: clip(why, 100) })),
  };
}

function coreArchitectureSummary(view: ArchitectureView) {
  const base = baseArchitectureSummary(view);
  if (fitsSummary(base)) return base;
  const lean = leanArchitectureSummary(base);
  if (fitsSummary(lean)) return lean;
  for (const limit of [16, 10, 8, 4, 1]) {
    const summary = {
      ...lean, parts: lean.parts.slice(0, limit), roles: lean.roles.slice(0, limit), flows: lean.flows.slice(0, limit),
      patterns: lean.patterns.slice(0, limit), findings: lean.findings.slice(0, limit),
    };
    if (fitsSummary(summary)) return summary;
  }
  return {
    enabled: view.enabled, schedule: view.schedule, nextRunAt: view.nextRunAt,
    hasSnapshot: view.hasSnapshot, truncated: view.truncated, summaryTruncated: true, windowDays: view.windowDays,
    fileCount: view.fileCount, auditableFileCount: view.auditableFileCount, troubleCount: view.troubleCount, watchCount: view.watchCount, findingCounts: base.findingCounts,
    // Which models audited how much, and what is running now, are bounded and always kept.
    review: view.review && { ...view.review, systemSummary: clip(view.review.systemSummary, 200) },
    bugCount: view.bugCount, structureCount: view.structureCount,
    cycleCount: view.cycleCount, outdatedDocCount: view.outdatedDocCount, checking: base.checking,
    parts: [], roles: [], links: [], flows: [], patterns: [], findings: [],
  };
}

/** The core summary, plus what the running review is doing where it fits: it never costs a core fact its room. */
function compactArchitectureSummary(view: ArchitectureView) {
  const summary = coreArchitectureSummary(view);
  const label = runningLabel(view.checking);
  if (!label) return summary;
  const labelled = { ...summary, checking: { ...summary.checking, label } };
  return fitsSummary(labelled) ? labelled : summary;
}

/** The `architecture_read` and `architecture` tools: compact codebase architecture summary by default, full per-part files on demand, zero-token scan, atomic AI review, and "Keep as-is" toggles. */
function architectureTools(procedures: Pick<Procedures, 'architecture.get' | 'architecture.act'>, architecture: LeadAssemblyPlaces['architecture']): ToolParts {
  return {
    architecture_read: async ({ detail, includeFiles, ...query }) => {
      const view = await procedures['architecture.get'](input('architecture.get', query));
      return detail === 'full' || includeFiles === true ? view : compactArchitectureSummary(view);
    },
    architecture: {
      set_enabled: (args) => procedures['architecture.act'](input('architecture.act', { op: 'setEnabled', ...args })),
      set_auto_refresh: (args) => procedures['architecture.act'](input('architecture.act', { op: 'setAutoRefresh', ...args })),
      set_schedule: (args) => procedures['architecture.act'](input('architecture.act', { op: 'setSchedule', ...args })),
      scan: (args) => procedures['architecture.act'](input('architecture.act', { op: 'scan', ...args })),
      plan_deep: async (args) => (await procedures['architecture.act'](input('architecture.act', { op: 'planDeep', ...args }))).deepPlan,
      // In the background: the review reports back to the calling chat, so its turn is never held.
      analyze: async (args, caller) => {
        const { windowDays, depth, architectModel, readerModel, planId } = input('architecture.act', { op: 'analyze', ...args }) as Extract<RpcInput<'architecture.act'>, { op: 'analyze' }>;
        const asked = { windowDays, depth, architectModel, readerModel, planId };
        const checked = asked.depth === 'deep' ? await architecture.checkDeep(asked.windowDays, asked) : null;
        if (checked && !checked.start) return { started: false, plan: checked.plan };
        const started = architecture.startAnalyzeAsync({ ...asked, sessionId: caller.sessionId });
        if (!checked) return started;
        const { architect, reader, files, chunks, savedChunks, readerStarts, architectStarts } = checked.plan;
        return { ...started, architect, reader, files, chunks, savedChunks, readerStarts, architectStarts };
      },
      cancel: (args) => procedures['architecture.act'](input('architecture.act', { op: 'cancel', ...args })),
      keep_as_is: (args) => procedures['architecture.act'](input('architecture.act', { op: 'keepAsIs', ...args })),
    },
  };
}

/** The `release` tool's actions that need no owner card (`decide` is `approvalTools`'): cutting a train, its notes, and landing a milestone branch, as the Releases screen does. */
function releaseTools(procedures: Pick<Procedures, 'release.cut' | 'release.editNotes' | 'release.setVersion' | 'release.landMilestone' | 'release.pullRequests'>): ToolParts {
  return {
    release: {
      cut: (args) => procedures['release.cut'](input('release.cut', args)),
      edit_notes: (args) => procedures['release.editNotes'](input('release.editNotes', args)),
      set_version: (args) => procedures['release.setVersion'](input('release.setVersion', args)),
      // In the background when it lands directly (its retest would hold the turn): the outcome is mailed to this chat.
      land_milestone: (args, caller) => {
        const lead = isId('session', caller.sessionId) ? { leadSessionId: caller.sessionId } : {};
        return procedures['release.landMilestone'](input('release.landMilestone', { ...args, async: true, ...lead }));
      },
      sync_prs: () => procedures['release.pullRequests'](input('release.pullRequests', {})),
    },
  };
}

/** The roadmap tools: the plan (filtered as asked), one slice or milestone in full, and milestones, slices and decisions saved. A new milestone takes the next
 * `M<n>` code; a slice's plan must be valid, its workflow one the host has, its `deps` exist and make no cycle, or nothing is written. Each save (by id: an
 * edit) is posted to the caller's turn as a `roadmap_change`: nowhere outside one, the write standing. */
/** When each running slice's current step began: its earliest open dispatch (a dual review has two at once). */
function stepStarts(conn: SqlConnection): Map<string, number> {
  const started = new Map<string, number>();
  for (const { sliceId, startedAt } of readActiveDispatches(conn)) {
    if (sliceId !== null && startedAt < (started.get(sliceId) ?? Infinity)) started.set(sliceId, startedAt);
  }
  return started;
}

type MilestoneView = RpcOutput<'roadmap.get'>['milestones'][number];
type SliceView = MilestoneView['slices'][number];

/** How much of a milestone's whole slice graph can be built side by side, whatever a read then filters out. */
function milestoneParallelism({ slices }: MilestoneView) {
  const { waves, maxParallel, isSerialChain } = computeSliceWaves(slices.map(({ sliceId, deps }) => ({ id: sliceId, deps })));
  return { waves, maxParallel, isSerialChain };
}

/** The compact plan: each milestone's slice counts over all its slices, and its slices kept by `kept` (unless the read was `narrowed`, only unfinished or held
 * ones) without outcome or plan; an active slice with an open step carries how long that step has run. */
function compactMilestones(shown: readonly MilestoneView[], kept: (slice: SliceView) => boolean, narrowed: boolean, conn: SqlConnection, at: number) {
  // Only an active slice can have a running step, so the dispatches are read only when one is shown.
  const startedAt = shown.some((each) => each.slices.some((slice) => slice.state === 'active')) ? stepStarts(conn) : new Map<string, number>();
  return shown.map((each) => {
    const counts = Object.fromEntries(LIFECYCLE_STATES.map((name) => [name, 0])) as Record<SliceView['state'], number>;
    for (const slice of each.slices) counts[slice.state] += 1;
    const slices = each.slices
      .filter((slice) => kept(slice) && (narrowed || (slice.state !== 'completed' && slice.state !== 'released') || slice.hold !== null))
      .map(({ sliceId, title, state, currentStep, hold, deps }) => {
        const began = state === 'active' ? startedAt.get(sliceId) : undefined;
        return { sliceId, title, state, currentStep, hold, deps, ...(began === undefined ? {} : { stepElapsedMs: Math.max(0, at - began) }) };
      });
    return {
      milestoneId: each.milestoneId, code: each.code, title: each.title, status: each.status, counts, attachmentCount: each.attachments?.length ?? 0, parallelism: milestoneParallelism(each),
      ...(each.archivedAt === undefined ? {} : { archivedAt: each.archivedAt }),
      ...(narrowed || slices.length > 0 ? { slices } : {}),
    };
  });
}

/** The archived slices of live milestones and archived quick tasks an archived plan read lists apart, those kept by `kept`; each list only when it has any. */
function archivedLists({ archivedSlices = [], archivedQuickTasks = [] }: RpcOutput<'roadmap.get'>, kept: (slice: SliceView) => boolean) {
  const slices = archivedSlices.filter(kept).map(({ sliceId, milestoneId, title, state, archivedAt }) => ({ sliceId, milestoneId, title, state, archivedAt }));
  const quick = archivedQuickTasks.filter(kept).map(({ sliceId, title, state, archivedAt }) => ({ sliceId, title, state, archivedAt }));
  return { ...(slices.length === 0 ? {} : { archivedSlices: slices }), ...(quick.length === 0 ? {} : { archivedQuickTasks: quick }) };
}

/** Finished quick tasks a status read shows beside the unfinished ones, unless it asks for one state. */
const QUICK_RECENT = 5;

/** The standalone quick tasks a status read names: every unfinished one and the latest finished, or those in `state`. */
function statusQuickTasks(conn: SqlConnection, state: string | undefined) {
  let finished = 0;
  return quickTasksSource(conn).load().tasks
    .filter((task) => state === undefined
      ? (task.state !== 'completed' && task.state !== 'released') || task.hold !== null || finished++ < QUICK_RECENT
      : task.state === state)
    .map(({ sliceId, title, state: at, currentStep, hold }) => ({ sliceId, title, state: at, currentStep, hold }));
}

function roadmapTools(conn: SqlConnection, blobs: BlobStore, recordsDir: string, now: () => number, changed: (caller: ToolCaller, change: RoadmapChange) => void, workflows: () => Snapshots['workflows'], { 'roadmap.promote': promote, 'roadmap.archiveSlice': archiveSlice }: Pick<RpcHandlerMap, 'roadmap.promote' | 'roadmap.archiveSlice'>): ToolParts {
  const roadmap = new RoadmapStore(conn, now);
  const project = projectHandlers(conn, now, blobs, recordsDir);
  const current = <K extends keyof Current>(kind: K, of: string): Current[K] => {
    const row = conn.prepare(CURRENT[kind]).get(of) as Current[K] | undefined;
    if (!row) throw new Error(`No ${kind} ${of}`);
    return row;
  };
  /** Archives milestone `milestoneId` or brings it back, as the owner's roadmap does. */
  const archiveEach = async (ids: readonly unknown[], archived: boolean): Promise<string[]> => {
    // Every id is checked before the first change, so a bad one in a batch changes nothing.
    const asked = ids.map((milestoneId) => input('roadmap.archiveMilestone', { milestoneId, archived }));
    for (const each of asked) await project['roadmap.archiveMilestone'](each);
    return asked.map((each) => each.milestoneId);
  };
  const archive = async (args: Args, archived: boolean): Promise<{ milestoneId: string; archived: boolean } | { milestoneIds: string[]; archived: boolean; count: number }> => {
    if (args.milestoneIds === undefined) {
      const [milestoneId] = await archiveEach([args.milestoneId], archived);
      return { milestoneId: milestoneId as string, archived };
    }
    const milestoneIds = await archiveEach(batchOf(args, 'milestoneIds', 'milestoneId'), archived);
    return { milestoneIds, archived, count: milestoneIds.length };
  };
  /** Archives every released milestone still on the roadmap. */
  const archiveShipped = async (): Promise<{ milestoneIds: string[]; archived: true; count: number }> => {
    const ids = roadmapPlan(conn, 'active', () => planSource(conn).load()).milestones.filter((each) => each.status === 'shipped' && each.archivedAt == null).map((each) => each.milestoneId);
    const milestoneIds = await archiveEach(ids, true);
    return { milestoneIds, archived: true, count: milestoneIds.length };
  };
  /** Archives slice `sliceId` or brings it back through the pipeline, which stops a running one first when asked. */
  const archiveOne = async (args: Args, archived: boolean): Promise<{ sliceId: string; archived: boolean } | { sliceIds: string[]; archived: boolean; count: number }> => {
    const ask = (sliceId: unknown) => input('roadmap.archiveSlice', { sliceId, archived, ...(archived && args.stopIfActive !== undefined ? { stopIfActive: args.stopIfActive } : {}) });
    if (args.sliceIds === undefined) {
      const asked = ask(args.sliceId);
      await archiveSlice(asked);
      return { sliceId: asked.sliceId, archived };
    }
    const asked = batchOf(args, 'sliceIds', 'sliceId').map(ask);
    for (const each of asked) await archiveSlice(each);
    return { sliceIds: asked.map((each) => each.sliceId), archived, count: asked.length };
  };
  /** A milestone's or slice's `attach` and `detach`, through the owner's procedures: a record attached must be saved, one detached need not be. */
  const attachments = (target: 'milestone' | 'slice'): Record<'attach' | 'detach', ToolHandler> => {
    const key = target === 'slice' ? 'sliceId' : 'milestoneId';
    return {
      attach: async (args) => {
        const asked = input('roadmap.attach', { target, [key]: args[key], path: args.path, ...(args.note === undefined ? {} : { note: args.note }) });
        await project['roadmap.attach'](asked);
        return { [key]: args[key], path: asked.path, attached: true };
      },
      detach: async (args) => {
        const asked = input('roadmap.detach', { target, [key]: args[key], path: args.path });
        await project['roadmap.detach'](asked);
        return { [key]: args[key], path: asked.path, attached: false };
      },
    };
  };
  /** Refuses `deps` naming a slice that does not exist, or one that already depends (at any depth) on `sliceId`. */
  const checkDeps = (sliceId: string, deps: readonly string[]): void => {
    const missing = missingSlices(conn, deps);
    if (missing.length > 0) throw new Error(`deps name no slice of this project: ${missing.join(', ')}`);
    if (conn.prepare(REACHES).get(JSON.stringify(deps), sliceId)) throw new Error(`deps would make slice ${sliceId} depend on itself`);
  };
  return {
    roadmap: {
      /** The plan; only milestone `milestoneId`, or only slices in `state`, when asked; released and archived milestones only when asked or named. */
      status: (args) => {
        const only = optionalId(args, 'milestoneId', 'milestone');
        const state = optionalText(args, 'state');
        const archived = args.includeArchived === true ? 'all' : 'active';
        const plan: RpcOutput<'roadmap.get'> = only === undefined
          ? roadmapPlan(conn, archived, () => planSource(conn).load())
          : { milestones: [roadmapMilestone(conn, only)].filter((each) => each !== undefined) };
        const found = plan.milestones;
        const shown = found.filter((each) => only !== undefined || args.includeShipped === true || each.archivedAt != null || each.status !== 'shipped');
        const kept = (slice: SliceView): boolean => state === undefined || slice.state === state;
        // A read of one milestone names no standalone task and no archived slice.
        const quick = only === undefined ? { quickTasks: statusQuickTasks(conn, state), ...archivedLists(plan, kept) } : {};
        if (args.verbose === true) {
          const full = shown.map((each) => ({ ...each, parallelism: milestoneParallelism(each), ...(state === undefined ? {} : { slices: each.slices.filter(kept) }) }));
          return { milestones: full.filter((each) => state === undefined || each.slices.length > 0), ...quick };
        }
        return { milestones: compactMilestones(shown.filter((each) => state === undefined || each.slices.some(kept)), kept, state !== undefined || only !== undefined, conn, now()), ...quick };
      },
      /** A slice's plan, with the revision a `slice` "save" names, and where it stands. */
      slice: async (args) => {
        const { sliceId } = input('roadmap.item', { target: 'slice', sliceId: args.sliceId }) as { sliceId: SliceId };
        return { ...(await project['roadmap.item']({ target: 'slice', sliceId })), revision: current('slice', sliceId).revision, ...(await project['pipeline.slice']({ sliceId })) };
      },
      /** The releases, open and shipped, and the slices ready for the next train (the `releases` view, read straight from project.db). */
      releases: () => releasesSource(conn).load(),
      /** A milestone with the revision a `milestone` "save" names, its code, purpose, status, slices and decisions. */
      milestone: (args) => {
        const { milestoneId } = input('roadmap.item', { target: 'milestone', milestoneId: args.milestoneId }) as { milestoneId: string };
        const found = roadmapMilestone(conn, milestoneId);
        if (!found) throw new Error(`No milestone ${milestoneId}`);
        return { ...found, revision: current('milestone', milestoneId).revision, parallelism: milestoneParallelism(found), decisions: conn.prepare(DECISIONS).all(milestoneId) };
      },
    },
    milestone: {
      save: (args, caller) => {
        const title = text(args, 'title');
        const goal = optionalText(args, 'purpose');
        const existing = optionalId(args, 'milestoneId', 'milestone');
        const milestoneId = existing ?? randomUUID();
        const was = existing === undefined ? undefined : current('milestone', existing);
        const next = roadmap.nextMilestone();
        const code = was ? was.code : next.code;
        const { revision } = args;
        if (was && typeof revision !== 'number') throw new Error('changing a milestone needs its revision: read it with `roadmap` "milestone" first, then pass the revision shown');
        if (was) roadmap.updateMilestone(milestoneId, revision as number, { title, ...(goal === undefined ? {} : { goal }) });
        else roadmap.addMilestone({ id: milestoneId, ...(code === null ? {} : { code }), title, position: next.position, ...(goal === undefined ? {} : { goal }) });
        changed(caller, { sessionUpdate: 'roadmap_change', entity: 'milestone', milestoneId, op: was ? 'edited' : 'created', code, title });
        return was ? { milestoneId } : { milestoneId, code };
      },
      ...attachments('milestone'),
      archive: (args) => archive(args, true),
      unarchive: (args) => archive(args, false),
      archive_shipped: () => archiveShipped(),
      decision: (args) => {
        const milestoneId = idOf(args, 'milestoneId', 'milestone');
        return conn.transaction(() => {
          const row = conn.prepare(ADD_DECISION).get(randomUUID(), milestoneId, text(args, 'sentence'), text(args, 'reason'), now()) as { id: string; n: number };
          conn.changed('decisions', row.id);
          return { decisionId: row.id, n: row.n };
        });
      },
    },
    slice: {
      ...attachments('slice'),
      archive: (args) => archiveOne(args, true),
      unarchive: (args) => archiveOne(args, false),
      /** A quick task that outgrew itself becomes a milestone of its own, through the owner's procedure. */
      promote: async (args, caller) => {
        const promoted = await promote(input('roadmap.promote', {
          sliceId: args.sliceId, revision: args.revision,
          ...(args.milestoneTitle === undefined ? {} : { milestoneTitle: args.milestoneTitle }),
          ...(args.stopIfActive === undefined ? {} : { stopIfActive: args.stopIfActive }),
        }));
        const made = roadmapMilestone(conn, promoted.milestoneId);
        if (made) {
          changed(caller, { sessionUpdate: 'roadmap_change', entity: 'milestone', milestoneId: made.milestoneId, op: 'created', code: made.code, title: made.title });
          const slice = made.slices[0];
          if (slice) changed(caller, { sessionUpdate: 'roadmap_change', entity: 'slice', sliceId: promoted.sliceId, milestoneId: made.milestoneId, title: slice.title, op: 'edited' });
        }
        return promoted;
      },
      /** Saves a planned slice whose plan is valid, with its checks, tasks and deps, or nothing at all. */
      save: (args, caller) => {
        const [title, plan] = [text(args, 'title'), text(args, 'plan')];
        const kind = optionalText(args, 'kind') ?? null;
        if (kind !== null && !(SLICE_KINDS as readonly string[]).includes(kind)) throw new Error(`kind must be one of ${SLICE_KINDS.join(', ')}`);
        const valid = validatePlan(plan);
        if (!valid.ok) throw new Error(`The plan is not saved: ${valid.errors.join(' ')}`);
        const [deps, workflow] = [depsOf(args), workflowSlugOf(args, workflows()) ?? null];
        const existing = optionalId(args, 'sliceId', 'slice');
        const sliceId = existing ?? randomUUID();
        const planned = { id: sliceId, title, plan, kind, workflow, deps };
        const acyclic = (): void => {
          if (deps !== undefined) checkDeps(sliceId, deps);
        };
        /** The milestone of the stored slice, once it may change; read inside the write's transaction. */
        const ownerOfStored = (): string => {
          const was = current('slice', sliceId);
          if (was.state !== 'planned') throw new Error(`Slice ${sliceId} is ${was.state}: only a planned slice can be changed; add a new slice that follows it`);
          acyclic();
          return was.milestoneId;
        };
        const add = (): { milestoneId: string; slug: string } => {
          const owner = optionalId(args, 'milestoneId', 'milestone');
          if (owner === undefined) throw new Error('a new slice needs the milestoneId it belongs to');
          const [slug] = roadmap.addPlannedSlices(owner, [planned], acyclic);
          return { milestoneId: owner, slug: slug as string };
        };
        const replan = (): { milestoneId: string; slug: string } => {
          const { revision } = args;
          if (typeof revision !== 'number') throw new Error('changing a slice needs its revision: read it with `roadmap` "slice" first, then pass the revision shown');
          return roadmap.replan(planned, ownerOfStored, revision);
        };
        const { milestoneId, slug } = existing === undefined ? add() : replan();
        changed(caller, { sessionUpdate: 'roadmap_change', entity: 'slice', sliceId, milestoneId, title, op: existing === undefined ? 'created' : 'edited', workflowSlug: slug });
        return { sliceId, checks: valid.checks, tasks: valid.tasks };
      },
      /** Plans 1 to 25 slices of a milestone, their deps naming each other by key or existing slices by id, all or none. */
      save_batch: (args, caller) => {
        const saved = saveSliceBatch(conn, args, workflows(), now());
        for (const { sliceId, title, slug } of saved.slices) {
          changed(caller, { sessionUpdate: 'roadmap_change', entity: 'slice', sliceId, milestoneId: saved.milestoneId, title, op: 'created', workflowSlug: slug });
        }
        const slices = saved.slices.map(({ key, sliceId, checks, tasks, wave }) => ({ ...(key === undefined ? {} : { key }), sliceId, checks, tasks, wave }));
        return { milestoneId: saved.milestoneId, slices, parallelism: saved.parallelism };
      },
    },
  };
}

/** A delayed onboarding completion must not turn its own queued brief into an invitation.
 * Cache only a verified empty commit, so the first commit with code becomes eligible. */
export function ownerInvitation(conn: SqlConnection, blobs: BlobStore, repo: string, now: () => number) {
  let emptyBase: string | undefined;
  const repositoryReady = async (checkOnboarding: boolean): Promise<boolean> => {
    if (checkOnboarding) {
      const database = conn.db.location();
      const records = database ? join(dirname(database), 'records') : undefined;
      const readiness = await onboardingHandlers(conn, repo, records, now)['project.onboarding']({ op: 'get' });
      return !readiness.pending && readiness.hasCode === true;
    }
    const target = await settingsHandlers(conn, repo)['roadmap.rules']({ op: 'owners' });
    if (!('configured' in target) || target.configured || !target.base || target.base === emptyBase) return false;
    const { hasCode } = await draftOwners(repo, target.base);
    if (hasCode === false) emptyBase = target.base;
    return hasCode === true;
  };

  return async (sessionId: string, turnId: number) => {
    const { recorded, state } = readOnboarding(conn);
    if ('ownersInvitedItemId' in state) return;
    const turn = conn.prepare(OWNER_TURN).get(turnId);
    if (!turn || !conn.prepare(`SELECT 1 FROM project_settings WHERE id = 1 AND owners_configured = 0
      AND NOT EXISTS (SELECT 1 FROM items i WHERE i.session_id = ? AND i.hidden = 0 AND ${OPEN_QUESTION})`).get(sessionId)) return;

    // Projects added before onboarding was tracked have no setup to wait for.
    const checkOnboarding = recorded && state.completedAt === null && state.dismissedAt === null;
    if (!await repositoryReady(checkOnboarding)) return;
    // Completion may have been recorded while reading repository readiness.
    const { completedAt } = readOnboarding(conn).state;
    if (completedAt !== null && Number(turn['queuedAt']) < completedAt) return;
    offerOwners({ conn, blobs, now }, sessionId, turnId);
  };
}

/**
 * Settles chat `sessionId`'s open cards that turn `turnId`'s answer cards name (`settleCards`; a card the owner answered while Lead was still
 * replying was settled as it was sent, so this finds it settled). When an owner turn (`owner`, `steer`, `retry`, `user`) carries no `answers`,
 * prior open non-approval `ask_user` cards are superseded as `'skipped'` while approval cards stay open. Then `execute` runs approved cards, once each.
 */
export async function settleQuestions(
  conn: SqlConnection, blobs: BlobStore, sessionId: string, turnId: number, now: () => number,
  execute?: (sessionId: string, only: ReadonlySet<number>) => Promise<ApprovalsRun>,
): Promise<ApprovalsRun> {
  const payloads = new ItemPayloads(conn, blobs, now);
  const messages = conn.prepare(TURN_MESSAGES).all(turnId) as { id: number; ordinal: number }[];
  const answering = new Set<number>();
  for (const { id } of messages) {
    const { answers } = JSON.parse(payloads.read(id) ?? '{}') as { answers?: Record<string, unknown> };
    if (!answers || Object.keys(answers).length === 0) continue;
    const replaced: string[] = [];
    conn.transaction(() => settleCards(conn, blobs, sessionId, answers, now, id, undefined, replaced));
    sweepOrphanBlobs(conn, blobs, replaced);
    answering.add(id);
  }
  const [first] = messages;
  if (first && answering.size === 0 && conn.prepare(OWNER_TURN).get(turnId)) {
    supersedeOpenQuestions(conn, blobs, sessionId, now, first);
  }
  // Only the cards this turn's own answer messages settled run in it: a plain message's turn runs none, even one the owner approved meanwhile.
  return execute && answering.size > 0 ? execute(sessionId, answering) : { note: '', ran: [] };
}

/** Where every Lead tool reaches what it works on: the places of each of the six tool modules. */
interface LeadAssemblyPlaces extends LeadToolPlaces {
  readonly hostInbox?: PipelineToolPlaces['hostInbox'];
  readonly bridge: HostBridge;
  /** The project this engine serves. */
  readonly projectId: string;
  /** Answers a procedure as the server's call would be (`EngineSession.answer`): the pipeline's and the chats'. */
  readonly procedures: { answer<N extends RpcName>(name: N, input: RpcInput<N>): Promise<RpcOutput<N>> };
  readonly worktrees: Pick<Worktrees, 'remove' | 'toolsEnv'>;
  /** Global concurrency leases `tests_run` runs the project check under. */
  readonly leases?: LeaseClient;
  readonly reminders: Pick<ReminderEngine, 'set' | 'list' | 'cancel' | 'clearSent'>;
  readonly architecture: Pick<ArchitectureService, 'startAnalyzeAsync' | 'checkDeep'>;
  /** Takes the handover Lead asks of its own chat; an engine that runs no chats has none. */
  readonly handovers?: NonNullable<PipelineToolPlaces['handovers']>;
}

/** Every Lead tool, the drain that ends the project checks they started, and the run of approved cards. */
interface LeadAssembly {
  readonly handlers: Record<string, ToolHandler>;
  drain(): Promise<void>;
  executeApproval(sessionId: string, only?: ReadonlySet<number>): Promise<ApprovalsRun>;
}

/** Composes the six Lead tool modules into one handler map, each reaching the host over the one `bridge`. */
export function assembleLeadTools(places: LeadAssemblyPlaces): LeadAssembly {
  const { conn, blobs, repoDir, bridge, projectId, worktrees, snapshots } = places;
  const now = places.now ?? Date.now;
  const host: HostCall = (call) => bridge.host(call.name, call.input as never);
  const procedures = Object.fromEntries(PROCEDURES.map((name) => [name, (input: never) => places.procedures.answer(name, input)])) as Procedures;
  const approvals = { conn, blobs, bridge, projectId, repoDir, recordsDir: places.recordsDir, pipeline: procedures, post: places.post, snapshots, now };
  const testsJobs = new TestsJobs();
  return {
    handlers: hideFromRemoteSteps(conn, composeTools(
      leadTools(places, procedures),
      architectureTools(procedures, places.architecture),
      reminderTools(places.reminders),
      releaseTools(procedures),
      workspaceTools(procedures),
      workTools(procedures),
      externalTools(procedures),
      pipelineTools({
        conn, repoDir, blobs, projectId, hostInbox: places.hostInbox, recordsDir: places.recordsDir, pipeline: procedures, chats: procedures, host, post: places.post, jobs: testsJobs,
        ...(places.handovers ? { handovers: places.handovers } : {}), ...(places.leases ? { leases: places.leases } : {}),
        ...(places.remoteJobs ? { remoteJobs: places.remoteJobs } : {}), worktrees, now,
      }),
      opsTools({ conn, blobs, repoDir, worktrees, host, procedures, now }),
      { worker_read: workerReadTool({ conn, blobs, pipeline: procedures }), task_done: taskDoneTool(conn, now) },
      hostTools({ conn, bridge, projectId, repoDir, recordsDir: places.recordsDir, snapshots, pipeline: procedures, triggers: procedures, now }),
      approvalTools(approvals),
    )),
    drain: () => testsJobs.drain(),
    executeApproval: (sessionId, only) => executeApproval(approvals, sessionId, only),
  };
}
