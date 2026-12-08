// The Relay tools the engine serves to its chats' agents through the ToolServer (which still decides, default-deny,
// who may call which): questions put to the owner as cards in the chat, the roadmap read and planned, decisions,
// reports, designs, files shown, knowledge read and proposed, chat history and efficiency, and the host's AI tools,
// workflows and agents as it last pushed them. Each answers through the store, procedure or snapshot that already owns
// its data; the owner's next message to the chat settles its open questions.
import { isId, RPC_CATALOG, SLICE_KINDS, type RpcInput, type RpcName } from '@relay-v3/contract';
import { ItemPayloads, RoadmapStore, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { KnowledgeProposals } from '../knowledge/proposals';
import { ChatReads, searchChat } from '../views/chat-reads';
import { planSource } from '../views/plan';
import { knowledgeHandlers, projectHandlers, type KnowledgePlaces } from '../views/project-handlers';
import type { Snapshots } from '../views/session';
import type { ToolCaller, ToolHandler } from './server';

type Args = Readonly<Record<string, unknown>>;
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

/** What Lead is told on a fresh thread, before its own instructions: the words the owner uses name Relay's data, not the runner's. */
const LEAD_FRAMING = `You are Lead, working with the owner in Relay. Here "workflows", "subscriptions", "agents", "roadmap" and
"slices" always mean Relay's own screens and data, reached through your Relay tools (the relay MCP server): ai_tools for
workflows and subscriptions, agent_read for agents, roadmap_status and roadmap_item for the roadmap and its slices. They
never mean Claude Code's .claude/workflows/ folder or its built-in Workflow tool. Ask the owner with ask_user.`;

/** At most this many questions in one card, as the owner's card steps through them. */
const MOST_QUESTIONS = 4;
const NOTES_FILE = 'notes.md';
const NEEDS_OWNER = "UPDATE sessions SET state = 'needs_user', updated_at = ? WHERE id = ? AND ended_at IS NULL";
const NEXT_SLICE = 'SELECT coalesce(max(position), 0) + 1 AS n FROM slices WHERE milestone_id = ?';
const NEXT_MILESTONE = 'SELECT coalesce(max(position), 0) + 1 AS n FROM milestones';
const REVISION = { slice: 'SELECT revision FROM slices WHERE id = ?', milestone: 'SELECT revision FROM milestones WHERE id = ?' } as const;
const ADD_DECISION = `INSERT INTO decisions (id, milestone_id, n, sentence, reason, investigation_id, created_at)
  SELECT ?1 || '/d' || n, ?1, n, ?2, ?3, ?4, ?5 FROM (SELECT coalesce(max(n), 0) + 1 AS n FROM decisions WHERE milestone_id = ?1)
  RETURNING id`;
/** The owner's messages in turn `?`, through `items_turn`. */
const TURN_MESSAGES = "SELECT id FROM items WHERE turn_id = ? AND kind = 'user_message' ORDER BY ordinal";
/** Chat `?`'s questions still open (or held in `blobs/`, read to tell), through its item keys, which all begin `question:`. */
const OPEN_QUESTIONS = `SELECT id FROM items WHERE session_id = ? AND item_key >= 'question:' AND item_key < 'question;'
  AND (payload_json IS NULL OR coalesce(json_extract(payload_json, '$.state'), 'open') = 'open') ORDER BY ordinal`;

function text(args: Args, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${key} must be a non-empty string`);
  return value;
}

const optionalText = (args: Args, key: string): string | undefined => (args[key] === undefined ? undefined : text(args, key));

function id(args: Args, key: string, kind: 'slice' | 'milestone'): string | undefined {
  const value = optionalText(args, key);
  if (value !== undefined && !isId(kind, value)) throw new Error(`${key} must be a ${kind} id`);
  return value;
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

/**
 * The questions `args` asks: one to MOST_QUESTIONS (as `questions`, or one alone as `question` beside its `options`),
 * each told apart by its wording, which its answer comes back under.
 */
function questionsOf(args: Args): Update[] {
  const asked = args.questions ?? (args.question !== undefined ? [args] : undefined);
  if (!Array.isArray(asked) || asked.length === 0 || asked.length > MOST_QUESTIONS) {
    throw new Error(`questions must list 1 to ${MOST_QUESTIONS} questions`);
  }
  const questions = asked.map(questionOf);
  if (new Set(questions.map((question) => question.title)).size !== questions.length) throw new Error('each question must be worded differently');
  return questions;
}

/**
 * `prompt` as a fresh Lead thread's first: Lead's framing, then agent `agentName`'s own instructions as the host last
 * pushed them (none when it has not, or has no such agent).
 */
export function withLeadRole(prompt: string, agentName: string, agents: Snapshots['agents']): string {
  const own = agents?.find((agent) => agent.name.toLowerCase() === agentName.toLowerCase())?.instructions.trim();
  return [LEAD_FRAMING, ...(own ? [own] : []), prompt].join('\n\n');
}

export function leadTools(places: LeadToolPlaces): Record<string, ToolHandler> {
  const { conn, knowledge } = places;
  const now = places.now ?? Date.now;
  const roadmap = new RoadmapStore(conn, now);
  const project = projectHandlers(conn, now);
  const packs = knowledgeHandlers(conn, knowledge, now);
  const proposals = new KnowledgeProposals(conn, now);
  const reads = new ChatReads(conn, (hash) => places.blobs.read(hash));
  const plan = planSource(conn);
  const count = (sql: string, ...params: string[]): number => (conn.prepare(sql).get(...params) as { n: number }).n;
  const revision = (kind: 'slice' | 'milestone', of: string): number => {
    const row = conn.prepare(REVISION[kind]).get(of) as { revision: number } | undefined;
    if (!row) throw new Error(`No ${kind} ${of}`);
    return row.revision;
  };
  const readPack = (pack: string, file?: string) => {
    const read = packs['knowledge.read'];
    if (!read) throw new Error('this engine has no knowledge packs');
    return read(file === undefined ? { pack } : { pack, file });
  };
  const keep = async (folder: string, name: string, content: string): Promise<{ path: string }> => {
    const dir = join(places.recordsDir, folder);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, name), content);
    return { path: `${folder}/${name}` };
  };
  const propose = (caller: ToolCaller, proposal: { pack: string; file: string; summary: string; content: string }): { id: string } => {
    const proposalId = randomUUID();
    proposals.propose({ id: proposalId, agent: caller.role, sessionId: caller.sessionId, ...proposal });
    return { id: proposalId };
  };

  return {
    /** Puts the questions to the owner as one card in the chat, and marks the chat as needing them. */
    ask_user: (args, caller) => {
      const questions = questionsOf(args);
      if (!places.post(caller.sessionId, questions[0] as Update)) throw new Error('ask_user is only for a chat turn under way');
      for (const question of questions.slice(1)) places.post(caller.sessionId, question);
      conn.transaction(() => {
        if (Number(conn.prepare(NEEDS_OWNER).run(now(), caller.sessionId).changes) > 0) conn.changed('sessions', caller.sessionId);
      });
      return { asked: questions.length, next: 'End your turn now: the owner\'s answers arrive as your next message.' };
    },
    show_file: (args, caller) => {
      const path = text(args, 'path');
      if (!places.post(caller.sessionId, { sessionUpdate: 'notice', noticeKind: 'show_file', text: path })) {
        throw new Error('show_file is only for a chat turn under way');
      }
      return { shown: path };
    },
    roadmap_status: () => plan.load(),
    roadmap_item: async (args) => {
      const target = input('roadmap.item', args);
      const item = await project['roadmap.item'](target);
      return target.target === 'slice' ? { ...item, ...(await project['pipeline.slice']({ sliceId: target.sliceId })) } : item;
    },
    milestone_save: (args) => {
      const title = text(args, 'title');
      const goal = optionalText(args, 'purpose');
      const existing = id(args, 'milestoneId', 'milestone');
      if (existing !== undefined) {
        roadmap.updateMilestone(existing, revision('milestone', existing), { title, ...(goal === undefined ? {} : { goal }) });
        return { milestoneId: existing };
      }
      const milestoneId = randomUUID();
      roadmap.addMilestone({ id: milestoneId, title, position: count(NEXT_MILESTONE), ...(goal === undefined ? {} : { goal }) });
      return { milestoneId };
    },
    slice_save: (args) => {
      const title = text(args, 'title');
      const specMarkdown = text(args, 'plan');
      const kind = optionalText(args, 'kind');
      if (kind !== undefined && !(SLICE_KINDS as readonly string[]).includes(kind)) throw new Error(`kind must be one of ${SLICE_KINDS.join(', ')}`);
      const patch = { title, specMarkdown, ...(kind === undefined ? {} : { kind }) };
      const existing = id(args, 'sliceId', 'slice');
      if (existing !== undefined) {
        roadmap.updateSlice(existing, revision('slice', existing), patch);
        return { sliceId: existing };
      }
      const milestoneId = id(args, 'milestoneId', 'milestone');
      if (milestoneId === undefined) throw new Error('a new slice needs the milestoneId it belongs to');
      const sliceId = randomUUID();
      roadmap.addSlice({ id: sliceId, milestoneId, position: count(NEXT_SLICE, milestoneId), ...patch });
      return { sliceId };
    },
    decision_save: (args) => {
      const milestoneId = id(args, 'milestoneId', 'milestone');
      if (milestoneId === undefined) throw new Error('milestoneId is needed');
      const investigationId = optionalText(args, 'investigationId') ?? null;
      return conn.transaction(() => {
        const row = conn.prepare(ADD_DECISION).get(milestoneId, text(args, 'sentence'), text(args, 'reason'), investigationId, now()) as { id: string };
        conn.changed('decisions', row.id);
        return { decisionId: row.id };
      });
    },
    write_report: (args) => keep('reports', fileName(text(args, 'title'), 'md'), text(args, 'markdown')),
    save_design: (args) => keep('designs', fileName(text(args, 'title'), 'html'), text(args, 'html')),
    chat_history: (args, caller) => {
      const query = optionalText(args, 'query');
      const limit = args.limit as number | undefined;
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new Error('limit must be a whole number of at least 1');
      if (query === undefined) return reads.transcript(caller.sessionId, undefined, limit);
      return searchChat(conn, input('chat.search', { sessionId: caller.sessionId, query, ...(limit === undefined ? {} : { limit }) }));
    },
    knowledge_get: (args) => {
      const { pack, file } = input('knowledge.read', args);
      return readPack(pack, file);
    },
    propose_knowledge: (args, caller) =>
      propose(caller, { pack: text(args, 'pack'), file: text(args, 'file'), summary: text(args, 'summary'), content: text(args, 'content') }),
    /** Proposes the pack's notes with `note` added as their last line. */
    propose_note: async (args, caller) => {
      const note = text(args, 'note').trim();
      // Only a pack that exists is named, so its folder is one `loadPacks` found.
      const { pack } = await readPack(text(args, 'pack'));
      const notes = (await notesOf(join(knowledge.dir, pack))).trimEnd();
      return propose(caller, { pack, file: NOTES_FILE, summary: note, content: `${notes}${notes === '' ? '' : '\n'}- ${note}\n` });
    },
    efficiency_report: (args) => project['efficiency.stepRankings'](input('efficiency.stepRankings', args)),
    /** The host's AI tools (subscriptions) and its effective workflows; null for one the host has not pushed yet. */
    ai_tools: () => {
      const { quota, workflows } = places.snapshots();
      return { subscriptions: quota?.subscriptions ?? null, workflows: workflows?.workflows ?? null };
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

/** The notes a pack folder holds now; empty when it has none yet. */
async function notesOf(packDir: string): Promise<string> {
  try {
    return await readFile(join(packDir, NOTES_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

/** What the owner's card sent for question `title`: its written or picked answer, then its files; null when neither. */
function answerTo(answers: Readonly<Record<string, unknown>>, title: string): string | null {
  const filled = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
  const said = answers[title];
  const files = answers[`${title}.files`];
  const parts = [...(filled(said) ? [said] : []), ...(filled(files) ? [`Attached files:\n${files}`] : [])];
  return parts.length === 0 ? null : parts.join('\n\n');
}

/**
 * The owner's message in turn `turnId` (being taken) settles chat `sessionId`'s open questions: each is answered with
 * what the owner's card sent under its wording (and the files beside it), or skipped when the card sent nothing for it.
 */
export function settleQuestions(conn: SqlConnection, blobs: BlobStore, sessionId: string, turnId: number, now: () => number): void {
  const payloads = new ItemPayloads(conn, blobs, now);
  const open = conn.prepare(OPEN_QUESTIONS).all(sessionId) as { id: number }[];
  if (open.length === 0) return;
  const answers: Record<string, unknown> = {};
  for (const { id: itemId } of conn.prepare(TURN_MESSAGES).all(turnId) as { id: number }[]) {
    Object.assign(answers, (JSON.parse(payloads.read(itemId) ?? '{}') as { answers?: Record<string, unknown> }).answers);
  }
  for (const { id: itemId } of open) {
    const question = JSON.parse(payloads.read(itemId) ?? '{}') as { title?: unknown; state?: unknown };
    if ((question.state ?? 'open') !== 'open') continue;
    const answer = answerTo(answers, String(question.title));
    payloads.write(itemId, JSON.stringify({ ...question, state: answer === null ? 'skipped' : 'answered', answer }));
  }
}
