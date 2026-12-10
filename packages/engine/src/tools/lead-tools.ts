// The Relay tools the engine serves to its chats' agents through the ToolServer (which still decides, default-deny, who may call which): questions
// put to the owner as cards in the chat, the roadmap read and planned, decisions, reports, designs, files shown, knowledge read and proposed, chat
// history, and the host's agents as it last pushed them. Each answers through the store, procedure or snapshot that already owns its data; the owner's
// next message settles its open questions and runs the approval cards it approved. `assembleLeadTools` composes every Lead tool.
import { isId, readPlan, recordKindOf, recordTitleOf, RPC_CATALOG, SLICE_KINDS, validatePlan, type CardBinding, type RpcHandlerMap, type RpcInput, type RpcName, type RpcOutput, type SliceId } from '@relay-v3/contract';
import { ItemPayloads, RoadmapStore, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { AcpSessionOptions, RelayMcp } from '../acp/session';
import type { RoadmapChange } from '../acp/stream';
import type { Worktrees } from '../git/worktrees';
import { KnowledgeProposals } from '../knowledge/proposals';
import type { PromptAssembler } from '../knowledge/deliver';
import { cdpBrowserDriver } from '../visual-qa/cdp';
import { runVisualQa } from '../visual-qa/runner';
import type { BrowserDriver, TintAttr, ViewportName } from '../visual-qa/types';
import { ChatReads, searchChat } from '../views/chat-reads';
import { settleCards } from '../views/chat-queue';
import { planSource, roadmapMilestone, roadmapPlan } from '../views/plan';
import { knowledgeHandlers, projectHandlers, type KnowledgePlaces } from '../views/project-handlers';
import type { LeaseClient, Snapshots } from '../views/session';
import { agentNamed } from './agents';
import { composeTools, type ToolParts } from './actions';
import { approvalTools, executeApproval, type ApprovalsRun } from './approval-tools';
import { coordTools } from './coord-tools';
import { hostTools } from './host-tools';
import { opsTools } from './ops-tools';
import { assertSavedRecord, keepRecord } from './records';
import { limitOf, transcriptPage } from './paging';
import { idOf, optionalId, optionalText, pipelineTools, text, workflowSlugOf, type Args, type HostCall } from './pipeline-tools';
import type { HostBridge } from './preview';
import type { ToolCaller, ToolHandler } from './server';
import { TestsJobs } from './tests-jobs';

/** The pipeline and chat procedures Lead's tools act through, as the owner's window calls them. */
const PROCEDURES = ['pipeline.build', 'pipeline.stop', 'pipeline.retry', 'pipeline.putBack', 'pipeline.revert', 'pipeline.resolve', 'pipeline.runWorkflow', 'pipeline.abTest', 'release.decide',
  'triggers.list', 'triggers.save', 'triggers.remove', 'triggers.toggle', 'triggers.test', 'triggers.runs', 'triggers.markRead',
  'chat.list', 'chat.transcript', 'chat.inbox', 'chat.send', 'chat.end', 'chat.update'] as const;
type Procedures = Pick<RpcHandlerMap, (typeof PROCEDURES)[number]>;
/** An item for the turn in flight (`AcpSession.post`), shaped as an ACP `session/update`. */
type Update = Readonly<Record<string, unknown>> & { readonly sessionUpdate: string };

interface LeadToolPlaces {
  readonly conn: SqlConnection;
  readonly blobs: BlobStore;
  /** The project's Markdown records: reports and designs are kept beside the roadmap's. */
  readonly recordsDir: string;
  readonly knowledge: KnowledgePlaces;
  /** Writes `update` into chat `sessionId`'s turn in flight; false when it has none. */
  readonly post: (sessionId: string, update: Update) => boolean;
  /** The host's latest pushes (`EngineSession.snapshots`): its subscriptions, workflows and agents. */
  readonly snapshots: () => Readonly<Snapshots>;
  /** The browser `artifact` "visual_qa" drives; the real headless Chromium unless a test hands in its own. */
  readonly visualQaDriver?: BrowserDriver;
  readonly now?: () => number;
}

/** What a turn showed or kept, as a `turn_artifact` notice's text (JSON): the chat draws a turn's together as one card. */
type TurnArtifact = { readonly type: 'file'; readonly path: string; readonly line?: number } | { readonly type: 'report' | 'design' | 'screenshot'; readonly title: string; readonly path: string }
  | { readonly type: 'proposal'; readonly id: string; readonly pack: string; readonly file: string; readonly summary: string };

/** What Lead is told on a fresh thread, before its own instructions. How to use its tools is relay-mcp's `instructions` (`mcpInstructions`), never repeated here. */
const LEAD_FRAMING = `You are Lead, working with the owner in Relay. Your Relay tools (the relay MCP server) and their instructions say how to reach Relay's own data and how to make a change.
If an attached video or audio file has no extracted frames or transcript and you cannot inspect it, say so plainly; never guess.`;

/** At most this many questions in one card, as the owner's card steps through them. */
const MOST_QUESTIONS = 4;
const NOTES_FILE = 'notes.md';
const NEXT_MILESTONE = 'SELECT coalesce(max(position), 0) + 1 AS n FROM milestones';
/** The next `M<n>` code: one past the highest `M`-number in use, read through the code's unique index. */
const NEXT_CODE = "SELECT coalesce(max(CAST(substr(code, 2) AS INTEGER)), 0) + 1 AS n FROM milestones WHERE code GLOB 'M[0-9]*'";
const CURRENT = { slice: 'SELECT state, milestone_id AS milestoneId FROM slices WHERE id = ?', milestone: 'SELECT revision, code FROM milestones WHERE id = ?' } as const;
interface Current { slice: { state: string; milestoneId: string }; milestone: { revision: number; code: string | null } }
/** A slice's plan with its workflow (`?7`: null keeps it, '' clears it), acceptance checks (kept by `check_key`, so their runs stay theirs), tasks (one whose
 * text changed starts undone) and dependencies, written in one transaction: `?1` the slice, `?2` its parts as JSON. Each part statement returns the rows it wrote. */
const SAVE = {
  add: `INSERT INTO slices (id, milestone_id, title, position, slice_kind, spec_markdown, workflow_slug, created_at, updated_at)
    VALUES (?1, ?2, ?3, (SELECT coalesce(max(position), 0) + 1 FROM slices WHERE milestone_id = ?2), coalesce(?4, 'feature'), ?5, nullif(?7, ''), ?6, ?6)
    RETURNING coalesce(workflow_slug, slice_kind) AS slug`,
  edit: `UPDATE slices SET title = ?3, slice_kind = coalesce(?4, slice_kind), spec_markdown = ?5, workflow_slug = iif(?7 IS NULL, workflow_slug, nullif(?7, '')),
    revision = revision + 1, updated_at = ?6 WHERE id = ?1 RETURNING coalesce(workflow_slug, slice_kind) AS slug`,
  dropChecks: "DELETE FROM acceptance_checks WHERE slice_id = ?1 AND check_key NOT IN (SELECT value ->> 'id' FROM json_each(?2)) RETURNING id",
  keepChecks: `INSERT INTO acceptance_checks (slice_id, check_key, position, text, proof)
    SELECT ?1, value ->> 'id', key + 1, value ->> 'text', value ->> 'proof' FROM json_each(?2) WHERE true
    ON CONFLICT (slice_id, check_key) DO UPDATE SET position = excluded.position, text = excluded.text, proof = excluded.proof RETURNING id`,
  dropTasks: "DELETE FROM slice_checklist WHERE slice_id = ?1 AND text IS NOT (?2 ->> ('$[' || (position - 1) || ']')) RETURNING id",
  addTasks: `INSERT INTO slice_checklist (slice_id, position, text) SELECT ?1, key + 1, value FROM json_each(?2)
    WHERE key + 1 NOT IN (SELECT position FROM slice_checklist WHERE slice_id = ?1) RETURNING id`,
  dropDeps: 'DELETE FROM slice_dependencies WHERE slice_id = ?1 AND depends_on_id NOT IN (SELECT value FROM json_each(?2))',
  addDeps: 'INSERT OR IGNORE INTO slice_dependencies (slice_id, depends_on_id) SELECT ?1, value FROM json_each(?2)',
} as const;
const ADD_DECISION = `INSERT INTO decisions (id, milestone_id, n, sentence, reason, created_at)
  SELECT ?1, ?2, coalesce(max(n), 0) + 1, ?3, ?4, ?5 FROM decisions WHERE milestone_id = ?2 RETURNING id, n`;
const DECISIONS = `SELECT id AS decisionId, n, sentence, reason, investigation_id AS investigationId, created_at AS at
  FROM decisions WHERE milestone_id = ? ORDER BY n`;
const MISSING_SLICES = 'SELECT value AS id FROM json_each(?) WHERE value NOT IN (SELECT id FROM slices)';
/** Whether slice `?2` is reached from the slices `?1` lists, following what each depends on: a cycle if it became their dependent. */
const REACHES = `WITH RECURSIVE reach(id) AS (SELECT value FROM json_each(?1)
  UNION SELECT d.depends_on_id FROM slice_dependencies AS d JOIN reach AS r ON d.slice_id = r.id) SELECT 1 AS yes FROM reach WHERE id = ?2 LIMIT 1`;
/** The owner's messages in turn `?`, through `items_turn`. */
const TURN_MESSAGES = "SELECT id FROM items WHERE turn_id = ? AND kind = 'user_message' ORDER BY ordinal";

/** `deps` as `slice` `save` takes it: absent, or a list of distinct slice ids. */
function depsOf({ deps }: Args): string[] | undefined {
  if (deps !== undefined && (!Array.isArray(deps) || !deps.every((dep) => typeof dep === 'string' && isId('slice', dep)))) throw new Error('deps must be a list of slice ids');
  return deps === undefined ? undefined : [...new Set(deps as string[])];
}

/** `args` checked as procedure `name` takes them, so a tool and the owner's screen accept the same thing. */
const input = <N extends RpcName>(name: N, args: Args): RpcInput<N> => RPC_CATALOG[name].input.parse(args) as RpcInput<N>;

/**
 * A path shaped like a saved record (a design "designs/x.html", a report "reports/x.md", a Visual QA screenshot "qa/x.png"), loosely: one that
 * climbs or nests must still be refused as no saved record (`assertSavedRecord`), never shown as a plain repository file.
 */
const LOOKS_LIKE_RECORD = /^(?:designs\/.+\.html|reports\/.+\.md|qa\/.+\.png)$/;
/** Visual QA screenshots are kept in this folder of the records. */
const QA_DIR = 'qa';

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

/** Lead's role for a fresh thread: its framing, then agent `agentName`'s own instructions as the host last pushed them (if any). */
export const leadRole = (agentName: string, agents: Snapshots['agents']): string =>
  [LEAD_FRAMING, agentNamed(agents, agentName)?.instructions.trim()].filter(Boolean).join('\n\n');

function leadTools(places: LeadToolPlaces): ToolParts {
  const { conn, knowledge } = places;
  const now = places.now ?? Date.now;
  const packs = knowledgeHandlers(conn, knowledge, now);
  const proposals = new KnowledgeProposals(conn, now);
  const reads = new ChatReads(conn, (hash) => places.blobs.read(hash));
  const readPack = (pack: string, file?: string) => {
    const read = packs['knowledge.read'];
    if (!read) throw new Error('this engine has no knowledge packs');
    return read(file === undefined ? { pack } : { pack, file });
  };
  /** Adds `artifact` to the card of the caller's turn in flight; false when it has none (a worker outside any chat turn). */
  const showArtifact = (caller: ToolCaller, artifact: TurnArtifact, extra: Readonly<Record<string, unknown>> = {}): boolean =>
    places.post(caller.sessionId, { sessionUpdate: 'notice', noticeKind: 'turn_artifact', text: JSON.stringify(artifact), ...extra });
  /** Keeps a report (Markdown) or design (HTML) in the project's records folder, shown on the turn's card. */
  const keep = async (type: 'report' | 'design', args: Args, caller: ToolCaller): Promise<{ path: string }> => {
    const title = text(args, 'title');
    const path = await keepRecord(places.recordsDir, type, title, text(args, type === 'report' ? 'markdown' : 'html'));
    showArtifact(caller, { type, title, path });
    return { path };
  };
  /** Checks and screenshots `target` in a real browser; each capture is kept in the records' `qa/` folder and shown on the turn's card (nowhere outside a chat turn, the run standing). */
  const visualQa: ToolHandler = async (args, caller) => {
    const driver = places.visualQaDriver ?? cdpBrowserDriver();
    // the runner validates every value, so a bad viewport, tint or selector comes back as its `invalid_request` result
    const title = optionalText(args, 'title');
    const selector = optionalText(args, 'waitForSelector');
    const target = text(args, 'target');
    // a saved design ("designs/x.html", as `save_design` answers) lives in the records, not the repo; the runner still keeps it inside that root
    const root = target.startsWith('designs/') && LOOKS_LIKE_RECORD.test(target) ? places.recordsDir : places.knowledge.repoDir;
    const result = await runVisualQa({
      target, root, outDir: join(places.recordsDir, QA_DIR),
      ...(title === undefined ? {} : { title }),
      ...(args.viewports === undefined ? {} : { viewports: args.viewports as ViewportName[] }),
      ...(args.tints === undefined ? {} : { tints: args.tints as string[] }),
      ...(args.tintAttr === undefined ? {} : { tintAttr: args.tintAttr as TintAttr }),
      ...(args.fullPage === undefined ? {} : { fullPage: args.fullPage === true }),
      ...(selector === undefined ? {} : { waitForSelector: selector }),
    }, driver);
    if (!result.ok) return result;
    const captures = result.captures.map(({ viewport, tint, file }) => ({ viewport, tint, path: `${QA_DIR}/${basename(file)}` }));
    for (const { path } of captures) showArtifact(caller, { type: 'screenshot', title: recordTitleOf(path), path });
    return { ok: true, captures, issues: result.issues };
  };
  /** A proposal waits for the owner: its card's notice stays `pending` until `knowledge.resolveProposal` answers it by `proposalId`. */
  const propose = (caller: ToolCaller, proposal: { pack: string; file: string; summary: string; content: string }): { id: string } => {
    const id = randomUUID();
    proposals.propose({ id, agent: caller.role, sessionId: caller.sessionId, ...proposal });
    showArtifact(caller, { type: 'proposal', id, pack: proposal.pack, file: proposal.file, summary: proposal.summary }, { state: 'pending', proposalId: id });
    return { id };
  };
  const proposeFile: ToolHandler = (args, caller) => propose(caller, { pack: text(args, 'pack'), file: text(args, 'file'), summary: text(args, 'summary'), content: text(args, 'content') });

  const roadmap = roadmapTools(conn, places.blobs, places.recordsDir, now, (caller, change) => void places.post(caller.sessionId, change), () => places.snapshots().workflows);
  return {
    ...roadmap,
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
        if (LOOKS_LIKE_RECORD.test(path)) await assertSavedRecord(places.recordsDir, path);
        const kind = recordKindOf(path);
        const card: TurnArtifact = kind
          ? { type: kind, title: optionalText(args, 'title') ?? recordTitleOf(path), path }
          : { type: 'file', path, ...(line === undefined ? {} : { line: Number(line) }) };
        if (!showArtifact(caller, card)) throw new Error('show_file is only for a chat turn under way');
        return { shown };
      },
      write_report: (args, caller) => keep('report', args, caller),
      save_design: (args, caller) => keep('design', args, caller),
      visual_qa: visualQa,
    },
    /** A bounded page of this chat, newest last, with the cursor to the page before it; or its newest matches of `query`. */
    chat_history: (args, caller) => {
      const query = optionalText(args, 'query');
      if (query === undefined) return transcriptPage(reads, caller.sessionId, args);
      // A match names its ordinal: reading with `before` just past it shows its context.
      if (args.before !== undefined) throw new Error('before pages the latest messages, not a search: read with before set past a match\'s ordinal instead');
      return searchChat(conn, input('chat.search', { sessionId: caller.sessionId, query, limit: limitOf(args) }));
    },
    knowledge_read: { pack: (args) => { const { pack, file } = input('knowledge.read', args); return readPack(pack, file); } },
    knowledge: {
      /** Proposes a whole pack file (`file`, `summary`, `content`), or the pack's notes with `note` added as their last line. */
      propose: async (args, caller) => {
        if (args.note === undefined) return proposeFile(args, caller);
        if (['file', 'summary', 'content'].some((key) => args[key] !== undefined)) throw new Error('propose takes a note, or a file with its summary and content: not both');
        const note = text(args, 'note').trim();
        // Only a pack that exists is named, so its folder is one `loadPacks` found.
        const { pack } = await readPack(text(args, 'pack'));
        const notes = (await notesOf(join(knowledge.dir, pack))).trimEnd();
        return propose(caller, { pack, file: NOTES_FILE, summary: note, content: `${notes}${notes === '' ? '' : '\n'}- ${note}\n` });
      },
    },
  };
}

/** The roadmap tools: the plan (filtered as asked), one slice or milestone in full, and milestones, slices and decisions saved. A new milestone takes the next
 * `M<n>` code; a slice's plan must be valid, its workflow one the host has, its `deps` exist and make no cycle, or nothing is written. Each save (by id: an
 * edit) is posted to the caller's turn as a `roadmap_change`: nowhere outside one, the write standing. */
function roadmapTools(conn: SqlConnection, blobs: BlobStore, recordsDir: string, now: () => number, changed: (caller: ToolCaller, change: RoadmapChange) => void, workflows: () => Snapshots['workflows']): ToolParts {
  const roadmap = new RoadmapStore(conn, now);
  const project = projectHandlers(conn, now, blobs, recordsDir);
  const count = (sql: string, ...params: string[]): number => (conn.prepare(sql).get(...params) as { n: number }).n;
  const current = <K extends keyof Current>(kind: K, of: string): Current[K] => {
    const row = conn.prepare(CURRENT[kind]).get(of) as Current[K] | undefined;
    if (!row) throw new Error(`No ${kind} ${of}`);
    return row;
  };
  /** Archives milestone `milestoneId` or brings it back, as the owner's roadmap does. */
  const archive = async (args: Args, archived: boolean): Promise<{ milestoneId: string; archived: boolean }> => {
    const { milestoneId } = input('roadmap.archiveMilestone', { milestoneId: args.milestoneId, archived });
    await project['roadmap.archiveMilestone']({ milestoneId, archived });
    return { milestoneId, archived };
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
    const missing = (conn.prepare(MISSING_SLICES).all(JSON.stringify(deps)) as { id: string }[]).map((row) => row.id);
    if (missing.length > 0) throw new Error(`deps name no slice of this project: ${missing.join(', ')}`);
    if (conn.prepare(REACHES).get(JSON.stringify(deps), sliceId)) throw new Error(`deps would make slice ${sliceId} depend on itself`);
  };
  /** Runs a slice save's part statements on `sliceId` with `parts`, announcing each `table` row they wrote. */
  const saveParts = (table: string, sliceId: string, parts: unknown, ...statements: string[]): void => {
    for (const sql of statements) for (const { id } of conn.prepare(sql).all(sliceId, JSON.stringify(parts)) as { id: number }[]) conn.changed(table, id);
  };

  return {
    roadmap: {
      /** The plan; only milestone `milestoneId`, or only slices in `state`, when asked; released and archived milestones only when asked or named. */
      status: (args) => {
        const only = optionalId(args, 'milestoneId', 'milestone');
        const state = optionalText(args, 'state');
        const archived = args.includeArchived === true ? 'all' : 'active';
        const found = only === undefined
          ? roadmapPlan(conn, archived, () => planSource(conn).load()).milestones
          : [roadmapMilestone(conn, only)].filter((each) => each !== undefined);
        const shown = found
          .filter((each) => only !== undefined || args.includeShipped === true || each.archivedAt != null || each.status !== 'shipped')
          .map((each) => (state === undefined ? each : { ...each, slices: each.slices.filter((slice) => slice.state === state) }))
          .filter((each) => state === undefined || each.slices.length > 0);
        return { milestones: shown };
      },
      /** A slice's plan with where it stands. */
      slice: async (args) => {
        const { sliceId } = input('roadmap.item', { target: 'slice', sliceId: args.sliceId }) as { sliceId: SliceId };
        return { ...(await project['roadmap.item']({ target: 'slice', sliceId })), ...(await project['pipeline.slice']({ sliceId })) };
      },
      /** A milestone with its code, purpose, status, slices and decisions. */
      milestone: (args) => {
        const { milestoneId } = input('roadmap.item', { target: 'milestone', milestoneId: args.milestoneId }) as { milestoneId: string };
        const found = roadmapMilestone(conn, milestoneId);
        if (!found) throw new Error(`No milestone ${milestoneId}`);
        return { ...found, decisions: conn.prepare(DECISIONS).all(milestoneId) };
      },
    },
    milestone: {
      save: (args, caller) => {
        const title = text(args, 'title');
        const goal = optionalText(args, 'purpose');
        const existing = optionalId(args, 'milestoneId', 'milestone');
        const milestoneId = existing ?? randomUUID();
        const was = existing === undefined ? undefined : current('milestone', existing);
        const code = was ? was.code : `M${count(NEXT_CODE)}`;
        if (was) roadmap.updateMilestone(milestoneId, was.revision, { title, ...(goal === undefined ? {} : { goal }) });
        else roadmap.addMilestone({ id: milestoneId, ...(code === null ? {} : { code }), title, position: count(NEXT_MILESTONE), ...(goal === undefined ? {} : { goal }) });
        changed(caller, { sessionUpdate: 'roadmap_change', entity: 'milestone', milestoneId, op: was ? 'edited' : 'created', code, title });
        return was ? { milestoneId } : { milestoneId, code };
      },
      ...attachments('milestone'),
      archive: (args) => archive(args, true),
      unarchive: (args) => archive(args, false),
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
      /** Saves a planned slice whose plan is valid, with its checks, tasks and deps, or nothing at all. */
      save: (args, caller) => {
        const [title, plan] = [text(args, 'title'), text(args, 'plan')];
        const kind = optionalText(args, 'kind') ?? null;
        if (kind !== null && !(SLICE_KINDS as readonly string[]).includes(kind)) throw new Error(`kind must be one of ${SLICE_KINDS.join(', ')}`);
        const valid = validatePlan(plan);
        if (!valid.ok) throw new Error(`The plan is not saved: ${valid.errors.join(' ')}`);
        const [{ checkItems, tasks }, deps, workflow] = [readPlan(plan), depsOf(args), workflowSlugOf(args, workflows())];
        const existing = optionalId(args, 'sliceId', 'slice');
        const sliceId = existing ?? randomUUID();
        const { milestoneId, slug } = conn.transaction(() => {
          const was = existing === undefined ? undefined : current('slice', existing);
          if (was && was.state !== 'planned') throw new Error(`Slice ${sliceId} is ${was.state}: only a planned slice can be changed; add a new slice that follows it`);
          const owner = was?.milestoneId ?? optionalId(args, 'milestoneId', 'milestone');
          if (owner === undefined) throw new Error('a new slice needs the milestoneId it belongs to');
          if (deps !== undefined) checkDeps(sliceId, deps);
          const saved = conn.prepare(was ? SAVE.edit : SAVE.add).get(sliceId, owner, title, kind, plan, now(), workflow ?? null) as { slug: string };
          saveParts('acceptance_checks', sliceId, checkItems, SAVE.dropChecks, SAVE.keepChecks);
          saveParts('slice_checklist', sliceId, tasks, SAVE.dropTasks, SAVE.addTasks);
          if (deps !== undefined) saveParts('slice_dependencies', sliceId, deps, SAVE.dropDeps, SAVE.addDeps);
          conn.changed('slices', sliceId);
          conn.changed('milestones', owner);
          return { milestoneId: owner, slug: saved.slug };
        });
        changed(caller, { sessionUpdate: 'roadmap_change', entity: 'slice', sliceId, milestoneId, title, op: existing === undefined ? 'created' : 'edited', workflowSlug: slug });
        return { sliceId, checks: valid.checks, tasks: valid.tasks };
      },
    },
  };
}

/** The notes a pack folder holds now; empty when it has none yet. */
const notesOf = (packDir: string): Promise<string> => readFile(join(packDir, NOTES_FILE), 'utf8')
  .catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? '' : Promise.reject(error)));

/**
 * Settles chat `sessionId`'s open cards that turn `turnId`'s answer cards name (`settleCards`; a card the owner answered while Lead was still
 * replying was settled as it was sent, so this finds it settled); a plain message settles none. Then `execute` runs approved cards, once each, saying what ran.
 */
export async function settleQuestions(
  conn: SqlConnection, blobs: BlobStore, sessionId: string, turnId: number, now: () => number,
  execute?: (sessionId: string, only: ReadonlySet<number>) => Promise<ApprovalsRun>,
): Promise<ApprovalsRun> {
  const payloads = new ItemPayloads(conn, blobs, now);
  const messages = conn.prepare(TURN_MESSAGES).all(turnId) as { id: number }[];
  const answering = new Set<number>();
  for (const { id } of messages) {
    const { answers } = JSON.parse(payloads.read(id) ?? '{}') as { answers?: Record<string, unknown> };
    if (!answers || Object.keys(answers).length === 0) continue;
    settleCards(conn, blobs, sessionId, answers, now, id);
    answering.add(id);
  }
  // Only the cards this turn's own answer messages settled run in it: a plain message's turn runs none, even one the owner approved meanwhile.
  return execute && answering.size > 0 ? execute(sessionId, answering) : { note: '', ran: [] };
}

/** Where every Lead tool reaches what it works on: the places of each of the six tool modules. */
interface LeadAssemblyPlaces extends LeadToolPlaces {
  readonly bridge: HostBridge;
  /** The project this engine serves. */
  readonly projectId: string;
  /** Answers a procedure as the server's call would be (`EngineSession.answer`): the pipeline's and the chats'. */
  readonly procedures: { answer<N extends RpcName>(name: N, input: RpcInput<N>): Promise<RpcOutput<N>> };
  readonly worktrees: Pick<Worktrees, 'createBuild' | 'remove' | 'removeForRun'>;
  readonly spawn: AcpSessionOptions['spawn'];
  readonly tools: RelayMcp;
  /** Told once mail for a session is kept. */
  readonly onMail: (sessionId: string) => void;
  /** Makes each worker's prompt from the rules and packs (`promptAssembler`). */
  readonly assemble?: PromptAssembler;
  /** Global concurrency leases each coordinated worker runs under. */
  readonly leases?: LeaseClient;
  /** Told of a target an approval changed where the database cannot announce it (`EngineSession.reconcileCards`). */
  readonly onTargetChanged?: (binding: CardBinding) => void;
}

/** Every Lead tool, the drain that ends the workers they started, and the run of approved cards. */
interface LeadAssembly {
  readonly handlers: Record<string, ToolHandler>;
  drain(): Promise<void>;
  /** Kills the coordinated worker of a dispatch the watchdog reaped, and tells its coordinator. */
  abortDispatch(dispatchId: string, reason: string): void;
  executeApproval(sessionId: string, only?: ReadonlySet<number>): Promise<ApprovalsRun>;
}

/** Composes the six Lead tool modules into one handler map, each reaching the host over the one `bridge`. */
export function assembleLeadTools(places: LeadAssemblyPlaces): LeadAssembly {
  const { conn, blobs, knowledge, bridge, projectId, worktrees, snapshots } = places;
  const now = places.now ?? Date.now;
  const host: HostCall = (call) => bridge.host(call.name, call.input as never);
  const repoDir = knowledge.repoDir;
  const procedures = Object.fromEntries(PROCEDURES.map((name) => [name, (input: never) => places.procedures.answer(name, input)])) as Procedures;
  const approvals = { conn, blobs, bridge, projectId, repoDir, knowledgeDir: knowledge.dir, pipeline: procedures, post: places.post, snapshots, onTargetChanged: places.onTargetChanged, now };
  const coord = coordTools({ conn, blobs, repoDir, worktrees, spawn: places.spawn, tools: places.tools, snapshots, onMail: places.onMail, ...(places.assemble ? { assemble: places.assemble } : {}), ...(places.leases ? { leases: places.leases } : {}), now });
  const testsJobs = new TestsJobs();
  return {
    handlers: composeTools(
      leadTools(places),
      pipelineTools({ conn, repoDir, blobs, knowledgeDir: knowledge.dir, pipeline: procedures, chats: procedures, workers: coord, host, post: places.post, jobs: testsJobs, ...(places.leases ? { leases: places.leases } : {}), now }),
      opsTools({ conn, knowledge, worktrees, host, snapshots, now }),
      coord.handlers,
      hostTools({ conn, bridge, projectId, repoDir, snapshots, pipeline: procedures, triggers: procedures, now }),
      approvalTools(approvals),
    ),
    drain: async () => { await Promise.all([coord.drain(), testsJobs.drain()]); },
    abortDispatch: (dispatchId, reason) => coord.abortDispatch(dispatchId, reason),
    executeApproval: (sessionId, only) => executeApproval(approvals, sessionId, only),
  };
}
