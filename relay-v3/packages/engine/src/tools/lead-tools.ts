// The Relay tools the engine serves to its chats' agents through the ToolServer (which still decides, default-deny, who may call which): questions
// put to the owner as cards in the chat, the roadmap read and planned, decisions, reports, designs, files shown, knowledge read and proposed, chat
// history, and the host's agents as it last pushed them. Each answers through the store, procedure or snapshot that already owns its data; the owner's
// next message settles its open questions and runs the approval cards it approved. `assembleLeadTools` composes every Lead tool.
import { isId, readPlan, RPC_CATALOG, SLICE_KINDS, validatePlan, type RpcHandlerMap, type RpcInput, type RpcName, type RpcOutput } from '@relay-v3/contract';
import { ItemPayloads, RoadmapStore, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AcpSessionOptions } from '../acp/session';
import type { RoadmapChange } from '../acp/stream';
import type { Worktrees } from '../git/worktrees';
import { KnowledgeProposals } from '../knowledge/proposals';
import type { PromptAssembler } from '../knowledge/deliver';
import { ChatReads, searchChat } from '../views/chat-reads';
import { planSource } from '../views/plan';
import { knowledgeHandlers, projectHandlers, type KnowledgePlaces } from '../views/project-handlers';
import type { LeaseClient, Snapshots } from '../views/session';
import { approvalTools, executeApproval, type ApprovalsRun } from './approval-tools';
import { coordTools } from './coord-tools';
import { hostTools } from './host-tools';
import { opsTools } from './ops-tools';
import { optionalId, optionalText, pipelineTools, text, workflowSlugOf, type Args, type HostCall } from './pipeline-tools';
import type { HostBridge } from './preview';
import type { ToolCaller, ToolHandler } from './server';

type Milestone = RpcOutput<'roadmap.get'>['milestones'][number];
/** The pipeline and chat procedures Lead's tools act through, as the owner's window calls them. */
const PROCEDURES = ['pipeline.build', 'pipeline.stop', 'pipeline.retry', 'pipeline.putBack', 'pipeline.revert', 'pipeline.resolve', 'release.decide',
  'chat.list', 'chat.transcript', 'chat.inbox', 'chat.send', 'chat.end'] as const;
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
  readonly now?: () => number;
}

/** What a turn showed or kept, as a `turn_artifact` notice's text (JSON): the chat draws a turn's together as one card. */
type TurnArtifact = { readonly type: 'file'; readonly path: string; readonly line?: number } | { readonly type: 'report' | 'design'; readonly title: string; readonly path: string }
  | { readonly type: 'proposal'; readonly id: string; readonly pack: string; readonly file: string; readonly summary: string };

/** What Lead is told on a fresh thread, before its own instructions: the words the owner uses name Relay's data, not the runner's. */
const LEAD_FRAMING = `You are Lead, working with the owner in Relay. Here "workflows", "subscriptions", "agents", "roadmap" and "slices" always mean Relay's own screens and data, reached through your Relay tools (the relay MCP server):
ai_tools for workflows and subscriptions, agent_read for agents, roadmap_status and roadmap_item for the roadmap and its slices. They never mean Claude Code's .claude/workflows/ folder or its built-in Workflow tool.
Ask the owner with ask_user. Run read-only diagnostic shell commands (git log, git status, ls, ps, grep, sqlite3 SELECTs, curl of a health check) freely; Relay blocks direct file edits and destructive commands: use
tests_run for checks, command_run to have the owner run a command, a slice for any change. If an attached video or audio file has no extracted frames or transcript and you cannot inspect it, say so plainly; never guess.`;

/** At most this many questions in one card, as the owner's card steps through them. */
const MOST_QUESTIONS = 4;
const NOTES_FILE = 'notes.md';
const NEEDS_OWNER = "UPDATE sessions SET state = 'needs_user', updated_at = ? WHERE id = ? AND ended_at IS NULL";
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
const ADD_DECISION = `INSERT INTO decisions (id, milestone_id, n, sentence, reason, investigation_id, created_at)
  SELECT ?1, ?2, coalesce(max(n), 0) + 1, ?3, ?4, ?5, ?6 FROM decisions WHERE milestone_id = ?2 RETURNING id, n`;
const DECISIONS = `SELECT id AS decisionId, n, sentence, reason, investigation_id AS investigationId, created_at AS at
  FROM decisions WHERE milestone_id = ? ORDER BY n`;
const MISSING_SLICES = 'SELECT value AS id FROM json_each(?) WHERE value NOT IN (SELECT id FROM slices)';
/** Whether slice `?2` is reached from the slices `?1` lists, following what each depends on: a cycle if it became their dependent. */
const REACHES = `WITH RECURSIVE reach(id) AS (SELECT value FROM json_each(?1)
  UNION SELECT d.depends_on_id FROM slice_dependencies AS d JOIN reach AS r ON d.slice_id = r.id) SELECT 1 AS yes FROM reach WHERE id = ?2 LIMIT 1`;
/** The owner's messages in turn `?`, through `items_turn`. */
const TURN_MESSAGES = "SELECT id FROM items WHERE turn_id = ? AND kind = 'user_message' ORDER BY ordinal";
/** Chat `?`'s questions still open (or held in `blobs/`, read to tell), through its item keys, which all begin `question:`. */
const OPEN_QUESTIONS = `SELECT id FROM items WHERE session_id = ? AND item_key >= 'question:' AND item_key < 'question;'
  AND (payload_json IS NULL OR coalesce(json_extract(payload_json, '$.state'), 'open') = 'open') ORDER BY ordinal`;

/** `deps` as `slice_save` takes it: absent, or a list of distinct slice ids. */
function depsOf({ deps }: Args): string[] | undefined {
  if (deps !== undefined && (!Array.isArray(deps) || !deps.every((dep) => typeof dep === 'string' && isId('slice', dep)))) throw new Error('deps must be a list of slice ids');
  return deps === undefined ? undefined : [...new Set(deps as string[])];
}

/** `args` checked as procedure `name` takes them, so a tool and the owner's screen accept the same thing. */
const input = <N extends RpcName>(name: N, args: Args): RpcInput<N> => RPC_CATALOG[name].input.parse(args) as RpcInput<N>;

/** A file name for `title`: lowercase words joined by dashes. */
const fileName = (title: string, extension: string): string =>
  `${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'untitled'}.${extension}`;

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

/** Lead's role for a fresh thread (`withLeadRole` puts it before the first prompt): its framing, then agent `agentName`'s own instructions as the host last pushed them (if any). */
export const leadRole = (agentName: string, agents: Snapshots['agents']): string =>
  [LEAD_FRAMING, agents?.find((agent) => agent.name.toLowerCase() === agentName.toLowerCase())?.instructions.trim()].filter(Boolean).join('\n\n');
export const withLeadRole = (prompt: string, agentName: string, agents: Snapshots['agents']): string => `${leadRole(agentName, agents)}\n\n${prompt}`;

function leadTools(places: LeadToolPlaces): Record<string, ToolHandler> {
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
    const [folder, extension, body] = type === 'report' ? ['reports', 'md', 'markdown'] : ['designs', 'html', 'html'];
    const title = text(args, 'title');
    const name = fileName(title, extension);
    await mkdir(join(places.recordsDir, folder), { recursive: true });
    await writeFile(join(places.recordsDir, folder, name), text(args, body));
    showArtifact(caller, { type, title, path: `${folder}/${name}` });
    return { path: `${folder}/${name}` };
  };
  /** A proposal waits for the owner: its card's notice stays `pending` until `knowledge.resolveProposal` answers it by `proposalId`. */
  const propose = (caller: ToolCaller, proposal: { pack: string; file: string; summary: string; content: string }): { id: string } => {
    const id = randomUUID();
    proposals.propose({ id, agent: caller.role, sessionId: caller.sessionId, ...proposal });
    showArtifact(caller, { type: 'proposal', id, pack: proposal.pack, file: proposal.file, summary: proposal.summary }, { state: 'pending', proposalId: id });
    return { id };
  };
  const proposeFile: ToolHandler = (args, caller) => propose(caller, { pack: text(args, 'pack'), file: text(args, 'file'), summary: text(args, 'summary'), content: text(args, 'content') });

  return {
    /** Puts the questions to the owner as one card in the chat, and marks the chat as needing them. */
    ask_user: (args, caller) => {
      const questions = questionsOf(args);
      if (!places.post(caller.sessionId, questions[0] as Update)) throw new Error('ask_user is only for a chat turn under way');
      for (const question of questions.slice(1)) places.post(caller.sessionId, question);
      conn.transaction(() => Number(conn.prepare(NEEDS_OWNER).run(now(), caller.sessionId).changes) > 0 && conn.changed('sessions', caller.sessionId));
      return { asked: questions.length, next: 'End your turn now: the owner\'s answers arrive as your next message.' };
    },
    show_file: (args, caller) => {
      const shown = text(args, 'path');
      const [, path = shown, line] = /^(.+):(\d+)$/.exec(shown) ?? []; // `src/app.ts:42` opens at its line
      if (!showArtifact(caller, { type: 'file', path, ...(line === undefined ? {} : { line: Number(line) }) })) throw new Error('show_file is only for a chat turn under way');
      return { shown };
    },
    ...roadmapTools(conn, places.blobs, now, (caller, change) => void places.post(caller.sessionId, change), () => places.snapshots().workflows),
    write_report: (args, caller) => keep('report', args, caller), save_design: (args, caller) => keep('design', args, caller),
    chat_history: (args, caller) => {
      const query = optionalText(args, 'query');
      const limit = args.limit as number | undefined;
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new Error('limit must be a whole number of at least 1');
      if (query === undefined) return reads.transcript(caller.sessionId, undefined, limit);
      return searchChat(conn, input('chat.search', { sessionId: caller.sessionId, query, ...(limit === undefined ? {} : { limit }) }));
    },
    knowledge_get: (args) => { const { pack, file } = input('knowledge.read', args); return readPack(pack, file); },
    /** Proposes a whole pack file (`file`, `summary`, `content`), or the pack's notes with `note` added as their last line. */
    propose_note: async (args, caller) => {
      if (args.note === undefined) return proposeFile(args, caller);
      if (['file', 'summary', 'content'].some((key) => args[key] !== undefined)) throw new Error('propose_note takes a note, or a file with its summary and content: not both');
      const note = text(args, 'note').trim();
      // Only a pack that exists is named, so its folder is one `loadPacks` found.
      const { pack } = await readPack(text(args, 'pack'));
      const notes = (await notesOf(join(knowledge.dir, pack))).trimEnd();
      return propose(caller, { pack, file: NOTES_FILE, summary: note, content: `${notes}${notes === '' ? '' : '\n'}- ${note}\n` });
    },
    /** Every agent (name, role, whether it only looks), or agent `name` in full. */
    agent_read: (args) => {
      const agents = places.snapshots().agents;
      if (agents === null) throw new Error('the host has not sent its agents yet');
      const name = optionalText(args, 'name');
      if (name === undefined) return { agents: agents.map(({ name: agent, role, readOnly }) => ({ name: agent, role, readOnly })) };
      const agent = agents.find((each) => each.name === name);
      if (!agent) throw new Error(`No agent ${name}`);
      return agent;
    },
  };
}

/** The roadmap tools: the plan (filtered as asked), one slice or milestone in full, and milestones, slices and decisions saved. A new milestone takes the next
 * `M<n>` code; a slice's plan must be valid, its workflow one the host has, its `deps` exist and make no cycle, or nothing is written. Each save (by id: an
 * edit) is posted to the caller's turn as a `roadmap_change`: nowhere outside one, the write standing. */
function roadmapTools(conn: SqlConnection, blobs: BlobStore, now: () => number, changed: (caller: ToolCaller, change: RoadmapChange) => void, workflows: () => Snapshots['workflows']): Record<string, ToolHandler> {
  const roadmap = new RoadmapStore(conn, now);
  const project = projectHandlers(conn, now, blobs);
  const count = (sql: string, ...params: string[]): number => (conn.prepare(sql).get(...params) as { n: number }).n;
  const current = <K extends keyof Current>(kind: K, of: string): Current[K] => {
    const row = conn.prepare(CURRENT[kind]).get(of) as Current[K] | undefined;
    if (!row) throw new Error(`No ${kind} ${of}`);
    return row;
  };
  /** Milestone `of` as the plan shows it, read alone through the plan's own milestone read; undefined when there is none. */
  const milestone = (of: string): Milestone | undefined =>
    planSource(conn).update({ milestones: [] }, new Map([['milestones', new Set([of])]])).milestones[0];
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
    /** The plan; only milestone `milestoneId`, or only slices in `state`, when asked; released milestones only when asked or named. */
    roadmap_status: (args) => {
      const only = optionalId(args, 'milestoneId', 'milestone');
      const state = optionalText(args, 'state');
      const found = only === undefined ? planSource(conn).load().milestones : [milestone(only)].filter((each) => each !== undefined);
      const shown = found
        .filter((each) => only !== undefined || args.includeShipped === true || each.status !== 'shipped')
        .map((each) => (state === undefined ? each : { ...each, slices: each.slices.filter((slice) => slice.state === state) }))
        .filter((each) => state === undefined || each.slices.length > 0);
      return { milestones: shown };
    },
    /** A slice's plan with where it stands; a milestone with its code, purpose, status, slices and decisions. */
    roadmap_item: async (args) => {
      const target = input('roadmap.item', args);
      if (target.target === 'slice') return { ...(await project['roadmap.item'](target)), ...(await project['pipeline.slice']({ sliceId: target.sliceId })) };
      const found = milestone(target.milestoneId);
      if (!found) throw new Error(`No milestone ${target.milestoneId}`);
      return { ...found, decisions: conn.prepare(DECISIONS).all(target.milestoneId) };
    },
    milestone_save: (args, caller) => {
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
    /** Saves a planned slice whose plan is valid, with its checks, tasks and deps, or nothing at all. */
    slice_save: (args, caller) => {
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
    decision_save: (args) => {
      const milestoneId = optionalId(args, 'milestoneId', 'milestone');
      if (milestoneId === undefined) throw new Error('milestoneId is needed');
      const investigationId = optionalText(args, 'investigationId') ?? null;
      return conn.transaction(() => {
        const row = conn.prepare(ADD_DECISION).get(randomUUID(), milestoneId, text(args, 'sentence'), text(args, 'reason'), investigationId, now()) as { id: string; n: number };
        conn.changed('decisions', row.id);
        return { decisionId: row.id, n: row.n };
      });
    },
  };
}

/** The notes a pack folder holds now; empty when it has none yet. */
const notesOf = (packDir: string): Promise<string> => readFile(join(packDir, NOTES_FILE), 'utf8')
  .catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? '' : Promise.reject(error)));

/** What the owner's card sent for question `title`: its written or picked answer, then its files; null when neither. */
function answerTo(answers: Readonly<Record<string, unknown>>, title: string): string | null {
  const filled = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
  const said = answers[title];
  const files = answers[`${title}.files`];
  const parts = [...(filled(said) ? [said] : []), ...(filled(files) ? [`Attached files:\n${files}`] : [])];
  return parts.length === 0 ? null : parts.join('\n\n');
}

/** What settling leaves of a question of `kind` its card sent `answer` for: answered, skipped, or (null) open, as an approval card stays when another was answered. */
const settled = (kind: unknown, answer: string | null, carded: boolean): string | null => (answer !== null ? 'answered' : kind === 'approval' && carded ? null : 'skipped');

/** Settles chat `sessionId`'s open questions with what turn `turnId`'s owner message sent, as `settled` says; then `execute` runs approved cards, once each, saying what ran. */
export async function settleQuestions(
  conn: SqlConnection, blobs: BlobStore, sessionId: string, turnId: number, now: () => number, execute?: (sessionId: string) => Promise<ApprovalsRun>,
): Promise<ApprovalsRun> {
  const payloads = new ItemPayloads(conn, blobs, now);
  const open = conn.prepare(OPEN_QUESTIONS).all(sessionId) as { id: number }[];
  const messages = open.length === 0 ? [] : conn.prepare(TURN_MESSAGES).all(turnId) as { id: number }[];
  const answers: Record<string, unknown> = Object.assign({}, ...messages.map(({ id }) => (JSON.parse(payloads.read(id) ?? '{}') as { answers?: Record<string, unknown> }).answers));
  const carded = Object.keys(answers).length > 0;
  for (const { id: itemId } of open) {
    const question = JSON.parse(payloads.read(itemId) ?? '{}') as { title?: unknown; state?: unknown; questionKind?: unknown };
    const answer = answerTo(answers, String(question.title));
    const state = (question.state ?? 'open') === 'open' ? settled(question.questionKind, answer, carded) : null;
    if (state !== null) payloads.write(itemId, JSON.stringify({ ...question, state, answer }));
  }
  return execute ? execute(sessionId) : { note: '', ran: [] };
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
  readonly tools: AcpSessionOptions['tools'];
  /** Told once mail for a session is kept. */
  readonly onMail: (sessionId: string) => void;
  /** Makes each worker's prompt from the rules and packs (`promptAssembler`). */
  readonly assemble?: PromptAssembler;
  /** Global concurrency leases each coordinated worker runs under. */
  readonly leases?: LeaseClient;
}

/** Every Lead tool, the drain that ends the workers they started, and the run of approved cards. */
interface LeadAssembly {
  readonly handlers: Record<string, ToolHandler>;
  drain(): Promise<void>;
  /** Kills the coordinated worker of a dispatch the watchdog reaped, and tells its coordinator. */
  abortDispatch(dispatchId: string, reason: string): void;
  executeApproval(sessionId: string): Promise<ApprovalsRun>;
}

/** Composes the six Lead tool modules into one handler map, each reaching the host over the one `bridge`. */
export function assembleLeadTools(places: LeadAssemblyPlaces): LeadAssembly {
  const { conn, blobs, knowledge, bridge, projectId, worktrees, snapshots } = places;
  const now = places.now ?? Date.now;
  const host: HostCall = (call) => bridge.host(call.name, call.input as never);
  const repoDir = knowledge.repoDir;
  const procedures = Object.fromEntries(PROCEDURES.map((name) => [name, (input: never) => places.procedures.answer(name, input)])) as Procedures;
  const approvals = { conn, blobs, bridge, projectId, repoDir, knowledgeDir: knowledge.dir, pipeline: procedures, post: places.post, snapshots, now };
  const coord = coordTools({ conn, blobs, repoDir, worktrees, spawn: places.spawn, tools: places.tools, snapshots, onMail: places.onMail, ...(places.assemble ? { assemble: places.assemble } : {}), ...(places.leases ? { leases: places.leases } : {}), now });
  return {
    handlers: {
      ...leadTools(places),
      ...pipelineTools({ conn, repoDir, blobs, knowledgeDir: knowledge.dir, pipeline: procedures, chats: procedures, workers: coord, host, post: places.post, now }),
      ...opsTools({ conn, knowledge, worktrees, host, snapshots, now }),
      ...coord.handlers,
      ...hostTools({ conn, bridge, projectId, repoDir, snapshots, now }),
      ...approvalTools(approvals),
    },
    drain: () => coord.drain(),
    abortDispatch: (dispatchId, reason) => coord.abortDispatch(dispatchId, reason),
    executeApproval: (sessionId) => executeApproval(approvals, sessionId),
  };
}
