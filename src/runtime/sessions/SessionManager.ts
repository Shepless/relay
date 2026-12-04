import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { cutOffByUsage } from './limits';
import { carryOnAsk, carryOnSaid, toolErrorIn, toolNameOf, type CarryOn, type CarryOnOutcome } from './toolError';
import { FRESH_KIND } from './history';
import { idleToClose, type IdleChat } from './idle';
import { dialectFor } from '../acp/dialects';
import { decide, modeFor, relayTool, type Access } from './access';
import { headsUpItemId, headsUpSaid, HEADS_UP_NOTICE, installedAppOf, type Step } from './appHeadsUp';
import { commandOf } from '../acp/requests/PermissionRequests';
import { titleFrom, titleFromSummary } from '../../shared/title';
import type { QuestionAnswer, QuestionPayload, QuestionUpload, UploadedFileRef } from '../../shared/contracts/items';
import type { Item, Session, Turn, TurnSource, TurnTokens } from '../../shared/contracts/journal';
import { FRESH_PERCENT } from '../../shared/limits';
import { DISMISS } from '../../shared/needs';
import { linkOf, ownQuestion } from '../../shared/questions';
import { splitSummary } from '../../shared/summary';
import { relativeInside, type FileChange } from '../../shared/contracts/changes';
import type { StreamDelta } from '../../shared/contracts/runtimeApi';
import type { Changes } from '../changes/Changes';
import { NO_HOOKS } from '../core/folder';
import { git as defaultGit, type GitRunner } from '../git/Git';
import type { Tier } from '../review/risk';
import type { ProcessRegistry } from '../processes/ProcessRegistry';
import { SignInNeededError, type McpServerSpec, type PromptPart, type RunnerAdapter, type RunnerOption, type SessionSink, type TurnEnd } from '../runners/RunnerAdapter';
import type { JournalStore } from '../store/JournalStore';
import { ok, refuse, type Clock, type Outcome, type RuntimeLog } from '../store/StoreCore';

export interface SessionManagerDeps {
  journal: JournalStore;
  /** The words a reply or a thought grew by, as they arrive: for the open chat, ahead of the store (`Runtime.onStream`). */
  onDelta?(delta: StreamDelta): void;
  /**
   * An agent changed files it may not (read only, or outside its copy) and Relay put them back or moved them: noted in
   * Health, not said in the chat, where there is nothing for the owner to do about it (the owner, 2026-11-27).
   */
  guarded?(sessionId: string): void;
  registry: ProcessRegistry;
  clock: Clock;
  log: RuntimeLog;
  /** Makes the adapter for a session's runner. */
  adapterFor(session: Session, sink: SessionSink): RunnerAdapter;
  /**
   * What a session is told once, ahead of its first turn: role instructions, rules, the knowledge
   * index (brief, sections 8.3 and 12). Asked again only when the runner starts without the earlier
   * conversation.
   */
  preambleFor?(session: Session): string | undefined;
  /**
   * The part of the preamble the owner edits (house rules and the agent's instructions): kept on the chat as a hash
   * when sent, and a resumed chat whose instructions changed since is sent the new ones once.
   */
  instructionsFor?(session: Session): string | undefined;
  /** For an agent working in a job's own copy of the project: the project folder the copy was made from. */
  projectOf?(session: Session): string | undefined;
  /**
   * The new core (docs/plans/relay-core.md, rule 1): no agent writes in the project folder. `looksOnly` says a chat
   * is held to read only because its folder is the project folder; `watch`, called before each of its replies,
   * gives what puts back after it the files its own steps changed there (`runtime/core/seal.ts`).
   */
  projectFolder?: {
    looksOnly(session: Session): boolean;
    watch(session: Session, folder: string): Promise<((input: { before: string; files: FileChange[]; steps: string[] }) => Promise<{ back: string[]; left: FileChange[] }>) | undefined>;
  };
  mcpServersFor?(session: Session): McpServerSpec[];
  /**
   * What the session's agent file asks for: the model, effort and mode to run on, and whether the
   * agent may only look. Applied when the runner is up, from the options the runner reports.
   */
  settingsFor?(session: Session): AgentSettings | undefined;
  /** Where a new chat for an agent should run, when not simply on its own AI tool and model. */
  routeFor?(agentName: string, need: { differFromSession?: string; secondOpinion?: boolean; /** The size of the check it is part of, for a reviewer (D.7: its effort follows it). */ tier?: Tier; round?: number; /** A builder's turn: `fix` is the small fixes after an approval. */ step?: 'build' | 'fix' }): SessionRoute | undefined;
  /**
   * Where a chat whose reply was cut off by a usage limit carries on: the agent's fallback list, in its order, the
   * first option after the one it is on that has room (`tried`: options already cut off for this message, passed over).
   */
  nextRouteFor?(session: Session, tried?: { runner: string; model?: string }[]): NextRoute | undefined;
  /** Where a chat runs when the owner picks another AI tool for it in its picker; nothing when that tool is not set up. */
  routeTo?(session: Session, runner: string, model: string | undefined): SessionRoute | undefined;
  /** Told when a reply was cut off by a usage limit, so the figures can be read again at once. */
  onUsageLimit?(session: Session): void;
  /** Current reset time (epoch ms) for a runner kind's reached usage limit, if known: persisted in `runner.limited`. */
  resetsAtFor?(runnerKind: string): number | null;
  /** Told when a chat's agent is about to start an installed app, as its card is put in the chat (the window's toast). */
  onHeadsUp?(input: { sessionId: string; app: string; text: string }): void;
  /**
   * 'auto' (the default): agents get on with the work. A chat starts in its runner's automatic mode
   * unless its agent file names one, and a permission request that still arrives is allowed at once
   * and recorded. 'ask': each request is a card for the user. Read-only agents are refused either way.
   */
  permissions?(): 'auto' | 'ask';
  /** Reads what turns change from git. Without it, turns carry no edits. */
  changes?: Changes;
  /** Runs git for workspace checks. Defaults to the standard Node git runner. */
  git?: GitRunner;
  /**
   * Something Relay has to say to a chat's agent at the start of its next prompt, once (what Relay left the owner in
   * the project's chat): never a message of its own, and no reply is asked for.
   */
  asideFor?(session: Session): string | undefined;
  /**
   * The project as it stands, from its records (its roadmap and where each slice is), for an agent that is started
   * fresh in a chat: said with its hand-over note, ahead of the first thing it reads.
   */
  stateFor?(session: Session): string | undefined;
  /** After a restart, queued messages are sent when their chat is continued, instead of waiting for the user. */
  continueAfterRestart?: boolean;
  /** How long a stopped turn may take to return before its runner is closed. */
  stopGraceMs?: number;
  /**
   * The other open records of the same question (`SliceQuestions.twins`): a slice's question is one question,
   * however many cards show it, and answering one answers them all.
   */
  twinsOf?(sessionId: string, item: Item): { sessionId: string; item: Item }[];
  /**
   * Whether Relay can hold a chat on this AI tool to read only: it asks Relay before it writes, so a write can be
   * refused. For standard `agy acp`, Relay isolates read-only chats via `--cli_dir_name relay-read-only`; otherwise
   * falls back to checking Antigravity's settings file (`antigravitySettings.ts`).
   * Left out: every tool can.
   */
  keepsReadOnly?(runnerKind: string, session?: Session): boolean;
  /**
   * The Relay home this is (`RELAY_HOME`, else ~/.relay), kept on every chat as its runner starts; and whether a chat
   * is this home's: its AI tool's conversation is picked up again only then. A chat of another home's, in a store
   * copied from it, starts a conversation of its own from Relay's notes: the other's is never sent to (2026-12-01).
   * Left out: every chat is, and none is marked.
   */
  home?: {
    home: string;
    owns(session: Session): boolean;
    /** Whether a folder is inside a copy of a project that another Relay home made: an agent is never started there. */
    othersCopy?(folder: string): boolean;
  };
  /**
   * The AI tool a chat's runner is started on now (`launchFor`'s, by the same reading of its agent): it differs from
   * the chat's recorded one when its agent was moved to another tool since the chat was made. Left out: never moved.
   */
  launchKindFor?(session: Session): string | undefined;
  /** Optional per-project staged uploads directory exposed to runners (`additionalDirectories`). */
  uploadsDir?: string;
  /**
   * Antigravity's own folder (`~/.gemini/antigravity-cli`), where each conversation keeps its steps with their token
   * counts (`brain/<runnerSessionId>/.system_generated/logs/transcript.jsonl`): read once as a reply settles, for what
   * it cost when its AI tool reported nothing itself. Left out: the owner's own.
   */
  antigravityDir?: string;
}

const count = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined);

/**
 * A reply's token counts from what an AI tool sent: an ACP `usage` object (`inputTokens`, `outputTokens`,
 * `cachedReadTokens`), the same in snake case, or an update carrying one under `usage`. Nothing without input or output.
 */
export function tokensFromUsage(value: unknown): TurnTokens | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const usage = value as Record<string, unknown>;
  if (typeof usage.usage === 'object' && usage.usage !== null) {
    return tokensFromUsage(usage.usage);
  }
  const input = count(usage.inputTokens ?? usage.input_tokens);
  const output = count(usage.outputTokens ?? usage.output_tokens);
  if (input === undefined && output === undefined) {
    return undefined;
  }
  const cacheRead = count(usage.cachedReadTokens ?? usage.cacheReadTokens ?? usage.cache_read_tokens ?? usage.cache_read_input_tokens) ?? 0;
  return { input: input ?? 0, cacheRead, output: output ?? 0 };
}

/**
 * The tokens an Antigravity reply cost, from its conversation's `transcript.jsonl`: the sum over its model steps after
 * `after` (the last step already counted for the conversation). Not known (the first reply Relay sees of it), the
 * reply's steps are those after the conversation's last message from the owner. `last`: the newest step read.
 *
 * That fallback is approximate: a message steered into the running reply is a `USER_INPUT` step of its own, so on the
 * first reply Relay sees of a conversation (after Relay or its runner restarted) the steps before it are not counted.
 * Shape measured on agy 1.5.24's `transcript.jsonl` (2026-12-04): one JSON object per line with `step_index` and `type`
 * (`USER_INPUT`, `PLANNER_RESPONSE`, `GENERIC`), and on each model step top-level `input_tokens`, `cache_read_tokens`
 * and `output_tokens` (`cache_read_tokens` not part of `input_tokens`).
 */
export function antigravityTurnTokens(text: string, after: number | undefined): { tokens: TurnTokens | undefined; last: number | undefined } {
  const steps: { index: number; asked: boolean; tokens: TurnTokens | undefined }[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) {
      continue;
    }
    let step: Record<string, unknown>;
    try {
      step = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // (a line still being written)
    }
    const index = count(step.step_index);
    if (index === undefined) {
      continue;
    }
    steps.push({ index, asked: step.type === 'USER_INPUT', tokens: tokensFromUsage(step) });
  }
  const last = steps.reduce<number | undefined>((max, step) => (max === undefined || step.index > max ? step.index : max), undefined);
  const from = after ?? [...steps].reverse().find((step) => step.asked)?.index ?? -1;
  let tokens: TurnTokens | undefined;
  for (const step of steps) {
    if (step.index > from && step.tokens) {
      tokens = { input: (tokens?.input ?? 0) + step.tokens.input, cacheRead: (tokens?.cacheRead ?? 0) + step.tokens.cacheRead, output: (tokens?.output ?? 0) + step.tokens.output };
    }
  }
  return { tokens, last: last ?? after };
}

/** Where a chat runs when that is not simply its agent's own AI tool and model, and why. */
export interface SessionRoute {
  /** The AI tool, as the host names it. */
  runner: string;
  runnerKind: string;
  model?: string;
  effort?: string;
  /** One sentence for the chat. */
  why: string;
  /** A few words for the agent's card. */
  tag: string;
  /** The builder's step Relay chose it for (`fix`: the small fixes after an approval), kept as the chat's route need. */
  step?: 'build' | 'fix';
}

/** The next option for a chat a usage limit cut off: whether it is on the same AI tool, whether it has room, and what it ran out on. */
export type NextRoute = SessionRoute & { sameTool: boolean; room?: boolean; from?: { runner: string; model?: string } };

export interface AgentSettings {
  model?: string;
  effort?: string;
  /** What the agent may do (see `Access`). Left out: Relay's own setting decides between auto and ask. */
  access?: Access;
  /** The older way to say `access: 'read'`. */
  readOnly?: boolean;
}

export interface TurnEnded {
  session: Session;
  turn: Turn;
}

interface Live {
  adapter: RunnerAdapter;
  /** The turn the adapter is working on. */
  turnId: string | undefined;
  stopRequested: boolean;
  /** The stop under way is an interruption: the user is redirecting the agent, not ending its work. */
  steering?: boolean;
  /** Set by a stop: queued turns wait until the user sends something or asks to continue. */
  held: boolean;
  /** The agent can look, but must not change anything. */
  readOnly: boolean;
  /** What the agent may do; every permission request is decided from this. */
  access: Access;
  /** The preamble has not reached this runner session yet. */
  preambleDue: boolean;
  /**
   * Token counts its runner reported in a `usage_update` during the running turn: the newest is kept, and used only
   * when the turn's end (the prompt response's `usage`, the per-turn figure) carries none.
   */
  tokens?: TurnTokens;
  /** Its Antigravity conversation's last transcript step already counted in a reply's tokens (gone with the runner). */
  antigravityStep?: number;
  /** A reply the owner is not shown is under way (the hand-over note, asked for a fresh start): what it writes is kept unseen. */
  quiet?: boolean;
  /** Relay tried to start this agent fresh by itself and could not: not tried again by itself in this session of it. */
  freshTried?: boolean;
  /** Files it wrote in the project folder in its last reply, moved into its own copy: it is told at the start of its next prompt. */
  wroteOutside?: { project: string; files: string[] };
  pumping: Promise<void> | undefined;
  closing: boolean;
  /** The runner's process has ended. */
  gone: boolean;
  lastActivity: number;
}

/** How much of the project's state an agent started fresh is given at most; the rest it reads with its tools. */
const STATE_CHARS = 8000;
/** How much of a chat a hand-over note Relay writes from its records holds at most, and of any one message in it. */
const NOTE_CHARS = 12000;
const NOTE_ONE_CHARS = 1500;

/**
 * What an agent is asked before it is started fresh: the note its next session starts from. It begins as mail does
 * ("[hand_over] "), so it is told apart from a message at a glance.
 */
export const HAND_OVER_ASK = [
  '[hand_over] Relay is about to start you fresh in this chat: a new session of you takes over, holding none of what you now have in mind. Write the hand-over note it will start from. The user is not shown this request or your note. Do not use any tool and do not change anything: only write the note.',
  '',
  'Cover, briefly and exactly:',
  '1. Decided: what the user and you have settled, with the names, ids and paths that matter.',
  '2. In progress: what is under way right now (slices being built, jobs and helpers you wait on, by id), and what you were about to do next.',
  '3. Asked and not done: anything the user asked for that is not finished, or not started.',
  '4. The user\'s stated preferences: how they want things done, as they said it in this conversation.',
  '',
  'Write only the note.',
].join('\n');

const delay = (ms: number) => new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), ms).unref());

/**
 * The session layer (brief, section 8.3): opens sessions on runners, runs their turns one at a time,
 * queues what arrives mid-turn, passes questions and answers, and closes what it opened. Everything
 * it knows is in the journal; what it holds in memory is only the live connection to each runner.
 */
function formatUploadBytes(bytes: number | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return '';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function normalizeFileRef(file: UploadedFileRef): UploadedFileRef {
  return {
    path: file.path,
    name: file.name,
    ...(file.uploadId ? { uploadId: file.uploadId } : {}),
    ...(typeof file.size === 'number' ? { size: file.size } : {}),
    ...(file.sha256 ? { sha256: file.sha256 } : {}),
  };
}

/** What one message is, as the AI tool is sent it: its text (with who it is from), pictures and attached files. */
function partsOf(payload: Record<string, unknown>): PromptPart[] {
  const parts: PromptPart[] = [];
  const from = typeof payload.from === 'string' ? `[Message from ${payload.from}]\n` : '';
  parts.push({ type: 'text', text: `${from}${String(payload.text ?? '')}` });
  for (const image of Array.isArray(payload.images) ? (payload.images as { mimeType: string; data: string }[]) : []) {
    parts.push({ type: 'image', mimeType: image.mimeType, data: image.data });
  }
  const files = Array.isArray(payload.files) ? (payload.files as UploadedFileRef[]) : [];
  // Staged uploads (uploadId present): emit metadata block ONLY — NEVER `{ type: 'file' }` / ACP resource_link,
  // so runners never attempt to auto-inline large binaries (APKs) or private secret files into LLM context.
  const staged = files.filter((file) => Boolean(file.uploadId));
  const local = files.filter((file) => !file.uploadId);
  if (staged.length) {
    const lines = staged.map((file) => {
      const details = [formatUploadBytes(file.size), file.sha256 ? `sha256 \`${file.sha256}\`` : ''].filter(Boolean).join(', ');
      return `- \`${file.name}\`${details ? ` (${details})` : ''} — \`${file.path}\``;
    });
    parts.push({ type: 'text', text: `Uploaded file${staged.length === 1 ? '' : 's'} (staged outside git, mode 0600):\n${lines.join('\n')}` });
  }
  if (local.length) {
    parts.push({ type: 'text', text: `Attached file${local.length === 1 ? '' : 's'} (read ${local.length === 1 ? 'it' : 'them'} from disk):\n${local.map((file) => `- ${file.path}`).join('\n')}` });
    for (const file of local) {
      parts.push({ type: 'file', path: file.path, name: file.name });
    }
  }
  return parts;
}

/** The owner's answer to one of an agent's own questions: the option's id or their words; undefined when they skipped it. */
export interface OwnAnswer {
  question: Item;
  answer: string | undefined;
  files?: UploadedFileRef[];
}

/** What a chat is made from. */
export interface OpenInput {
  id?: string;
  agentName: string;
  runnerKind: string;
  cwd: string;
  worktreeId?: string | null;
  parentSessionId?: string | null;
  dispatchId?: string | null;
  internal?: boolean;
  differFromSession?: string;
  secondOpinion?: boolean;
  tier?: Tier;
  round?: number;
  /** A builder's turn: `fix` is the small fixes after an approval (the Fast tier, when the tiers are set). */
  step?: 'build' | 'fix';
  route?: SessionRoute;
  lookOnly?: boolean;
  mayChange?: boolean;
  /** Folders outside `cwd` it may work in too, told to its AI tool each time it starts. */
  folders?: string[];
}

/** One message to a chat, whatever it is from. */
export interface SendInput {
  source: TurnSource;
  text: string;
  from?: string;
  images?: { mimeType: string; data: string }[];
  files?: UploadedFileRef[];
  /** The owner's answers this message carries, one per question (null: skipped), for the chat to show a line each. */
  answers?: { question: string; answer: string | null }[];
}

export class SessionManager {
  private readonly live = new Map<string, Live>();
  private readonly turnListeners = new Set<(ended: TurnEnded) => void>();
  private readonly openListeners = new Set<(session: Session) => void>();
  private readonly answerListeners = new Set<(sessionId: string, question: Item, answer: QuestionAnswer) => void>();
  private readonly ownListeners = new Set<(sessionId: string, answers: OwnAnswer[]) => void>();
  /** Options a usage limit cut off for the message each chat is on: passed over when it moves on, forgotten after a reply that ends. */
  private readonly limitTried = new Map<string, { runner: string; model?: string }[]>();
  /** Sessions closed only to free memory: mail may start them again without the user. */
  private readonly retired = new Set<string>();

  constructor(private readonly deps: SessionManagerDeps) {}

  /** Called after every turn reaches its terminal state. Returns the function that stops listening. */
  onTurnEnded(listener: (ended: TurnEnded) => void): () => void {
    this.turnListeners.add(listener);
    return () => this.turnListeners.delete(listener);
  }

  /** Called when a session's runner is up (first start or resume). */
  onOpened(listener: (session: Session) => void): () => void {
    this.openListeners.add(listener);
    return () => this.openListeners.delete(listener);
  }

  /** Called when the user answers a question that Relay itself asked (not the runner). */
  onRuntimeAnswer(listener: (sessionId: string, question: Item, answer: QuestionAnswer) => void): () => void {
    this.answerListeners.add(listener);
    return () => this.answerListeners.delete(listener);
  }

  /**
   * Called with the owner's answers to an agent's own questions (`ownQuestion`), once every one of them that was
   * open is settled: all of them together, in the order they were asked. One question alone is a list of one.
   */
  onOwnAnswers(listener: (sessionId: string, answers: OwnAnswer[]) => void): () => void {
    this.ownListeners.add(listener);
    return () => this.ownListeners.delete(listener);
  }

  /** Marks chats as closed for no reason of the user's (they sat idle, or the host restarted): mail may start them again. */
  markRetired(sessionIds: string[]): void {
    for (const id of sessionIds) {
      this.retired.add(id);
    }
  }

  /** True for a session that was closed only because it sat idle. */
  wasRetired(sessionId: string): boolean {
    return this.retired.has(sessionId);
  }

  /**
   * Asks the user something on a session's behalf, from a tool rather than from the runner. The card
   * stays open after the asking turn ends; the answer is handed to `onRuntimeAnswer` listeners.
   */
  askUser(sessionId: string, question: { title: string; options: { id: string; label: string; description?: string }[]; questionKind?: 'choice' | 'text'; upload?: QuestionUpload; context?: Record<string, unknown> }): Outcome<Item> {
    const { journal } = this.deps;
    if (!journal.getSession(sessionId)) {
      return refuse('not_found', `session ${sessionId} does not exist`);
    }
    const asked = journal.upsertItem({
      sessionId,
      turnId: this.live.get(sessionId)?.turnId ?? null,
      kind: 'question',
      payload: { questionKind: question.questionKind ?? 'choice', title: question.title, options: question.options, state: 'open', origin: 'runtime', ...(question.upload ? { upload: question.upload } : {}), ...(question.context ?? {}) },
    });
    if (asked.ok) {
      journal.upsertItem({ sessionId, itemId: asked.value.itemId, kind: 'question', mode: 'merge', payload: { questionId: asked.value.itemId } });
      const state = journal.getSession(sessionId)?.state;
      if (state === 'working' || state === 'idle') {
        journal.setSessionState(sessionId, 'needs_user');
      }
    }
    return asked.ok ? ok(journal.getItem(sessionId, asked.value.itemId) as Item) : asked;
  }

  isLive(sessionId: string): boolean {
    return this.live.has(sessionId);
  }

  /**
   * The agents mid-step right now (what quitting for an update waits for, src/app/main/quitWait.ts): a live agent
   * process, not gone, with a reply of its running. Never a chat only recorded as working (no process: a host that
   * died left it so), and never Relay's own unseen chats (upkeep, probes).
   */
  midStep(): { sessionId: string; agentName: string }[] {
    const { journal } = this.deps;
    const out: { sessionId: string; agentName: string }[] = [];
    for (const [sessionId, live] of this.live) {
      if (!live.turnId || live.gone || journal.isInternal(sessionId) || journal.getTurn(live.turnId)?.state !== 'running') {
        continue;
      }
      const session = journal.getSession(sessionId);
      if (session) {
        out.push({ sessionId, agentName: session.agentName });
      }
    }
    return out;
  }

  /** Creates a session and starts its runner. The session is `idle` when this resolves, or `failed`. */
  async open(input: OpenInput): Promise<Outcome<Session>> {
    return this.start(this.create(input), undefined);
  }

  /**
   * Writes a chat's row with its agent not started: closed from the start, as one that sat idle is. The owner's first
   * message to it starts its agent (`sendWhenLive`). For the project's own chat, which is there before it is used.
   */
  openClosed(input: OpenInput): Session {
    const session = this.create(input);
    this.deps.journal.setSessionState(session.id, 'stopped');
    this.retired.add(session.id);
    return this.deps.journal.getSession(session.id) as Session;
  }

  /** Writes a chat's row, with where it runs and what it may do: `starting`, its runner not started yet. */
  private create(input: OpenInput): Session {
    // Decided once, when the chat is made: a chat that is continued later stays where it started
    // (a route given by whoever starts the chat, such as a knowledge check on a fast model, is used as it is)
    const asked = { differFromSession: input.differFromSession, secondOpinion: input.secondOpinion, tier: input.tier, round: input.round, ...(input.step ? { step: input.step } : {}) };
    const route = input.internal ? undefined : (input.route ?? this.deps.routeFor?.(input.agentName, asked));
    const { differFromSession: _unused, secondOpinion: _second, tier: _tier, round: _round, step: _step, route: _route, lookOnly, mayChange, folders, ...row } = input;
    const session = this.deps.journal.createSession({ ...row, runnerKind: route?.runnerKind ?? input.runnerKind });
    if (route) {
      // (a route Relay chose is chosen again at each fresh start, for the same need: `reroute`)
      // (a route given for a builder's step, such as the small fixes on the Fast tier, keeps that step as its need)
      const need = input.route ? (input.route.step ? { step: input.route.step } : undefined) : asked;
      this.deps.journal.setRunnerInfo(session.id, { runner: { route, ...(need ? { routeNeed: need } : {}) } });
      this.deps.journal.upsertItem({ sessionId: session.id, kind: 'notice', payload: { noticeKind: 'route', text: route.why } });
      this.deps.log.info('session.routed', { sessionId: session.id, agent: input.agentName, runner: route.runnerKind });
    }
    if (lookOnly) {
      // Asked only to look and answer: held to read only for as long as this chat lives
      this.deps.journal.setRunnerInfo(session.id, { runner: { ...(this.deps.journal.getSession(session.id)?.runner ?? {}), lookOnly: true } });
    } else if (mayChange) {
      // Given work that changes files, such as knowledge upkeep by an agent that otherwise only looks: not read only in this chat
      this.deps.journal.setRunnerInfo(session.id, { runner: { ...(this.deps.journal.getSession(session.id)?.runner ?? {}), mayChange: true } });
    }
    if (folders?.length) {
      this.deps.journal.setRunnerInfo(session.id, { runner: { ...(this.deps.journal.getSession(session.id)?.runner ?? {}), folders } });
    }
    return this.deps.journal.getSession(session.id) as Session;
  }

  /**
   * Starts a chat with the owner's first message already in it: the chat's row, the turn and the message are written
   * and this returns; the agent is started behind it, and the message is sent the moment it is live (a new chat's
   * message shows at once, not after the seconds its AI tool takes to start). `ready` runs once, when the agent is
   * first live and before the message goes: what the owner picked for it (its model). A start that fails is said on
   * the waiting turn (see `startRunner`), and the message is kept for when the chat is started again.
   */
  openWith(input: OpenInput, first: SendInput, ready?: (sessionId: string) => Promise<void>): Outcome<Session> {
    if (this.frozen) {
      return refuse('conflict', 'Relay is closing');
    }
    const session = this.create(input);
    const recorded = this.record(session.id, first);
    if (!recorded.ok) {
      return recorded;
    }
    this.waiting.add(session.id);
    if (ready) {
      this.onceLive.set(session.id, () => ready(session.id));
    }
    this.track(session.id, this.start(session, undefined));
    return ok(this.deps.journal.getSession(session.id) as Session);
  }

  /** Chats with a message waiting for their agent to be started: it is sent the moment the agent is live. */
  private readonly waiting = new Set<string>();
  /** What is done once, when a new chat's agent is first live, before its first message goes. */
  private readonly onceLive = new Map<string, () => Promise<void>>();
  /** Starts under way for a waiting message, by chat: `settled` waits for them. */
  private readonly wakes = new Map<string, Promise<unknown>>();

  private track(sessionId: string, started: Promise<unknown>): void {
    const done = started.catch(() => undefined);
    this.wakes.set(sessionId, done);
    void done.finally(() => this.wakes.get(sessionId) === done && this.wakes.delete(sessionId));
  }

  /**
   * Starts a stopped, failed or interrupted session's runner again, continuing the runner's own
   * session when the runner can. Never called without the user (brief, section 8.3).
   */
  async resume(sessionId: string, options?: { preserveAutoContinues?: boolean }): Promise<Outcome<Session>> {
    // (asked again while it is still being started, as after a restart when it was both cut off mid-reply
    // and in charge of running work: the second asker waits for the same start instead of tripping over it)
    const opening = this.resuming.get(sessionId);
    if (opening) {
      return opening;
    }
    if (this.live.has(sessionId)) {
      return refuse('conflict', `session ${sessionId} is already running`);
    }
    const moved = this.deps.journal.setSessionState(sessionId, 'starting');
    if (!moved.ok) {
      return moved;
    }
    // Manual resume clears any previous restart crash-loop history cleanly; automatic restart recovery preserves it
    if (!options?.preserveAutoContinues && moved.value.runner && Array.isArray((moved.value.runner as Record<string, unknown>).autoContinues)) {
      const cleaned = { ...(moved.value.runner as Record<string, unknown>) };
      delete cleaned.autoContinues;
      this.deps.journal.setRunnerInfo(sessionId, { runner: cleaned });
    }
    const started = this.start(moved.value, moved.value.runnerSessionId ?? undefined);
    this.resuming.set(sessionId, started);
    void started.finally(() => this.resuming.get(sessionId) === started && this.resuming.delete(sessionId));
    return started;
  }

  /**
   * Whether a live chat's agent was started without its earlier conversation (its tool could not pick it up, or the
   * chat moved to another tool) and has not been sent anything since: it remembers nothing of this chat yet.
   */
  startedFresh(sessionId: string): boolean {
    return this.live.get(sessionId)?.preambleDue === true;
  }

  /** Chats being started again right now, by id. */
  private readonly resuming = new Map<string, Promise<Outcome<Session>>>();

  /** Signs in to the session's runner with the method the user chose on the sign-in card, then starts the session. */
  async signIn(sessionId: string, methodId: string): Promise<Outcome<Session>> {
    if (this.live.has(sessionId)) {
      return refuse('conflict', `session ${sessionId} is already running`);
    }
    const moved = this.deps.journal.setSessionState(sessionId, 'starting');
    if (!moved.ok) {
      return moved;
    }
    return this.start(moved.value, moved.value.runnerSessionId ?? undefined, methodId);
  }

  /** Runners being started right now: closing waits for them, so none is left running with nobody to end it. */
  private readonly startings = new Set<Promise<unknown>>();

  private start(session: Session, earlierRunnerSessionId: string | undefined, authenticate?: string): Promise<Outcome<Session>> {
    if (this.frozen) {
      return Promise.resolve(refuse('conflict', 'Relay is closing'));
    }
    const started = this.startRunner(session, earlierRunnerSessionId, authenticate);
    this.startings.add(started);
    void started.finally(() => this.startings.delete(started));
    return started;
  }

  private async startRunner(given: Session, earlier: string | undefined, authenticate?: string, attempt = 1): Promise<Outcome<Session>> {
    const { journal, log } = this.deps;
    const internal = journal.isInternal(given.id);
    if (!internal && !earlier) {
      given = this.reroute(given);
    }
    // (its agent was moved to another AI tool since this chat was made: the chat moves with it, before anything reads its tool)
    const followed = internal ? undefined : this.followAgent(given);
    given = followed ?? given;
    // (a chat that may only read is never started on an AI tool that cannot be held to it: it moves to one that can)
    const held = internal ? { session: given, moved: false } : this.holdToReadOnly(given);
    if ('problem' in held) {
      journal.upsertItem({ sessionId: given.id, turnId: this.waiting.has(given.id) ? (journal.queuedTurns(given.id)[0]?.id ?? null) : null, kind: 'notice', payload: { noticeKind: 'runner_start_failed', text: held.problem } });
      log.warn('session.read_only_not_held', { sessionId: given.id, agent: given.agentName, runner: given.runnerKind });
      const failed = journal.setSessionState(given.id, 'failed');
      return failed.ok ? refuse('conflict', held.problem) : failed;
    }
    const session = held.session;
    // (another Relay home's chat, in a store copied from it: its conversation is that Relay's, and is never continued here;
    // and one that works in a copy that Relay made is not started at all: the copy is that Relay's)
    if (session.cwd && this.deps.home?.othersCopy?.(session.cwd)) {
      const problem = `This chat works in a copy of the project that another Relay made (${session.cwd}): it is not started here.`;
      journal.upsertItem({ sessionId: session.id, kind: 'notice', payload: { noticeKind: 'runner_start_failed', text: problem } });
      log.warn('session.other_home_copy', { sessionId: session.id });
      const failed = journal.setSessionState(session.id, 'failed');
      return failed.ok ? refuse('conflict', problem) : failed;
    }
    // (a chat of Relay's own too: never that Relay's conversation, though nothing is said in it)
    const foreign = !!earlier && this.deps.home?.owns(session) === false;
    if (foreign && !internal) {
      this.notOwnConversation(session);
    }
    // (moved to another AI tool: the earlier conversation was the other tool's, and is not continued)
    const earlierRunnerSessionId = held.moved || followed || foreign ? undefined : earlier;
    const facts = { sessionId: session.id, agent: session.agentName, runner: session.runnerKind };
    let starting: RunnerAdapter | undefined;
    try {
      const adapter = this.deps.adapterFor(session, this.sinkFor(session.id, () => starting));
      starting = adapter;
      const sessionCwd = session.cwd ?? process.cwd();
      const baseFolders = Array.isArray(session.runner?.folders) ? (session.runner.folders as string[]) : [];
      const uploadsOutsideCwd =
        !internal &&
        Boolean(this.deps.uploadsDir) &&
        (() => {
          const rel = path.relative(sessionCwd, this.deps.uploadsDir!);
          return rel.startsWith('..') || path.isAbsolute(rel);
        })();
      const uploadsDir = uploadsOutsideCwd ? this.deps.uploadsDir : undefined;
      if (uploadsDir) {
        try {
          fs.mkdirSync(uploadsDir, { recursive: true, mode: 0o700 });
        } catch {
          // ignore if read-only test dir
        }
      }
      const folders = uploadsDir && !baseFolders.includes(uploadsDir) ? [...baseFolders, uploadsDir] : baseFolders;
      const opened = await adapter.open({
        cwd: sessionCwd,
        resume: earlierRunnerSessionId ? { runnerSessionId: earlierRunnerSessionId } : undefined,
        mcpServers: internal ? [] : this.deps.mcpServersFor?.(session),
        authenticate,
        folders: folders.length ? folders : undefined,
      });
      if (this.frozen) {
        // The host began to go away while this runner was starting: it is ended at once, and nothing
        // is written, so the chat is found "starting" at the next start and picked up like any other
        await adapter.close().catch(() => undefined);
        await this.deps.registry.closeSession(session.id).catch(() => undefined);
        return refuse('conflict', 'Relay is closing');
      }
      // (what the session already holds, such as where it was routed, is kept)
      // (and the Relay home that started it, so a copy of this store elsewhere never continues its conversation)
      journal.setRunnerInfo(session.id, { runnerSessionId: opened.runnerSessionId, runner: { ...(journal.getSession(session.id)?.runner ?? {}), capabilities: opened.capabilities, options: opened.options, ...(this.deps.home ? { home: this.deps.home.home } : {}) } });
      if (earlierRunnerSessionId && !opened.resumed) {
        // Said in the transcript: the agent no longer remembers what came before
        journal.upsertItem({ sessionId: session.id, kind: 'notice', payload: { noticeKind: 'context_not_restored' } });
      }
      if (!internal && !session.baseTree && session.cwd && this.deps.changes) {
        const base = await this.deps.changes.snapshot(session.cwd, facts);
        if (base) {
          journal.setBaseTree(session.id, base);
          await this.deps.changes.pin(session.cwd, `sessions/${session.id}`, base);
        }
      }
      if (this.frozen) {
        await adapter.close().catch(() => undefined);
        await this.deps.registry.closeSession(session.id).catch(() => undefined);
        return refuse('conflict', 'Relay is closing');
      }
      const live: Live = {
        adapter,
        turnId: undefined,
        stopRequested: false,
        // (turns left queued by a restart wait for the user, unless Relay is set to carry on by itself)
        held: !this.deps.continueAfterRestart && journal.queuedTurns(session.id).length > 0,
        preambleDue: !opened.resumed && !internal,
        pumping: undefined,
        closing: false,
        gone: false,
        readOnly: false,
        access: this.deps.permissions?.() === 'ask' ? 'ask' : 'auto',
        lastActivity: this.deps.clock.now(),
      };
      this.live.set(session.id, live);
      if (!internal) {
        await this.applySettings(session, live, opened.options);
      }
      // (a new chat's own settings, once, before its first message goes)
      const once = this.onceLive.get(session.id);
      if (once) {
        this.onceLive.delete(session.id);
        await once().catch(() => undefined);
      }
      if (this.frozen) {
        if (this.live.get(session.id) === live) {
          this.live.delete(session.id);
        }
        live.closing = true;
        await adapter.close().catch(() => undefined);
        await this.deps.registry.closeSession(session.id).catch(() => undefined);
        return refuse('conflict', 'Relay is closing');
      }
      void adapter.exited.then(() => {
        live.gone = true;
        return this.runnerExited(session.id, live);
      });
      log.info('session.opened', { ...facts, resumed: opened.resumed });
      this.retired.delete(session.id);
      const idle = journal.setSessionState(session.id, 'idle');
      if (idle.ok) {
        for (const listener of [...this.openListeners]) {
          try {
            listener(idle.value);
          } catch {
            log.warn('session.listener_failed', facts);
          }
        }
      }
      // A message that was waiting for this chat to start is sent now
      this.sendWaiting(session.id, live);
      return idle;
    } catch (error) {
      if (starting && this.live.get(session.id)?.adapter === starting) {
        this.live.delete(session.id);
      }
      if (this.frozen) {
        // Relay is closing (the store may already be shut): the runner is ended, and nothing more is written
        await starting?.close().catch(() => undefined);
        await this.deps.registry.closeSession(session.id).catch(() => undefined);
        return refuse('conflict', 'Relay is closing');
      }
      await starting?.close().catch(() => undefined);
      log.warn('session.open_failed', facts);
      // A message waits for this start (the owner sent it to a closed or a new chat): what went wrong is said on
      // that turn, with what was tried, and the message is kept for when the chat is started again
      const unsent = this.waiting.has(session.id) ? journal.queuedTurns(session.id)[0] : undefined;
      const plain = !(error instanceof SignInNeededError) && !(error instanceof Error && error.name === 'SessionBusyError');
      if (unsent && plain && attempt === 1) {
        // (tried once more before anything is said: a start that fails for a passing reason is not the owner's to deal with)
        await this.deps.registry.closeSession(session.id);
        log.info('session.open_retried', facts);
        return this.startRunner(session, earlierRunnerSessionId, authenticate, 2);
      }
      journal.upsertItem({
        sessionId: session.id,
        turnId: unsent?.id ?? null,
        kind: 'notice',
        payload:
          error instanceof SignInNeededError
            ? { noticeKind: 'sign_in_needed', methods: error.methods, text: error.message, ...(unsent ? { unsent: true } : {}) }
            : { noticeKind: plain ? 'runner_start_failed' : 'resume_busy', text: error instanceof Error ? error.message : String(error), ...(unsent ? { unsent: true, tried: attempt } : {}) },
      });
      await this.deps.registry.closeSession(session.id);
      const failed = journal.setSessionState(session.id, 'failed');
      return failed.ok ? refuse('conflict', `the runner for session ${session.id} could not be started`) : failed;
    }
  }

  /**
   * What a chat's agent may do, the one reading of it: its agent file's level, except that a chat asked only to look
   * reads only, and so does every chat in the project folder of a project on the new core; one given work that
   * changes files (knowledge kept in Relay's records) keeps its level, and is watched.
   */
  private accessOf(session: Session): Access {
    const wanted = this.deps.settingsFor?.(session) ?? {};
    const runner = session.runner;
    const access = wanted.access ?? (wanted.readOnly ? 'read' : undefined);
    const sealed = !runner?.mayChange && this.deps.projectFolder?.looksOnly(session) === true;
    return runner?.lookOnly || sealed ? 'read' : access && !(runner?.mayChange && access === 'read') ? access : this.deps.permissions?.() === 'ask' ? 'ask' : 'auto';
  }

  /**
   * A chat whose agent now runs on another AI tool than the one the chat was made on (the owner moved the agent since:
   * 2026-11-30, a Coder made on Claude Code was started on Antigravity after a restart, still labelled, spoken to and
   * resumed as Claude Code, and lost its conversation). Its runner is started from the agent as it is now
   * (`launchFor`), so the chat is moved to that tool first: its tool is set, what the old tool offered is dropped,
   * the old tool's conversation id is not sent (the caller drops it), and a chat with a conversation starts from
   * Relay's notes of it, as any move to another tool does. One line says so. Not a chat routed somewhere on purpose
   * (its route decides where it runs). Undefined when nothing moved.
   */
  private followAgent(session: Session): Session | undefined {
    const now = session.runner?.route ? undefined : this.deps.launchKindFor?.(session);
    if (!now || now === session.runnerKind) {
      return undefined;
    }
    const { journal, log } = this.deps;
    const talked = journal.listItems(session.id).some((item) => item.kind === 'user_message' && !item.hidden);
    if (talked) {
      this.prime(session.id, { note: this.noteFromRecords(session.id), from: 'records', by: 'relay' });
    }
    // (what the old tool offered, and a model picked on it, are not this one's: it says its own when it starts)
    const { options: _options, capabilities: _capabilities, context: _context, chosen: _chosen, ...runner } = { ...(journal.getSession(session.id)?.runner ?? {}) } as Record<string, unknown>;
    journal.setRunnerInfo(session.id, { runner });
    journal.setRunnerKind(session.id, now);
    const tool = (kind: string) => (kind === 'claude' ? 'Claude Code' : kind.charAt(0).toUpperCase() + kind.slice(1));
    const why = `${session.agentName} now runs on ${tool(now)}, not ${tool(session.runnerKind)}: ${talked ? 'it starts again here from Relay\'s notes of this chat.' : 'this chat starts there.'}`;
    journal.upsertItem({ sessionId: session.id, kind: 'notice', payload: { noticeKind: 'route', text: why } });
    log.info('session.agent_moved', { sessionId: session.id, agent: session.agentName, from: session.runnerKind, to: now });
    return journal.getSession(session.id) as Session;
  }

  /**
   * A chat of another Relay home's (its store was copied from there): its AI tool's conversation is that Relay's, so it
   * is not picked up here. Like a move to another tool, it starts from Relay's notes of the chat, and one line says so.
   */
  private notOwnConversation(session: Session): void {
    const { journal, log } = this.deps;
    if (journal.listItems(session.id).some((item) => item.kind === 'user_message' && !item.hidden)) {
      this.prime(session.id, { note: this.noteFromRecords(session.id), from: 'records', by: 'relay' });
    }
    journal.upsertItem({ sessionId: session.id, kind: 'notice', payload: { noticeKind: 'route', text: `This chat was started by another Relay (${String(session.runner?.home ?? 'another Relay folder')}): ${session.agentName} starts again here from Relay's notes of it, and that Relay's conversation is left as it is.` } });
    log.warn('session.other_home', { sessionId: session.id, agent: session.agentName });
  }

  /**
   * A chat that may only read (Lead, a chat in the project folder, a reviewer) is never run on an AI tool that cannot
   * be held to read only (`keepsReadOnly`: Antigravity set to "always-proceed"): such a tool runs commands and edits
   * without asking, and a write outside the project is seen by no check. It moves to the next option of its agent's
   * list that can be held, and one line says so ("Lead runs on Claude Code here: Antigravity cannot be kept
   * read-only"). With no such option, or only one out of usage, it is not started, and the line says what to do.
   */
  private holdToReadOnly(session: Session): { session: Session; moved: boolean } | { problem: string } {
    const holds = (kind: string, candidate: Session) => this.deps.keepsReadOnly?.(kind, candidate) !== false;
    if (this.accessOf(session) !== 'read' || holds(session.runnerKind, session)) {
      return { session, moved: false };
    }
    const { journal } = this.deps;
    const on = session.runner?.route as SessionRoute | undefined;
    const tool = on?.runner ?? session.runnerKind.charAt(0).toUpperCase() + session.runnerKind.slice(1);
    const tried: { runner: string; model?: string }[] = [];
    let next: NextRoute | undefined;
    for (let step = 0; step < 12; step++) {
      next = this.deps.nextRouteFor?.(session, tried);
      const candidate: Session | undefined = next
        ? { ...session, runnerKind: next.runnerKind, runner: { ...(session.runner ?? {}), route: { runner: next.runner, runnerKind: next.runnerKind, ...(next.model ? { model: next.model } : {}), ...(next.effort ? { effort: next.effort } : {}), why: next.why, tag: next.tag } } }
        : undefined;
      if (!next || (candidate && holds(next.runnerKind, candidate))) {
        break;
      }
      tried.push({ runner: next.runner, model: next.model });
    }
    const finalCandidate: Session | undefined = next
      ? { ...session, runnerKind: next.runnerKind, runner: { ...(session.runner ?? {}), route: { runner: next.runner, runnerKind: next.runnerKind, ...(next.model ? { model: next.model } : {}), ...(next.effort ? { effort: next.effort } : {}), why: next.why, tag: next.tag } } }
      : undefined;
    if (!next || !finalCandidate || !holds(next.runnerKind, finalCandidate)) {
      return { problem: `${session.agentName} only reads here, and ${tool} cannot be kept read-only: it runs commands and changes files without asking Relay. Add a Claude Code or Codex model to ${session.agentName}'s tier in the model tiers (Global Settings), and send your message again.` };
    }
    // (every option that can be held is out of usage: not started there to be cut off at once, and moved back here again)
    if (next.room === false) {
      return { problem: `${session.agentName} only reads here, and ${tool} cannot be kept read-only; ${next.runner}${next.model ? ` · ${next.model}` : ''}, its next option that can be, is at its usage limit. Send your message again once it has room, or add another Claude Code or Codex model to ${session.agentName}'s tier in the model tiers (Global Settings).` };
    }
    const why = `${session.agentName} runs on ${next.runner}${next.model ? ` · ${next.model}` : ''} here: ${tool} cannot be kept read-only.`;
    const route: SessionRoute = { runner: next.runner, runnerKind: next.runnerKind, ...(next.model ? { model: next.model } : {}), ...(next.effort ? { effort: next.effort } : {}), why, tag: `${tool} cannot be kept read-only` };
    // (a chat with a conversation already: the agent on the new tool starts from Relay's notes of it, as any move does)
    const talked = journal.listItems(session.id).some((item) => item.kind === 'user_message' && !item.hidden);
    if (talked) {
      this.prime(session.id, { note: this.noteFromRecords(session.id), from: 'records', by: 'relay', route });
    } else {
      const { options: _options, capabilities: _capabilities, context: _context, chosen: _chosen, ...runner } = { ...(session.runner ?? {}) } as Record<string, unknown>;
      journal.setRunnerInfo(session.id, { runner: { ...runner, route } });
      journal.setRunnerKind(session.id, route.runnerKind);
    }
    journal.upsertItem({ sessionId: session.id, kind: 'notice', payload: { noticeKind: 'route', text: why } });
    this.deps.log.info('session.read_only_moved', { sessionId: session.id, agent: session.agentName, from: session.runnerKind, to: route.runnerKind });
    return { session: journal.getSession(session.id) as Session, moved: true };
  }

  /**
   * Puts the session on what its agent file asks for, using the options the runner reports. A value
   * the runner does not offer is said in the transcript, with what is offered, and the session runs
   * on the runner's own choice. A read-only agent is started in the runner's planning mode when it
   * has one; what really holds it to "look, do not change" is the check after each of its replies.
   */
  private async applySettings(session: Session, live: Live, reported: RunnerOption[]): Promise<void> {
    const wanted = { ...(this.deps.settingsFor?.(session) ?? {}) };
    const runner = this.deps.journal.getSession(session.id)?.runner;
    const route = runner?.route as SessionRoute | undefined;
    if (route) {
      wanted.model = route.model;
      wanted.effort = route.effort;
    }
    // What the owner picked in the chat wins over both, every time it starts: their choice is kept until they change it
    const chosen = runner?.chosen as { model?: string; effort?: string } | undefined;
    if (chosen?.model) {
      wanted.model = chosen.model;
    }
    if (chosen?.effort) {
      wanted.effort = chosen.effort;
    }
    live.access = this.accessOf(this.deps.journal.getSession(session.id) ?? session);
    live.readOnly = live.access === 'read';
    let options = reported;
    const apply = async (category: RunnerOption['category'], value: string | undefined, name: string) => {
      if (!value) {
        return;
      }
      const option = options.find((candidate) => candidate.category === category);
      const lower = value.toLowerCase();
      const match = option?.values.find((candidate) => candidate.id === value) ?? option?.values.find((candidate) => candidate.id.toLowerCase() === lower || candidate.label.toLowerCase() === lower);
      if (!option || !match) {
        this.deps.journal.upsertItem({ sessionId: session.id, kind: 'notice', payload: { noticeKind: 'setting_unavailable', setting: name, wanted: value, offered: option?.values.map((candidate) => candidate.id) ?? [] } });
        this.deps.log.info('session.setting_unavailable', { sessionId: session.id, setting: name });
        return;
      }
      if (option.current !== match.id) {
        try {
          options = await live.adapter.setOption(option.id, match.id);
        } catch {
          this.deps.journal.upsertItem({ sessionId: session.id, kind: 'notice', payload: { noticeKind: 'setting_refused', setting: name, wanted: value } });
        }
      }
    };
    // The model first: what a runner offers for effort can depend on it
    await apply('model', wanted.model, 'model');
    await apply('effort', wanted.effort, 'effort');
    // The tool's mode follows from what the agent may do: its table says which mode fits, and a tool
    // that offers none of them is left as it is. What holds an agent to its level is Relay's own
    // rule for permission requests and the check after each reply, not the mode.
    const modes = options.find((candidate) => candidate.category === 'permission_mode')?.values ?? [];
    await apply('permission_mode', modeFor(live.access, dialectFor(session.runnerKind), modes.map((candidate) => candidate.id)), 'mode');
    this.recordOptions(session.id, options);
    const info = this.deps.journal.getSession(session.id)?.runner ?? {};
    this.deps.journal.setRunnerInfo(session.id, { runner: { ...info, readOnly: live.readOnly, access: live.access } });
  }

  /**
   * Whether tightening a live chat's access requires restarting/resuming its adapter so spawn-time isolation takes effect:
   * - Claude Code tightened into `read` needs `sessionMeta({ readOnly: true })` (`disallowedTools`) on `open`.
   * - Antigravity tightened into `read` or `ask` needs `isolateAntigravityReadOnly` (and `holdToReadOnly` for `read`).
   */
  private needsAccessRestart(session: Session, live: Live, access: Access): boolean {
    if (access === live.access) {
      return false;
    }
    if (session.runnerKind === 'claude' && access === 'read') {
      return true;
    }
    if (session.runnerKind === 'antigravity' && (access === 'read' || access === 'ask')) {
      return true;
    }
    return false;
  }

  /**
   * Reads what a live chat's agent may do again, and when it has changed since the chat started (the owner set
   * Reviewer to read only while its chat was open), puts the AI tool in the mode that fits and records the new level.
   */
  private async refreshAccess(sessionId: string, live: Live): Promise<void> {
    const { journal } = this.deps;
    const session = journal.getSession(sessionId);
    if (!session || journal.isInternal(sessionId)) {
      return;
    }
    const access = this.accessOf(session);
    if (access === live.access) {
      return;
    }
    live.access = access;
    live.readOnly = access === 'read';
    const options = (Array.isArray(session.runner?.options) ? session.runner.options : []) as RunnerOption[];
    const option = options.find((candidate) => candidate.category === 'permission_mode');
    const mode = option ? modeFor(access, dialectFor(session.runnerKind), option.values.map((candidate) => candidate.id)) : undefined;
    if (option && mode && option.current !== mode) {
      try {
        this.recordOptions(sessionId, await live.adapter.setOption(option.id, mode));
      } catch {
        journal.upsertItem({ sessionId, kind: 'notice', payload: { noticeKind: 'setting_refused', setting: 'mode', wanted: mode } });
      }
    }
    journal.setRunnerInfo(sessionId, { runner: { ...(journal.getSession(sessionId)?.runner ?? {}), readOnly: live.readOnly, access } });
    this.deps.log.info('session.access_changed', { sessionId, access });
  }

  /**
   * Records a turn and its opening message, whatever started it. It runs at once when the session
   * is free; otherwise it is queued, visibly, and runs when the turn before it ends.
   */
  send(sessionId: string, input: SendInput): Outcome<Turn> {
    const live = this.live.get(sessionId);
    if (!live || live.closing) {
      return refuse('conflict', `session ${sessionId} is not running; resume it first`);
    }
    const recorded = this.record(sessionId, input);
    if (!recorded.ok) {
      return recorded;
    }
    if (input.source === 'user') {
      live.held = false; // the user speaking again lets the queue move
    }
    this.pump(sessionId, live);
    return ok(this.deps.journal.getTurn(recorded.value.id) as Turn);
  }

  /**
   * The owner's message to a chat, whether or not its agent is running. A chat that is live takes it as `send`
   * does. One whose agent was closed (it sat idle, the chat was marked done), is being closed, or is still being
   * started has the turn and the message written at once, so the chat shows them; its agent is started behind
   * that, and the turn is sent the moment it is live. Messages sent meanwhile wait behind it, in order. A chat that
   * failed or was cut off is the owner's to resume: nothing is sent to it from here.
   */
  sendWhenLive(sessionId: string, input: SendInput): Outcome<Turn> {
    const live = this.live.get(sessionId);
    const session = this.deps.journal.getSession(sessionId);
    if (!session) {
      // (a chat that is not there is refused in the words a message to it always was)
      return refuse('conflict', `session ${sessionId} is not running; resume it first`);
    }
    // (a chat whose AI tool is up but still being set up, its model say, is not live yet: a reply begun now would run
    // in a chat that still reads `starting`. Its message waits the moment more, and goes with the rest)
    if (live && !live.closing && session.state !== 'starting') {
      return this.send(sessionId, input);
    }
    // (still being started: its AI tool is up, a message already waits for it, or the owner resumed it. A helper
    // Relay has only begun to start for its task is not the owner's to write to yet, as before)
    const starting = session.state === 'starting' && (!!live || this.waiting.has(sessionId) || this.resuming.has(sessionId));
    // Typing a message into a failed or interrupted chat restarts it automatically — only for the owner's own message.
    const ownerRestart = input.source === 'user' && (session.state === 'failed' || session.state === 'interrupted');
    if (this.frozen || !(live?.closing || session.state === 'stopped' || starting || ownerRestart)) {
      return refuse('conflict', `session ${sessionId} is not running; resume it first`);
    }
    if (ownerRestart && session.runner?.autoContinues) {
      const rest = { ...session.runner };
      delete rest.autoContinues;
      this.deps.journal.setRunnerInfo(sessionId, { runner: rest });
    }
    const recorded = this.record(sessionId, input);
    if (!recorded.ok) {
      return recorded;
    }
    this.waiting.add(sessionId);
    this.wake(sessionId);
    return ok(this.deps.journal.getTurn(recorded.value.id) as Turn);
  }

  /** Has the agent of a chat with a message waiting started: now, or as soon as a close under way is done. */
  private wake(sessionId: string): void {
    const begin = (): void => {
      if (!this.waiting.has(sessionId) || this.frozen) {
        return;
      }
      // (a start already under way sends what waits when it is live: see `startRunner`)
      if (this.deps.journal.getSession(sessionId)?.state === 'starting') {
        return;
      }
      const live = this.live.get(sessionId);
      if (live && !live.closing) {
        this.sendWaiting(sessionId, live);
        return;
      }
      this.track(sessionId, this.resume(sessionId));
    };
    const closing = this.closings.get(sessionId);
    if (closing) {
      this.track(sessionId, closing.then(begin, begin));
    } else {
      begin();
    }
  }

  /** The chat is live: what waited for it is sent, in the order it was written. What was said of a failed start is put away. */
  private sendWaiting(sessionId: string, live: Live): void {
    if (!this.waiting.delete(sessionId)) {
      return;
    }
    const { journal } = this.deps;
    for (const turn of journal.queuedTurns(sessionId)) {
      for (const item of journal.listTurnItems(turn.id)) {
        if (item.kind === 'notice' && item.payload.unsent === true && !item.hidden) {
          journal.upsertItem({ sessionId, itemId: item.itemId, kind: 'notice', payload: item.payload, hidden: true });
        }
      }
    }
    live.held = false;
    this.pump(sessionId, live);
  }

  /** Writes a turn and its opening message into a chat, and what follows from a message for the chat itself (its name, who began it). Nothing is sent. */
  private record(sessionId: string, input: SendInput): Outcome<Turn> {
    const { journal } = this.deps;
    // A message to a chat that was marked done opens it again: the one place that happens
    if (journal.getSession(sessionId)?.doneAt) {
      journal.setDone(sessionId, null);
    }
    const created = journal.createTurn({ sessionId, source: input.source });
    if (!created.ok) {
      return created;
    }
    journal.upsertItem({
      sessionId,
      turnId: created.value.id,
      kind: 'user_message',
      payload: {
        text: input.text,
        ...(input.source === 'user' ? {} : { source: input.source }),
        ...(input.from ? { from: input.from } : {}),
        ...(input.images?.length ? { images: input.images } : {}),
        ...(input.files?.length ? { files: input.files.map(normalizeFileRef) } : {}),
        ...(input.answers?.length ? { answers: input.answers } : {}),
      },
    });
    // (who began the chat: the owner, or Relay itself (a slice's build, knowledge upkeep). The Chats list is the owner's)
    const begun = journal.getSession(sessionId);
    if (begun && typeof begun.runner?.byOwner !== 'boolean') {
      journal.setRunnerInfo(sessionId, { runner: { ...(begun.runner ?? {}), byOwner: input.source === 'user' } }, true);
    }
    // A helper's chat is named by the task it was given ("Four-week grid"), not left untitled (the owner, 2026-11-27)
    if (begun?.parentSessionId && typeof begun.runner?.autoTitle !== 'string' && titleFrom(input.text)) {
      const helper = journal.getSession(sessionId) ?? begun;
      journal.setRunnerInfo(sessionId, { runner: { ...(helper.runner ?? {}), autoTitle: titleFrom(input.text) } }, true);
    }
    if (input.source === 'user') {
      // What the user first asked names the chat, until they name it themselves
      const session = journal.getSession(sessionId);
      if (session && !session.parentSessionId && typeof session.runner?.autoTitle !== 'string' && titleFrom(input.text)) {
        journal.setRunnerInfo(sessionId, { runner: { ...(session.runner ?? {}), autoTitle: titleFrom(input.text) } });
      }
      this.answeredInChat(sessionId, input.text, input.files);
    }
    return created;
  }

  /** Lets turns that a stop or a restart left queued run. Returns how many were waiting. */
  continueQueue(sessionId: string): Outcome<number> {
    const live = this.live.get(sessionId);
    if (!live) {
      return refuse('conflict', `session ${sessionId} is not running; resume it first`);
    }
    const waiting = this.deps.journal.queuedTurns(sessionId).length;
    live.held = false;
    this.pump(sessionId, live);
    return ok(waiting);
  }

  /**
   * Interrupts a working agent with a message (Steer). An AI tool that can be steered takes the message into the
   * reply it is on, which carries on. Otherwise its reply is stopped where it is, and the message is
   * the next thing it reads, ahead of nothing else. The agent keeps its chat and whatever task it
   * was on: this redirects its work, it does not end it. An agent that is not working is simply sent
   * the message.
   */
  async interrupt(sessionId: string, input: { text: string; images?: { mimeType: string; data: string }[]; files?: UploadedFileRef[]; /** It is on a task right now (not merely a chat that once was). */ onTask?: boolean }): Promise<Outcome<Turn>> {
    const live = this.live.get(sessionId);
    if (!live || live.closing) {
      return refuse('conflict', `session ${sessionId} is not running; resume it first`);
    }
    const working = !!live.turnId && !!live.pumping;
    const onTask = input.onTask ?? !!this.deps.journal.getSession(sessionId)?.dispatchId;
    // An AI tool that can be steered reads the message in the turn it is on, which carries on: nothing is stopped
    const turnId = live.turnId;
    if (working && turnId && live.adapter.steer) {
      const payload = { text: input.text, ...(input.images?.length ? { images: input.images } : {}), ...(input.files?.length ? { files: input.files.map(normalizeFileRef) } : {}) };
      // (put in its place in the reply first, unseen, so what the agent says after it comes after it; shown once taken)
      const placed = this.deps.journal.upsertItem({ sessionId, turnId, kind: 'user_message', payload, hidden: true });
      const taken = await live.adapter.steer(partsOf(payload));
      if (placed.ok) {
        this.deps.journal.upsertItem({ sessionId, itemId: placed.value.itemId, turnId, kind: 'user_message', payload, hidden: !taken });
      }
      if (taken) {
        this.answeredInChat(sessionId, input.text, input.files);
        return ok(this.deps.journal.getTurn(turnId) as Turn);
      }
    }
    // Otherwise its reply is stopped where it is, and the message is the next thing it reads
    const interrupted = working && this.live.get(sessionId) === live && !!live.turnId;
    if (interrupted) {
      live.steering = true;
      const stopped = await this.stop(sessionId);
      if (!stopped.ok || !this.live.has(sessionId)) {
        return refuse('conflict', 'the agent could not be interrupted; its AI tool had to be closed');
      }
    }
    const text = interrupted && onTask ? `${input.text}\n\n(From Relay: the user interrupted your work with the message above. Take it into account and carry on with the task you were given; report as you were asked to when it is done.)` : input.text;
    const sent = this.send(sessionId, { source: 'user', text, images: input.images, files: input.files });
    if (sent.ok) {
      this.continueQueue(sessionId);
    }
    return sent;
  }

  /**
   * Stops the running turn. It is recorded as `stopped`, which is not a failure. Turns queued behind
   * it stay queued until the user sends something or asks to continue. A runner that does not
   * return in time is closed, and the session with it.
   */
  async stop(sessionId: string): Promise<Outcome<Turn | undefined>> {
    const live = this.live.get(sessionId);
    if (!live) {
      return refuse('not_found', `session ${sessionId} is not running`);
    }
    live.held = true;
    const turnId = live.turnId;
    if (!turnId || !live.pumping) {
      return ok(undefined);
    }
    live.stopRequested = true;
    this.deps.log.info('turn.stop_requested', { sessionId, turnId });
    await live.adapter.stopTurn();
    const finished = await Promise.race([live.pumping.then(() => 'done' as const), delay(this.deps.stopGraceMs ?? 10000)]);
    if (finished === 'timeout') {
      // (the agent could not be interrupted cleanly: this is a stop, and whatever waits on its task is told so)
      live.steering = false;
      this.deps.log.warn('turn.stop_forced', { sessionId, turnId });
      await this.close(sessionId);
    }
    return ok(this.deps.journal.getTurn(turnId));
  }

  /**
   * Shows, in a chat, the card of a question asked in another (`linkedTo`): the same question, in one more place. Its
   * answer is the question's own (`answer` passes it on), so the agent that asked it gets it, and the card here closes
   * with it. Nothing is asked of the owner twice: it is no second thing in any list.
   */
  showQuestion(sessionId: string, of: { sessionId: string; itemId: string }, context: Record<string, unknown> = {}): Outcome<Item> {
    const { journal } = this.deps;
    const original = journal.getItem(of.sessionId, of.itemId);
    if (!journal.getSession(sessionId) || original?.kind !== 'question') {
      return refuse('not_found', `question ${of.itemId} of session ${of.sessionId} does not exist`);
    }
    const asker = journal.getSession(of.sessionId)?.agentName ?? 'An agent';
    const shown = journal.upsertItem({
      sessionId,
      turnId: this.live.get(sessionId)?.turnId ?? null,
      kind: 'question',
      payload: { questionKind: original.payload.questionKind ?? 'choice', title: original.payload.title, options: original.payload.options ?? [], ...(original.payload.upload ? { upload: original.payload.upload } : {}), state: original.payload.state, origin: 'runtime', linkedTo: { sessionId: of.sessionId, questionId: of.itemId }, askedBy: asker, ...context },
    });
    if (shown.ok) {
      journal.upsertItem({ sessionId, itemId: shown.value.itemId, kind: 'question', mode: 'merge', payload: { questionId: shown.value.itemId } });
    }
    return shown.ok ? ok(journal.getItem(sessionId, shown.value.itemId) as Item) : shown;
  }

  /**
   * Withdraws open questions nobody needs answered any more (their slice was stopped, put back to Planned, or merged):
   * each leaves every list and card, the cards that show it close with it, and the chat it was asked in says so in
   * one quiet line. Nothing is told to the agent that asked: its work is not going on.
   */
  withdraw(questions: { sessionId: string; item: Item }[], why: string): number {
    const { journal } = this.deps;
    let count = 0;
    const chats = new Set<string>();
    for (const { sessionId, item } of questions) {
      const now = journal.getItem(sessionId, item.itemId);
      if (now?.kind !== 'question' || now.payload.state !== 'open') {
        continue;
      }
      // (the cards that show it, in other chats: closed with it)
      const cards = (this.deps.twinsOf?.(sessionId, now) ?? []).filter((twin) => {
        const link = linkOf(twin.item);
        return !!link && link.sessionId === sessionId && link.questionId === item.itemId;
      });
      journal.upsertItem({ sessionId, itemId: item.itemId, kind: 'question', mode: 'merge', payload: { state: 'cancelled', withdrawn: why } });
      count += 1;
      for (const card of cards) {
        journal.upsertItem({ sessionId: card.sessionId, itemId: card.item.itemId, kind: 'question', mode: 'merge', payload: { state: 'cancelled', withdrawn: why } });
        this.settleNeedsUser(card.sessionId);
      }
      if (!linkOf(now) && !chats.has(sessionId)) {
        chats.add(sessionId);
        journal.upsertItem({ sessionId, kind: 'notice', payload: { noticeKind: 'question_withdrawn', text: `Question withdrawn: ${why}.` } });
      }
      this.settleNeedsUser(sessionId);
    }
    if (count) {
      this.deps.log.info('question.withdrawn', { count, why });
    }
    return count;
  }

  /** Answers an open question from its card. */
  answer(sessionId: string, questionId: string, answer: QuestionAnswer, cascade = true): Outcome<Item> {
    const { journal } = this.deps;
    const live = this.live.get(sessionId);
    const item = journal.getItem(sessionId, questionId);
    const fromRuntime = item?.payload.origin === 'runtime';
    if ((!live && !fromRuntime) || !item || item.kind !== 'question') {
      return refuse('not_found', `question ${questionId} of session ${sessionId} is not waiting`);
    }
    if (item.payload.state !== 'open') {
      return refuse('illegal_transition', `question ${questionId} was already ${String(item.payload.state)}`);
    }
    // The card of a question asked in another chat: the answer is that question's, and goes to whoever asked it
    const link = linkOf(item);
    if (link) {
      const original = journal.getItem(link.sessionId, link.questionId);
      if (original?.payload.state === 'open') {
        const given = this.answer(link.sessionId, link.questionId, answer);
        if (!given.ok) {
          return given;
        }
      }
      const closed = journal.getItem(sessionId, questionId);
      return closed?.payload.state === 'open' ? this.closeCard(sessionId, questionId, journal.getItem(link.sessionId, link.questionId) ?? original) : ok(closed as Item);
    }
    if (fromRuntime) {
      const options = Array.isArray(item.payload.options) ? (item.payload.options as { id: string }[]) : [];
      if ('optionId' in answer && !options.some((option) => option.id === answer.optionId)) {
        return refuse('conflict', `question ${questionId} has no option ${answer.optionId}`);
      }
    } else if (!live?.adapter.answerQuestion(questionId, answer)) {
      return refuse('conflict', `the runner did not accept that answer to question ${questionId}`);
    }
    const cancelled = 'cancel' in answer;
    const answerFiles = !cancelled && Array.isArray(answer.files) && answer.files.length ? answer.files.map(normalizeFileRef) : undefined;
    // An agent's own question: its answer is kept until every question of its that is open is settled, and they are
    // told to it together (`deliverOwn`). Answered one at a time, each answer started a reply of its own, and the
    // agent carried on before the rest were answered
    const own = fromRuntime && ownQuestion(item);
    if (answerFiles && !own) {
      return refuse('conflict', 'Files can only be attached when answering an agent question.');
    }
    const updated = journal.upsertItem({
      sessionId,
      itemId: questionId,
      kind: 'question',
      mode: 'merge',
      payload: {
        ...(cancelled ? { state: 'cancelled' } : { state: 'answered', answer: 'optionId' in answer ? answer.optionId : answer.text, ...(answerFiles ? { files: answerFiles } : {}) }),
        ...(own ? { undelivered: true } : {}),
      },
    });
    this.settleNeedsUser(sessionId);
    if (cascade && updated.ok) {
      this.answerTwins(sessionId, updated.value, answer);
    }
    if (own) {
      this.deliverOwn(sessionId);
      return updated;
    }
    if (fromRuntime && updated.ok) {
      for (const listener of [...this.answerListeners]) {
        try {
          listener(sessionId, updated.value, answer);
        } catch {
          this.deps.log.warn('question.listener_failed', { sessionId, questionId });
        }
      }
    }
    return updated;
  }

  /**
   * The owner dismissed a question in "Needs you" (`DISMISS`): it is cancelled everywhere it is shown, and the agent
   * that asked is told plainly "The owner dismissed this question." (an agent's own question, told with any others
   * of its own as they are settled). A question its AI tool asked itself is cancelled to it.
   */
  dismiss(sessionId: string, questionId: string): Outcome<Item> {
    const { journal } = this.deps;
    const item = journal.getItem(sessionId, questionId);
    if (!item || item.kind !== 'question' || item.payload.state !== 'open') {
      return refuse('not_found', `question ${questionId} of session ${sessionId} is not waiting`);
    }
    const link = linkOf(item);
    if (link) {
      const original = journal.getItem(link.sessionId, link.questionId);
      if (original?.payload.state === 'open') {
        const dismissed = this.dismiss(link.sessionId, link.questionId);
        if (!dismissed.ok) {
          return dismissed;
        }
      }
      const closed = journal.getItem(sessionId, questionId);
      return closed?.payload.state === 'open' ? this.closeCard(sessionId, questionId, journal.getItem(link.sessionId, link.questionId) ?? original) : ok(closed as Item);
    }
    if (item.payload.origin === 'runtime' && ownQuestion(item)) {
      const updated = journal.upsertItem({ sessionId, itemId: questionId, kind: 'question', mode: 'merge', payload: { state: 'cancelled', dismissed: true, undelivered: true } });
      this.settleNeedsUser(sessionId);
      if (updated.ok) {
        this.answerTwins(sessionId, updated.value, { cancel: true });
      }
      this.deliverOwn(sessionId, true);
      return updated;
    }
    const cancelled = this.answer(sessionId, questionId, { cancel: true });
    return cancelled.ok ? journal.upsertItem({ sessionId, itemId: questionId, kind: 'question', mode: 'merge', payload: { dismissed: true } }) : cancelled;
  }

  /** A card that shows another chat's question, closed as that question was settled (answered with it, or set aside). */
  private closeCard(sessionId: string, questionId: string, settled: Item | undefined): Outcome<Item> {
    const state = settled?.payload.state === 'answered' ? 'answered' : 'cancelled';
    const settledFiles = Array.isArray(settled?.payload.files) && settled.payload.files.length ? settled.payload.files : undefined;
    const closed = this.deps.journal.upsertItem({ sessionId, itemId: questionId, kind: 'question', mode: 'merge', payload: { state, ...(state === 'answered' ? { answer: settled?.payload.answer, ...(settledFiles ? { files: settledFiles } : {}) } : {}), shownOnly: true } });
    this.settleNeedsUser(sessionId);
    return closed;
  }

  /**
   * The owner answered one record of a question: every other record of it still open is answered with it
   * (`twinsOf`). A card that only shows it closes; another record (old data: Lead asked the builder's question again)
   * is answered as its own, and its asker told. An answer one record does not offer is given in its words.
   */
  private answerTwins(sessionId: string, answered: Item, answer: QuestionAnswer): void {
    const options = Array.isArray(answered.payload.options) ? (answered.payload.options as { id: string; label: string }[]) : [];
    for (const twin of this.deps.twinsOf?.(sessionId, answered) ?? []) {
      const now = this.deps.journal.getItem(twin.sessionId, twin.item.itemId);
      if (now?.payload.state !== 'open') {
        continue;
      }
      if (linkOf(now)) {
        this.closeCard(twin.sessionId, now.itemId, answered);
        continue;
      }
      const theirs = Array.isArray(now.payload.options) ? (now.payload.options as { id: string }[]) : [];
      const given: QuestionAnswer =
        'optionId' in answer && !theirs.some((option) => option.id === answer.optionId)
          ? { text: options.find((option) => option.id === answer.optionId)?.label ?? answer.optionId, ...(answer.files?.length ? { files: answer.files } : {}) }
          : answer;
      const done = this.answer(twin.sessionId, now.itemId, given, false);
      this.deps.log.info('question.answered_with_twin', { sessionId: twin.sessionId, questionId: now.itemId, ok: done.ok });
    }
  }

  /**
   * The owner's answers to several of an agent's own questions, given together (the deck): each is answered, or
   * skipped, and the agent is told all of them in one message. Every question named must be one of its own, still
   * open; nothing is settled unless all of them can be.
   */
  answerAll(sessionId: string, answers: { questionId: string; answer: QuestionAnswer | { skip: true } }[]): Outcome<{ answered: number; skipped: number }> {
    const { journal } = this.deps;
    const items = answers.map((entry) => journal.getItem(sessionId, entry.questionId));
    for (const [index, item] of items.entries()) {
      const given = answers[index].answer;
      if (!item || item.kind !== 'question' || !ownQuestion(item)) {
        return refuse('not_found', `question ${answers[index].questionId} of session ${sessionId} is not one of the agent's own questions`);
      }
      if (item.payload.state !== 'open') {
        return refuse('illegal_transition', `question ${item.itemId} was already ${String(item.payload.state)}`);
      }
      const options = Array.isArray(item.payload.options) ? (item.payload.options as { id: string }[]) : [];
      if ('optionId' in given && !options.some((option) => option.id === given.optionId)) {
        return refuse('conflict', `question ${item.itemId} has no option ${given.optionId}`);
      }
    }
    let answered = 0;
    for (const [index, item] of (items as Item[]).entries()) {
      const given = answers[index].answer;
      const skipped = 'skip' in given || 'cancel' in given;
      const givenFiles = !skipped && Array.isArray(given.files) && given.files.length ? given.files.map(normalizeFileRef) : undefined;
      answered += skipped ? 0 : 1;
      journal.upsertItem({
        sessionId,
        itemId: item.itemId,
        kind: 'question',
        mode: 'merge',
        payload: {
          ...(skipped
            ? { state: 'cancelled', skipped: true }
            : { state: 'answered', answer: 'optionId' in given ? given.optionId : (given as { text: string }).text, ...(givenFiles ? { files: givenFiles } : {}) }),
          undelivered: true,
        },
      });
    }
    this.settleNeedsUser(sessionId);
    for (const [index, item] of (items as Item[]).entries()) {
      const given = answers[index].answer;
      const now = journal.getItem(sessionId, item.itemId);
      if (now) {
        this.answerTwins(sessionId, now, 'skip' in given ? { cancel: true } : given);
      }
    }
    // (told even when every one was skipped: the agent waits to hear, and is told that nothing was answered)
    this.deliverOwn(sessionId, true);
    return ok({ answered, skipped: answers.length - answered });
  }

  /**
   * Tells an agent the owner's answers to its own questions, once none of them is still open: every answer not yet
   * told, together, in the order asked. A question the owner set aside is told as skipped beside the answers; one
   * set aside with nothing answered is not told at all (as a lone dismissed question never was), unless `always`.
   */
  private deliverOwn(sessionId: string, always = false): void {
    const { journal } = this.deps;
    const mine = journal.listItems(sessionId).filter((item) => item.kind === 'question' && ownQuestion(item));
    if (mine.some((item) => item.payload.state === 'open')) {
      return;
    }
    const waiting = mine.filter((item) => item.payload.undelivered === true);
    if (!waiting.length) {
      return;
    }
    for (const item of waiting) {
      journal.upsertItem({ sessionId, itemId: item.itemId, kind: 'question', mode: 'merge', payload: { undelivered: false } });
    }
    // (one the owner dismissed is told plainly as that: an answer, so the agent does not wait or ask again)
    const answers: OwnAnswer[] = waiting.map((item) => {
      const files = Array.isArray(item.payload.files) && item.payload.files.length ? (item.payload.files as UploadedFileRef[]) : undefined;
      return {
        question: item,
        answer: item.payload.state === 'answered' ? String(item.payload.answer ?? '') : item.payload.dismissed === true ? DISMISS.answer : undefined,
        ...(files ? { files } : {}),
      };
    });
    if (!always && answers.every((entry) => entry.answer === undefined)) {
      return;
    }
    for (const listener of [...this.ownListeners]) {
      try {
        listener(sessionId, answers);
      } catch {
        this.deps.log.warn('question.listener_failed', { sessionId, questionId: waiting[0].itemId });
      }
    }
  }

  /**
   * The owner's pick in the chat's picker (its model, its effort, a switch). It applies to the running chat at once,
   * and is kept on the chat (`chosen`): applied again whenever its agent starts, so a restart does not undo it. A chat
   * that is not running keeps it for its next start. A chat a usage limit stopped is no longer held by it: the next
   * message runs on what was picked. A pick its AI tool will not take is said in the chat, in one line naming what to
   * pick instead, and the refusal says it was said there (`said_in_chat`), so the screen does not say it again.
   */
  async setOption(sessionId: string, optionId: string, value: string): Promise<Outcome<RunnerOption[]>> {
    const { journal } = this.deps;
    const session = journal.getSession(sessionId);
    if (!session) {
      return refuse('not_found', `session ${sessionId} does not exist`);
    }
    const options = (session.runner?.options ?? []) as RunnerOption[];
    const option = options.find((candidate) => candidate.id === optionId);
    const keep = (recorded: RunnerOption[]) => {
      const now = journal.getSession(sessionId)?.runner ?? {};
      const { limited: _limited, ...rest } = now;
      const chosen = { ...((now.chosen as Record<string, string> | undefined) ?? {}) };
      if (option?.category === 'model') {
        chosen.model = value;
      } else if (option?.category === 'effort') {
        chosen.effort = value;
      }
      journal.setRunnerInfo(sessionId, { runner: { ...rest, options: recorded, ...(Object.keys(chosen).length ? { chosen } : {}) } });
      this.limitTried.delete(sessionId);
    };
    const live = this.live.get(sessionId);
    if (!live || live.closing) {
      // (not running: kept, and applied when its agent starts)
      if (!option || !option.values.some((candidate) => candidate.id === value)) {
        return refuse('conflict', `${session.agentName}'s AI tool does not offer that here.`);
      }
      const recorded = options.map((candidate) => (candidate.id === optionId ? { ...candidate, current: value } : candidate));
      keep(recorded);
      return ok(recorded);
    }
    try {
      const recorded = await live.adapter.setOption(optionId, value);
      keep(recorded);
      return ok(recorded);
    } catch {
      this.deps.log.warn('session.option_refused', { sessionId, optionId });
      const said = (id: string | null | undefined) => option?.values.find((candidate) => candidate.id === id)?.label ?? id ?? '';
      const instead = option?.values.find((candidate) => candidate.id !== value && candidate.id !== option.current && candidate.id !== 'default');
      const text = `${session.agentName}'s AI tool would not switch to ${said(value)}${option?.current ? `; it stays on ${said(option.current)}` : ''}.${instead ? ` Pick another, such as ${instead.label}.` : ''}`;
      journal.upsertItem({ sessionId, kind: 'notice', payload: { noticeKind: 'option_refused', text } });
      return refuse('said_in_chat', text);
    }
  }

  /**
   * The owner moves a chat to another AI tool (or another model of one) in its picker. On the same tool it is a model
   * pick (`setOption`). On another, the chat stays and its agent carries on there: a new session of that tool, started
   * from a hand-over note Relay writes from its own records of the chat (`noteFromRecords`), said in one line. It stays
   * there until the owner picks again. Refused mid-reply, in words.
   */
  async moveChat(sessionId: string, runner: string, model?: string): Promise<Outcome<Session>> {
    const { journal } = this.deps;
    const session = journal.getSession(sessionId);
    if (!session) {
      return refuse('not_found', `session ${sessionId} does not exist`);
    }
    const route = this.deps.routeTo?.(session, runner, model);
    if (!route) {
      return refuse('conflict', `${runner} is not set up. Set it up on the Subscriptions page first.`);
    }
    const on = (session.runner?.route as SessionRoute | undefined)?.runner;
    if (route.runnerKind === session.runnerKind && (!on || on === runner)) {
      // (the same AI tool: only its model changes, in the same conversation)
      const models = ((session.runner?.options ?? []) as RunnerOption[]).find((option) => option.category === 'model');
      const lower = model?.toLowerCase();
      const value = models?.values.find((candidate) => candidate.id === model) ?? models?.values.find((candidate) => candidate.id.toLowerCase() === lower || candidate.label.toLowerCase() === lower);
      if (!model) {
        return ok(session);
      }
      if (!models || !value) {
        return refuse('conflict', `${runner} does not offer ${model} here.`);
      }
      const set = await this.setOption(sessionId, models.id, value.id);
      return set.ok ? ok(journal.getSession(sessionId) as Session) : set;
    }
    const label = `${runner}${model ? ` · ${model}` : ''}`;
    const note = this.noteFromRecords(sessionId);
    const said = { noticeKind: FRESH_KIND, agent: session.agentName, by: 'owner', fromRecords: true, text: `${session.agentName} carries on on ${label}, from Relay's notes of this chat.` };
    const live = this.live.get(sessionId);
    if (!live) {
      // (not running: it starts there, from the note, with the next message)
      this.prime(sessionId, { note, from: 'records', by: 'owner', route });
      journal.upsertItem({ sessionId, kind: 'notice', payload: said });
      return ok(journal.getSession(sessionId) as Session);
    }
    if (live.closing || this.frozen) {
      return refuse('conflict', `${session.agentName}'s chat is closing. Pick again in a moment.`);
    }
    if (live.turnId || live.pumping || journal.queuedTurns(sessionId).length) {
      return refuse('conflict', `${session.agentName} is in the middle of a reply. It can be moved once it has finished.`);
    }
    const work = this.restart(sessionId, live, { note, from: 'records', by: 'owner', route, said });
    live.pumping = work.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      live.pumping = undefined;
    });
    return work;
  }

  /**
   * Closes a session: its running turn is stopped, its runner is asked to close, and every process
   * recorded for it is closed. The journal stays; the session can be resumed.
   */
  /** Closes under way: asked twice, a close is done once; a message waits for it before starting the chat again. */
  private readonly closings = new Map<string, Promise<Outcome<Session>>>();

  /** Resolves when a close under way (if any) is done. */
  async closed(sessionId: string): Promise<void> {
    await this.closings.get(sessionId);
  }

  close(sessionId: string): Promise<Outcome<Session>> {
    const under = this.closings.get(sessionId);
    if (under) {
      return under;
    }
    const closing = this.closeNow(sessionId).finally(() => this.closings.delete(sessionId));
    this.closings.set(sessionId, closing);
    return closing;
  }

  private async closeNow(sessionId: string): Promise<Outcome<Session>> {
    const { journal, registry } = this.deps;
    const live = this.live.get(sessionId);
    if (!live) {
      const session = journal.getSession(sessionId);
      return session ? ok(session) : refuse('not_found', `session ${sessionId} does not exist`);
    }
    live.closing = true;
    live.held = true;
    if (live.turnId) {
      live.stopRequested = true;
      await live.adapter.stopTurn();
    }
    await live.adapter.close();
    const closed = await registry.closeSession(sessionId);
    // The runner's exit ends the running turn; wait for that to be written
    await Promise.race([live.pumping ?? Promise.resolve(), delay(2000)]);
    this.live.delete(sessionId);
    this.cancelOpenQuestions(sessionId);
    const current = journal.getSession(sessionId) as Session;
    this.deps.log.info('session.closed', { sessionId, processesClosed: closed.closed, processesUnknown: closed.unknown });
    if (current.state === 'stopped' || current.state === 'failed') {
      return ok(current);
    }
    return journal.setSessionState(sessionId, 'stopped');
  }

  /**
   * Closes the idle chats `idleToClose` names (see idle.ts: the one rule for which stay warm), to free their runners'
   * memory. Never one with a reply running, a message waiting or a question open, nor one of Relay's own, nor one
   * `spare` says is in the middle of work. They are marked as closed for sitting idle, so mail starts them again.
   */
  async trimIdle(policy: { keep?: number; maxIdleMs?: number; spare?(session: Session): boolean; finished?(session: Session): boolean; kept?(session: Session): boolean } = {}): Promise<string[]> {
    const closing = idleToClose(this.idleChats(policy), this.deps.clock.now(), policy.keep, policy.maxIdleMs);
    await Promise.all(
      closing.map(async (sessionId) => {
        await this.close(sessionId);
        this.retired.add(sessionId);
      }),
    );
    if (closing.length) {
      this.deps.log.info('sessions.trimmed', { closed: closing.length, live: this.live.size });
    }
    return closing;
  }

  /** The open chats doing nothing (no reply, no message waiting), as the trim weighs them; `spare` ones left out. */
  idleChats(policy: { spare?(session: Session): boolean; finished?(session: Session): boolean; kept?(session: Session): boolean } = {}): IdleChat[] {
    const idle: IdleChat[] = [];
    for (const [sessionId, live] of this.live) {
      const session = this.deps.journal.getSession(sessionId);
      if (!session || session.state !== 'idle' || live.turnId || live.pumping || live.closing || this.deps.journal.queuedTurns(sessionId).length > 0 || this.deps.journal.isInternal(sessionId) || policy.spare?.(session)) {
        continue;
      }
      idle.push({ id: sessionId, lastActivity: live.lastActivity, finished: policy.finished?.(session) === true, kept: policy.kept?.(session) === true });
    }
    return idle;
  }

  /** Closes these chats, when each is still open and doing nothing (the app's one warm-chat limit asked). Their journals stay. */
  async closeIdle(ids: readonly string[]): Promise<string[]> {
    const idle = new Set(this.idleChats().map((chat) => chat.id));
    const closing = ids.filter((id) => idle.has(id));
    await Promise.all(
      closing.map(async (sessionId) => {
        await this.close(sessionId);
        this.retired.add(sessionId);
      }),
    );
    if (closing.length) {
      this.deps.log.info('sessions.trimmed', { closed: closing.length, live: this.live.size, app: true });
    }
    return closing;
  }

  /** Closes sessions that have been idle for longer than `maxIdleMs`. Their journals stay. */
  async retireIdle(maxIdleMs: number): Promise<string[]> {
    const now = this.deps.clock.now();
    const retired: string[] = [];
    for (const [sessionId, live] of [...this.live]) {
      const session = this.deps.journal.getSession(sessionId);
      if (session?.state === 'idle' && !live.turnId && this.deps.journal.queuedTurns(sessionId).length === 0 && now - live.lastActivity >= maxIdleMs) {
        await this.close(sessionId);
        this.retired.add(sessionId);
        retired.push(sessionId);
      }
    }
    return retired;
  }

  /** Closes every live session. Called when the host shuts down. */
  private frozen = false;

  /** Relay is going away: nothing that fails from here on is a real failure, and none is written down. */
  get closing(): boolean {
    return this.frozen;
  }

  /**
   * The host is going away (the window closes or reloads). Every runner is ended, and nothing is
   * written about it: a reply under way stays "running", a chat at work stays "working". That is
   * what a host that simply died leaves behind, so the next start picks all of it up the one proven
   * way. Ending the replies as "stopped" here would read as the user stopping the work.
   */
  async freezeAll(): Promise<void> {
    this.frozen = true;
    const all = [...this.live];
    this.live.clear();
    await Promise.all(
      all.map(async ([sessionId, live]) => {
        live.closing = true;
        // (the runner is asked to end its reply so that it exits promptly; nothing it says from here on is written)
        if (live.turnId) {
          await Promise.race([live.adapter.stopTurn().catch(() => undefined), delay(2000)]);
        }
        await live.adapter.close().catch(() => undefined);
        await this.deps.registry.closeSession(sessionId).catch(() => undefined);
        await Promise.race([live.pumping ?? Promise.resolve(), delay(2000)]);
      }),
    );
    // A runner that was still starting ends itself when it sees Relay is closing: waited for, so the store is still there for it
    await Promise.race([Promise.allSettled([...this.startings]), delay(5000)]);
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.live.keys()].map((sessionId) => this.close(sessionId)));
  }

  /** Resolves when the session has no turn running and nothing it will run next. */
  async settled(sessionId: string): Promise<void> {
    for (;;) {
      // (a message waiting for the chat's agent to start: the start first, then what it sends)
      const waking = this.wakes.get(sessionId);
      if (waking) {
        await waking;
        if (this.wakes.get(sessionId) === waking) {
          this.wakes.delete(sessionId);
        }
        continue;
      }
      const pumping = this.live.get(sessionId)?.pumping;
      if (!pumping) {
        return;
      }
      await pumping;
    }
  }

  // The queue

  private pump(sessionId: string, live: Live): void {
    if (live.pumping) {
      return;
    }
    live.pumping = this.runQueue(sessionId, live).finally(() => {
      live.pumping = undefined;
    });
  }

  private async runQueue(sessionId: string, live: Live): Promise<void> {
    const { journal, log } = this.deps;
    // (a runner that has gone runs nothing more: what is queued stays queued for a resume)
    while (!live.held && !live.closing && !live.gone && this.live.get(sessionId) === live) {
      const [next] = journal.queuedTurns(sessionId);
      if (!next) {
        return;
      }
      // If access tightened on a live Claude Code (to read) or Antigravity (to read/ask) session, restart/resume the
      // adapter cleanly before starting the turn so holdToReadOnly / isolateAntigravityReadOnly / sessionMeta apply.
      const beforeStart = journal.getSession(sessionId);
      if (beforeStart && !journal.isInternal(sessionId)) {
        const nextAccess = this.accessOf(beforeStart);
        if (this.needsAccessRestart(beforeStart, live, nextAccess)) {
          live.closing = true;
          await live.adapter.close().catch(() => undefined);
          await this.deps.registry.closeSession(sessionId).catch(() => undefined);
          if (this.frozen) {
            return;
          }
          if (this.live.get(sessionId) === live) {
            this.live.delete(sessionId);
          }
          journal.setSessionState(sessionId, 'stopped');
          this.waiting.add(sessionId);
          log.info('session.access_restarted', { sessionId, access: nextAccess });
          const reopened = this.resume(sessionId);
          this.track(sessionId, reopened);
          await reopened;
          return;
        }
      }
      const started = journal.setTurnState(next.id, 'running');
      if (!started.ok) {
        return;
      }
      live.turnId = next.id;
      live.stopRequested = false;
      live.tokens = undefined;
      journal.setSessionState(sessionId, 'working');
      log.info('turn.started', { sessionId, turnId: next.id, source: next.source, ordinal: next.ordinal });
      // (a chat of Relay's own, reading usage in a scratch folder, changes nothing: no snapshot, and so no record kept of its folder)
      const folder = journal.isInternal(sessionId) ? undefined : journal.getSession(sessionId)?.cwd;
      const before = folder ? await this.deps.changes?.snapshot(folder, { sessionId, turnId: next.id }) : undefined;
      // An agent working in a job's own copy: the project folder is watched too, for files it writes there by mistake
      const project = journal.getSession(sessionId)?.worktreeId ? this.deps.projectOf?.(journal.getSession(sessionId) as Session) : undefined;
      const watchProject = Boolean(project && folder && project !== folder && this.deps.changes);
      const projectHeadBefore = watchProject ? await this.gitHead(project as string) : '';
      const projectBefore = watchProject ? await this.deps.changes?.snapshot(project as string, { sessionId, turnId: next.id }) : undefined;
      if (before) {
        journal.setTurnTree(next.id, 'before', before);
      }
      // A chat in the project folder of a project on the new core: what its steps change there is put back after the reply
      const asked = journal.getSession(sessionId);
      const watch = folder && before && asked && !asked.worktreeId ? await this.deps.projectFolder?.watch(asked, folder).catch(() => undefined) : undefined;

      // What the agent may do is read again at every turn: a change in Settings reaches a chat already open
      await this.refreshAccess(sessionId, live);
      // (a stop that arrived while the snapshot was taken is honoured without bothering the runner)
      const prompt = this.promptFor(sessionId, next, live);
      journal.setTurnSent(next.id, prompt.sentChars, prompt.preambleChars);
      const end: TurnEnd = live.stopRequested ? { state: 'stopped', stopReason: 'user' } : await live.adapter.sendTurn({ turnId: next.id, parts: prompt.parts });
      if (this.frozen) {
        return;
      }
      if (project && projectBefore && folder && this.deps.changes) {
        await this.keepToCopy(sessionId, next.id, live, project, projectBefore, projectHeadBefore, folder);
      }
      if (folder && before && this.deps.changes) {
        const after = await this.deps.changes.snapshot(folder, { sessionId, turnId: next.id });
        if (after) {
          journal.setTurnTree(next.id, 'after', after);
          let files = await this.deps.changes.diff(folder, before, after);
          if (watch && files.length) {
            const steps = journal
              .listTurnItems(next.id)
              .filter((item) => item.kind === 'tool_call')
              .map((item) => JSON.stringify(item.payload).replace(/\\\\/g, '/'));
            const done = await watch({ before, files, steps });
            if (done.back.length) {
              journal.setTurnTree(next.id, 'after', (await this.deps.changes.snapshot(folder, { sessionId, turnId: next.id })) ?? after);
              journal.upsertItem({ sessionId, itemId: `${next.id}:project-folder`, turnId: next.id, kind: 'notice', payload: { noticeKind: 'read_only_put_back', files: done.back, projectFolder: true } });
              this.deps.guarded?.(sessionId);
              log.warn('session.project_folder_put_back', { sessionId, turnId: next.id, files: done.back.length });
            }
            // (what is left is what no step named: said as a change in the folder, and committed as one made outside Relay at the next merge)
            files = done.left;
          }
          // A read-only agent that changed files anyway, in a job's own copy of the project: nobody
          // else works there during its reply, so the files are simply put back as they were.
          const putBack = files.length > 0 && live.readOnly && !!journal.getSession(sessionId)?.worktreeId;
          if (putBack) {
            for (const file of files) {
              await this.deps.changes.restoreFile(folder, before, file.path);
            }
            journal.setTurnTree(next.id, 'after', (await this.deps.changes.snapshot(folder, { sessionId, turnId: next.id })) ?? after);
            journal.upsertItem({ sessionId, itemId: `${next.id}:read-only`, turnId: next.id, kind: 'notice', payload: { noticeKind: 'read_only_put_back', files: files.map((file) => file.path) } });
            this.deps.guarded?.(sessionId);
            log.warn('session.read_only_broken', { sessionId, turnId: next.id, files: files.length, putBack: true });
          } else if (files.length) {
            // In the user's own folder Relay cannot tell the agent's change from one the user made in
            // that minute, so it is said plainly, with the files, and can be undone with one click
            journal.upsertItem({ sessionId, itemId: `${next.id}:edits`, turnId: next.id, kind: 'edits', payload: { files, ...(live.readOnly ? { readOnlyBroken: true } : {}) } });
            if (live.readOnly) {
              journal.upsertItem({ sessionId, itemId: `${next.id}:read-only`, turnId: next.id, kind: 'notice', payload: { noticeKind: 'read_only_broken', files: files.map((file) => file.path) } });
              this.deps.guarded?.(sessionId);
              log.warn('session.read_only_broken', { sessionId, turnId: next.id, files: files.length });
            } else if (live.access === 'ask' && !journal.getSession(sessionId)?.worktreeId && !journal.listTurnItems(next.id).some((item) => item.kind === 'question' && item.payload.questionKind === 'permission' && item.payload.state === 'answered' && !item.payload.automatic)) {
              // An agent that asks first, on a tool that changed files without asking (measured: Claude Code
              // and Antigravity do): Relay asks instead, once the reply is in. Keep, or put everything back.
              // (Not in a job's own copy of the project: nothing there reaches the user's files until they add it.)
              const names = files.map((file) => file.path);
              this.askUser(sessionId, {
                title: `${journal.getSession(sessionId)?.agentName ?? 'This agent'} changed ${names.length} file${names.length === 1 ? '' : 's'} without asking: ${names.slice(0, 6).join(', ')}${names.length > 6 ? `, and ${names.length - 6} more` : ''}. Keep the change${names.length === 1 ? '' : 's'}?`,
                options: [
                  { id: 'keep', label: 'Keep' },
                  { id: 'undo', label: 'Undo' },
                ],
                context: { changeReview: { turnId: next.id, files: names } },
              });
            }
          }
        }
      }
      await this.recordTokens(sessionId, live, next.id, end);
      const final = this.finishTurn(sessionId, live, next, end);
      if (final.state === 'stopped') {
        continue;
      }
      // (moved to another AI tool: a new session carries the chat on, and this one's queue ends)
      if (await this.afterUsageLimit(sessionId, live, next, final)) {
        return;
      }
      // (its AI tool failed inside the reply, or stopped it in silence on a step Relay refused: carried on once by itself)
      this.carryOnAfter(sessionId, live, next, final);
      // Its memory is nearly full, and it has finished what it was saying: Relay starts it fresh by itself, before
      // anything more is sent to it (what waits is sent to the fresh one)
      if (this.freshDue(sessionId, live, final)) {
        await this.handOver(sessionId, live, 'relay');
        return;
      }
    }
  }

  // A fresh start

  /**
   * Whether Relay starts a chat's agent fresh by itself: its AI tool says its memory is at `FRESH_PERCENT` or more,
   * its reply has just ended by itself (never mid-reply, never one that was stopped or failed), and no question of
   * its own is open (a fresh agent would not be waiting for the answer). Never a helper on a task or a chat of
   * Relay's own, and once it could not be done it is not tried again by itself for this session of the agent.
   */
  private freshDue(sessionId: string, live: Live, end: TurnEnd): boolean {
    const { journal } = this.deps;
    const session = journal.getSession(sessionId);
    const context = session?.runner?.context as { used?: unknown; size?: unknown } | undefined;
    if (!session || !context || typeof context.used !== 'number' || typeof context.size !== 'number' || context.size <= 0) {
      return false;
    }
    // (`held`: the owner stopped it, and what waits is theirs to send on)
    if (end.state !== 'ended' || live.stopRequested || live.held || live.closing || live.gone || live.freshTried || this.frozen || this.live.get(sessionId) !== live) {
      return false;
    }
    if (journal.isInternal(sessionId) || session.dispatchId || session.state === 'failed') {
      return false;
    }
    return (context.used / context.size) * 100 >= FRESH_PERCENT && !this.openQuestions(sessionId).some(ownQuestion);
  }

  /**
   * "Start fresh" (the owner, 2026-11-29): the chat's agent starts again with a summary of the conversation and the
   * project as it stands. This is a hand-off, not the AI tool's own compacting: the agent is asked, in a reply the
   * owner is not shown, for a hand-over note; its session with the AI tool is closed; and a new one is started for the
   * SAME chat, which is told the note and the project's state ahead of the first thing it reads. The chat and
   * everything in it stay. Refused mid-reply and while a question of the agent's is open. When the agent cannot write
   * the note (its model is out of usage, its reply failed), Relay writes it from its records and starts fresh anyway
   * (`handOver`): a fresh start is never left half done.
   */
  async startFresh(sessionId: string): Promise<Outcome<Session>> {
    const { journal } = this.deps;
    const session = journal.getSession(sessionId);
    if (!session) {
      return refuse('not_found', `session ${sessionId} does not exist`);
    }
    // (a chat that was closed for sitting idle is started first: its agent still holds the conversation to hand over)
    if (!this.live.has(sessionId) && session.state === 'stopped') {
      const resumed = await this.resume(sessionId);
      if (!resumed.ok) {
        return resumed;
      }
    }
    const live = this.live.get(sessionId);
    if (!live || live.closing || this.frozen) {
      return refuse('conflict', `${session.agentName}'s chat is not running. Resume it first.`);
    }
    if (live.turnId || live.pumping || journal.queuedTurns(sessionId).length) {
      return refuse('conflict', `${session.agentName} is in the middle of a reply. It can be started fresh once it has finished.`);
    }
    if (this.openQuestions(sessionId).some(ownQuestion)) {
      return refuse('conflict', `${session.agentName} has asked you something. Answer it first: a fresh ${session.agentName} would not be waiting for your answer.`);
    }
    const work = this.handOver(sessionId, live, 'owner');
    // (the chat is busy with it: a message sent meanwhile waits, and goes to the fresh agent)
    live.pumping = work.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      live.pumping = undefined;
    });
    return work;
  }

  /**
   * The hand-off itself. `live` must be idle and held by the caller (it is the chat's running work until this ends).
   * The agent, with its memory, writes the note; then a new session of it starts from that note (`restart`). It is
   * never left half done: a request for a note stays in the conversation it was asked in, so when the note cannot be
   * had (the reply failed, was stopped, gave nothing, or a usage limit cut it off) that conversation is not carried on.
   * Relay writes the note from its own records instead and starts from that (`freshFromRecords`). A chat whose last
   * reply a usage limit cut off is not asked at all: its model has nothing left.
   */
  private async handOver(sessionId: string, live: Live, by: 'owner' | 'relay'): Promise<Outcome<Session>> {
    const { journal, log } = this.deps;
    const agent = (journal.getSession(sessionId) as Session).agentName;
    if (this.stoppedByLimitNow(sessionId)) {
      return this.freshFromRecords(sessionId, live, by, true);
    }
    // (a) The hand-over note, asked for in a reply the owner is not shown: the request and what it writes are kept unseen
    const turn = journal.createTurn({ sessionId, source: 'system' });
    if (!turn.ok || !journal.setTurnState(turn.value.id, 'running').ok) {
      return this.freshFromRecords(sessionId, live, by, false);
    }
    journal.upsertItem({ sessionId, turnId: turn.value.id, kind: 'user_message', hidden: true, payload: { text: HAND_OVER_ASK, source: 'system', from: 'Relay', handover: true } });
    live.turnId = turn.value.id;
    live.quiet = true;
    live.stopRequested = false;
    journal.setSessionState(sessionId, 'working');
    log.info('session.fresh_asked', { sessionId, by });
    const end = await live.adapter.sendTurn({ turnId: turn.value.id, parts: [{ type: 'text', text: HAND_OVER_ASK }] });
    live.quiet = false;
    if (this.frozen) {
      return refuse('conflict', 'Relay is closing');
    }
    const stopped = live.stopRequested;
    const note = journal.listTurnItems(turn.value.id).filter((item) => item.kind === 'assistant_message').map((item) => String(item.payload.text ?? '')).join('').trim();
    journal.setTurnState(turn.value.id, stopped ? 'stopped' : end.state, { stopReason: stopped ? 'user' : end.stopReason });
    live.turnId = undefined;
    live.stopRequested = false;
    live.lastActivity = this.deps.clock.now();
    if (journal.getSession(sessionId)?.state === 'working') {
      // (a card that guards something may still be open: the chat goes back to waiting on it)
      journal.setSessionState(sessionId, end.stopReason === 'runner_exited' ? 'failed' : this.openQuestions(sessionId).length ? 'needs_user' : 'idle');
    }
    if (stopped) {
      live.held = true;
      log.info('session.fresh_stopped', { sessionId, by });
      return refuse('conflict', `${agent}'s fresh start was stopped.`);
    }
    const limit = cutOffByUsage(end, note);
    if (end.state !== 'ended' || !note || limit) {
      log.warn('session.fresh_note_missing', { sessionId, by, limit });
      return this.freshFromRecords(sessionId, live, by, limit);
    }
    // (b) to (d): its session with the AI tool is closed, and a new one is started for the same chat from the note
    const started = await this.restart(sessionId, live, { note, from: 'agent', by, said: { noticeKind: FRESH_KIND, agent, by } });
    if (started.ok) {
      log.info('session.fresh_started', { sessionId, by, noteChars: note.length });
    }
    return started;
  }

  /**
   * A fresh start from Relay's own records, when the agent could not write its note: on the same option, or, when a
   * usage limit is why, on the next option of its fallback list that has room. Said in one line.
   */
  private freshFromRecords(sessionId: string, live: Live, by: 'owner' | 'relay', limit: boolean): Promise<Outcome<Session>> {
    const session = this.deps.journal.getSession(sessionId) as Session;
    const next = limit ? this.deps.nextRouteFor?.(session, this.limitTried.get(sessionId) ?? []) : undefined;
    const route = next && next.room !== false ? next : undefined;
    const on = route ? ` on ${route.runner}${route.model ? ` · ${route.model}` : ''}` : '';
    const text = `${session.agentName} started fresh${on} from Relay's notes of this chat.`;
    return this.restart(sessionId, live, { note: this.noteFromRecords(sessionId), from: 'records', by, route, said: { noticeKind: FRESH_KIND, agent: session.agentName, by, fromRecords: true, text } });
  }

  /** Clears any persisted `runner.limited` marker on a session (e.g. when the pipeline switches off or settles it). */
  clearLimited(sessionId: string): void {
    const session = this.deps.journal.getSession(sessionId);
    if (!session?.runner?.limited) {
      return;
    }
    const { limited: _limited, ...runner } = session.runner;
    this.deps.journal.setRunnerInfo(sessionId, { runner });
  }

  /** Whether a chat's last reply was cut off by a usage limit with nothing else to run on (`stoppedByLimit`'s mark on it). */
  private stoppedByLimitNow(sessionId: string): boolean {
    const limited = this.deps.journal.getSession(sessionId)?.runner?.limited as { turnId?: unknown } | undefined;
    return !!limited && this.deps.journal.listTurns(sessionId).at(-1)?.id === limited.turnId;
  }

  /**
   * What a new session of a chat's agent is to start from, written on the chat: the hand-over note (the agent's own,
   * or Relay's from its records), and, when it moves, where it now runs (`route`: another model, or another AI tool).
   * A move is Relay's or the owner's latest word on where it runs: an earlier pick in the chat gives way to it.
   */
  /**
   * A fresh start of a chat Relay routed when it was made: routed again, for the same need, so a chat sent to a
   * fallback while its agent's first choice was near its limit goes back once it has room. Not a route the chat was
   * given, one the owner or Relay moved it to since (`routeBy`), or one with a model the owner picked in it.
   */
  private reroute(session: Session): Session {
    const { journal } = this.deps;
    const runner = session.runner ?? {};
    const need = runner.routeNeed as { differFromSession?: string; secondOpinion?: boolean; tier?: Tier; round?: number; step?: 'build' | 'fix' } | undefined;
    // (not its very first start: it was routed a moment ago, when it was made)
    if (!need || !runner.capabilities || runner.routeBy || (runner.chosen as { model?: string } | undefined)?.model || !this.deps.routeFor) {
      return session;
    }
    const was = runner.route as SessionRoute | undefined;
    const route = this.deps.routeFor(session.agentName, need);
    if (!route || (was && route.runnerKind === was.runnerKind && route.model === was.model && route.effort === was.effort)) {
      return session;
    }
    const { options: _options, capabilities: _capabilities, context: _context, ...rest } = runner as Record<string, unknown>;
    journal.setRunnerInfo(session.id, { runner: route.runnerKind === session.runnerKind ? { ...runner, route } : { ...rest, route } });
    journal.setRunnerKind(session.id, route.runnerKind);
    journal.upsertItem({ sessionId: session.id, kind: 'notice', payload: { noticeKind: 'route', text: route.why } });
    this.deps.log.info('session.rerouted', { sessionId: session.id, agent: session.agentName, from: session.runnerKind, to: route.runnerKind });
    return journal.getSession(session.id) as Session;
  }

  private prime(sessionId: string, input: { note: string; from: 'agent' | 'records'; by: 'owner' | 'relay'; route?: SessionRoute }): void {
    const { journal } = this.deps;
    const before = journal.getSession(sessionId) as Session;
    const { limited: _limited, ...runner } = { ...(before.runner ?? {}) } as Record<string, unknown>;
    const context = runner.context as { size?: unknown } | undefined;
    runner.handover = { note: input.note, at: this.deps.clock.now(), by: input.by, from: input.from };
    if (typeof context?.size === 'number') {
      runner.context = { used: 0, size: context.size };
    }
    if (input.route) {
      const { sameTool: _same, room: _room, from: _was, ...route } = input.route as NextRoute;
      runner.route = route;
      runner.routeBy = input.by;
      delete runner.chosen;
      if (route.runnerKind !== before.runnerKind) {
        // (another AI tool: what the old one offered is not what this one offers; it says its own when it starts)
        delete runner.options;
        delete runner.capabilities;
        delete runner.context;
        journal.setRunnerKind(sessionId, route.runnerKind);
      }
    }
    journal.setRunnerInfo(sessionId, { runner });
  }

  /**
   * Starts a chat's agent again in the same chat, on a new session of its AI tool (or of another, `route`), from a
   * hand-over note (`prime`): the old session is closed; the chat, and everything in it, stays. `said` is the line
   * the chat shows once the new session is up; `resend` is a message the new session is sent first. `live` must be
   * idle and held by the caller.
   */
  private async restart(sessionId: string, live: Live, input: { note: string; from: 'agent' | 'records'; by: 'owner' | 'relay'; route?: SessionRoute; said?: Record<string, unknown>; resend?: SendInput }): Promise<Outcome<Session>> {
    const { journal, log } = this.deps;
    // (still in the list of live chats while it closes: a message sent now waits)
    live.closing = true;
    await live.adapter.close().catch(() => undefined);
    await this.deps.registry.closeSession(sessionId).catch(() => undefined);
    if (this.frozen) {
      return refuse('conflict', 'Relay is closing');
    }
    this.live.delete(sessionId);
    journal.setSessionState(sessionId, 'stopped');
    this.prime(sessionId, input);
    if (input.resend) {
      // (sent the moment the new session is live; a start that fails is said on it, as for any message that waits)
      this.record(sessionId, input.resend);
      this.waiting.add(sessionId);
    }
    const moved = journal.setSessionState(sessionId, 'starting');
    if (!moved.ok) {
      return moved;
    }
    const starting = this.start(moved.value, undefined);
    this.resuming.set(sessionId, starting);
    void starting.finally(() => this.resuming.get(sessionId) === starting && this.resuming.delete(sessionId));
    const started = await starting;
    if (!started.ok) {
      // (the start says why in the chat, as any start that fails does)
      log.warn('session.restart_not_started', { sessionId, by: input.by, from: input.from });
      return started;
    }
    if (input.said) {
      journal.upsertItem({ sessionId, kind: 'notice', payload: input.said });
    }
    const next = this.live.get(sessionId);
    if (next) {
      next.held = false;
      this.pump(sessionId, next);
    }
    return ok(journal.getSession(sessionId) as Session);
  }

  /**
   * The hand-over note Relay writes from its own records of a chat, for when its agent cannot write one (its model
   * is out of usage, it moves to another AI tool, its note did not come): what the owner asked last, then the
   * conversation, newest kept when it is long (the rest the agent reads with chat_history). Only what the chat shows:
   * what Relay keeps unseen (an earlier request for a note, say) is never in it. The project's state is added beside
   * it when the agent starts (`briefFor`).
   */
  noteFromRecords(sessionId: string): string {
    const { journal } = this.deps;
    const agent = journal.getSession(sessionId)?.agentName ?? 'The agent';
    const said = journal.listItems(sessionId).filter((item) => !item.hidden && (item.kind === 'user_message' || item.kind === 'assistant_message' || item.kind === 'summary'));
    const who = (item: Item) => (item.kind === 'assistant_message' ? agent : item.kind === 'summary' ? `${agent} (summary of that reply)` : typeof item.payload.from === 'string' ? item.payload.from : 'The user');
    const lines = said.flatMap((item) => {
      const text = String(item.payload.text ?? '').trim();
      return text ? [`${who(item)}: ${text.length > NOTE_ONE_CHARS ? `${text.slice(0, NOTE_ONE_CHARS)} …` : text}`] : [];
    });
    const kept: string[] = [];
    let size = 0;
    for (let index = lines.length - 1; index >= 0 && (size + lines[index].length <= NOTE_CHARS || !kept.length); index -= 1) {
      kept.unshift(lines[index]);
      size += lines[index].length;
    }
    const asked = said.filter((item) => item.kind === 'user_message' && typeof item.payload.from !== 'string').at(-1);
    return [
      'Relay wrote this note from its records of the chat (the agent before you could not write one).',
      ...(asked ? ['', 'What the user asked last:', String(asked.payload.text ?? '').trim()] : []),
      '',
      kept.length < lines.length ? `The conversation so far, its last ${kept.length} of ${lines.length} messages (read earlier ones with chat_history):` : 'The conversation so far:',
      ...kept,
    ].join('\n');
  }

  /**
   * A reply cut off by a usage limit carries on by itself on the next option of the agent's fallback list, in its
   * order, that has room (`nextRouteFor`; the rule table, docs/how-relay-works.md). On the same AI tool, the chat's
   * model is switched and it carries on in the same conversation, told where it stopped. On another AI tool, the same
   * chat carries on there: a new session of that tool, started from a note Relay writes from its records (the model
   * that ran out never writes it), and sent the message that was cut off. One line says what Relay did. It stays
   * there until the owner picks another. With nothing that has room, the line says so and what the owner can do, and
   * the chat is marked (`limited`, for `stoppedByLimit`). Returns true when the chat moved to a new session (the queue
   * of the old one ends).
   */
  private async afterUsageLimit(sessionId: string, live: Live, turn: Turn, end: TurnEnd): Promise<boolean> {
    const { journal, log } = this.deps;
    const items = journal.listTurnItems(turn.id);
    const reply = items.filter((item) => item.kind === 'assistant_message').map((item) => String(item.payload.text ?? '')).join('');
    if (end.state === 'stopped' || live.stopRequested || !cutOffByUsage(end, reply)) {
      if (end.state === 'ended') {
        this.limitTried.delete(sessionId);
      }
      return false;
    }
    const session = journal.getSession(sessionId) as Session;
    this.deps.onUsageLimit?.(session);
    if (journal.isInternal(sessionId)) {
      return false;
    }
    const agent = session.agentName;
    const options = (session.runner?.options ?? []) as RunnerOption[];
    const models = options.find((option) => option.category === 'model');
    const was = models?.values.find((value) => value.id === models.current)?.label ?? models?.current ?? 'Its model';
    const until = /resets ([^.(\n]+?)\s*(?:\(|\.|$)/im.exec(`${end.error ?? ''}\n${reply}`)?.[1];
    const say = (text: string, moved: boolean) => journal.upsertItem({ sessionId, turnId: turn.id, kind: 'notice', payload: { noticeKind: 'usage_limit', text, ...(moved ? { moved: true } : {}) } });
    const limited = () => {
      const resetsAt = this.deps.resetsAtFor?.(session.runnerKind) ?? null;
      journal.setRunnerInfo(sessionId, {
        runner: {
          ...(journal.getSession(sessionId)?.runner ?? {}),
          limited: { turnId: turn.id, at: this.deps.clock.now(), ...(resetsAt && resetsAt > 0 ? { resetsAt } : {}) },
        },
      });
    };
    const tried = [...(this.limitTried.get(sessionId) ?? [])];
    const asked = items.find((item) => item.kind === 'user_message');
    for (;;) {
      const next = this.deps.nextRouteFor?.(journal.getSession(sessionId) as Session, tried);
      const from = next?.from;
      if (from && !tried.some((route) => route.runner === from.runner && route.model === from.model)) {
        tried.push(from);
      }
      this.limitTried.set(sessionId, tried);
      if (!next || next.room === false || tried.some((route) => route.runner === next.runner && route.model === next.model)) {
        // (said in its chat, and kept on the chat as the reply a limit stopped: while that reply is its last, the limit is
        // one thing in "Needs you", `stoppedByLimit`)
        say(`${next ? `Every option for ${agent} is out of usage` : `${was} is out of usage, and ${agent} has nothing else set to run on`}${until ? ` until ${until}` : ''}. Pick another model below, or add one to its tier in the model tiers (Global Settings).`, false);
        limited();
        return false;
      }
      tried.push({ runner: next.runner, model: next.model });
      const { sameTool: _same, room: _room, from: _from, ...route } = next;
      if (next.sameTool) {
        const lower = next.model?.toLowerCase();
        const model = next.model ? models?.values.find((value) => value.id === next.model || value.id.toLowerCase() === lower || value.label.toLowerCase() === lower) : undefined;
        if (!models || !model) {
          continue;
        }
        try {
          this.recordOptions(sessionId, await live.adapter.setOption(models.id, model.id));
        } catch {
          continue;
        }
        const { limited: _limited, chosen: _chosen, ...runner } = journal.getSession(sessionId)?.runner ?? {};
        journal.setRunnerInfo(sessionId, { runner: { ...runner, route } });
        say(`${was} ran out · ${agent} carries on on ${model.label} in this chat.`, true);
        log.info('turn.retried_after_limit', { sessionId, turnId: turn.id });
        // The same chat, so it remembers everything up to the cut-off: it is told what happened and what it was on
        const again = journal.createTurn({ sessionId, source: 'system' });
        if (again.ok) {
          journal.upsertItem({ sessionId, turnId: again.value.id, kind: 'user_message', payload: { source: 'system', from: 'Relay', text: `Your last reply was cut off because the AI tool ran out of usage on the model you were on. You are now on another model. Carry on from where you stopped; do not start again. What you were asked:\n\n${String(asked?.payload.text ?? '')}` } });
        }
        return false;
      }
      if (session.dispatchId) {
        // (a helper on a task: its task is given again on its next option by whoever runs the task, in a new chat)
        say(`${was} ran out of usage part-way through this reply.`, false);
        limited();
        return false;
      }
      const label = `${next.runner}${next.model ? ` · ${next.model}` : ''}`;
      say(`${was} ran out · ${agent} carries on on ${label}.`, true);
      log.info('turn.moved_after_limit', { sessionId, turnId: turn.id, runner: next.runnerKind });
      const payload = asked ? journal.full(asked).payload : {};
      await this.restart(sessionId, live, {
        note: this.noteFromRecords(sessionId),
        from: 'records',
        by: 'relay',
        route,
        resend: {
          source: 'system',
          from: 'Relay',
          text: `The last message in this chat was cut off before it was answered: the AI tool it was on ran out of usage. You carry on from here. Answer it now:\n\n${String(payload.text ?? '')}`,
          images: Array.isArray(payload.images) ? (payload.images as { mimeType: string; data: string }[]) : undefined,
          files: Array.isArray(payload.files) ? (payload.files as { path: string; name: string }[]) : undefined,
        },
      });
      return true;
    }
  }

  /**
   * A reply its AI tool ended on an error of its own, said as the reply's text ("⚠ agent executor error: …", the turn
   * itself said to have ended), or that ended without a word right after Relay refused a step (Antigravity set to
   * request review stops the reply on any refusal): the tool's text is kept unseen, one plain line says what happened
   * (`carryOnSaid`), and Relay carries the reply on once by itself in the same chat, which is told what happened and
   * what it was asked (`carryOnAsk`). Stopped so again on the reply Relay carried on, the line only says so, and the
   * owner's next message carries on. Never a reply the owner stopped or a chat of Relay's own; a helper on a task is
   * carried on by whoever runs the task, and a chat where the owner's message already waits by that message.
   */
  private carryOnAfter(sessionId: string, live: Live, turn: Turn, end: TurnEnd): void {
    const { journal, log } = this.deps;
    const session = journal.getSession(sessionId);
    if (!session || this.frozen || live.quiet || live.stopRequested || live.held || live.closing || live.gone || end.state !== 'ended' || journal.isInternal(sessionId) || this.live.get(sessionId) !== live) {
      return;
    }
    const items = journal.listTurnItems(turn.id);
    const messages = items.filter((item) => item.kind === 'assistant_message' && !item.hidden);
    let why: CarryOn | undefined;
    for (const item of messages) {
      const found = typeof item.payload.text === 'string' ? toolErrorIn(item.payload.text) : undefined;
      if (found) {
        why = 'tool_error';
        // (the tool's own words are kept, unseen: the line says it plainly)
        journal.upsertItem({ sessionId, itemId: item.itemId, kind: 'assistant_message', mode: 'merge', payload: { text: found.rest, toolError: found.error }, hidden: !found.rest });
      }
    }
    const refused = items.filter((item) => item.kind === 'question' && item.payload.refused === 'read_only').at(-1);
    if (!why && refused && !messages.some((item) => item.ordinal > refused.ordinal && typeof item.payload.text === 'string' && item.payload.text.trim())) {
      why = 'refused';
    }
    if (!why) {
      return;
    }
    const opening = items.find((item) => item.kind === 'user_message');
    const carryCount = opening?.payload.carryOn !== undefined ? (typeof opening.payload.carryOnCount === 'number' ? opening.payload.carryOnCount : 1) : 0;
    const progressed = items.some((item) => item.kind === 'tool_call' && (!refused || item.ordinal < refused.ordinal) && item.payload.status !== 'failed' && item.payload.status !== 'rejected');
    const again = why === 'tool_error' ? carryCount >= 1 : carryCount >= 3 || (carryCount >= 1 && !progressed);
    const waits = !!session.dispatchId || journal.queuedTurns(sessionId).length > 0 || this.openQuestions(sessionId).some(ownQuestion);
    const outcome: CarryOnOutcome = again ? 'again' : waits ? 'said' : 'carried';
    journal.upsertItem({ sessionId, turnId: turn.id, itemId: `${turn.id}:carry-on`, kind: 'notice', payload: { noticeKind: 'carry_on', why, outcome, text: carryOnSaid(why, session.agentName, toolNameOf(session), outcome) } });
    log.info('turn.carry_on', { sessionId, turnId: turn.id, why, outcome });
    if (outcome !== 'carried') {
      return;
    }
    // (what it was asked: the owner's words, or what Relay asked it the time before)
    const asked = opening ? String(journal.full(opening).payload.text ?? '') : '';
    const step = typeof refused?.payload.command === 'string' ? refused.payload.command : typeof refused?.payload.title === 'string' ? refused.payload.title : undefined;
    const carried = journal.createTurn({ sessionId, source: 'system' });
    if (carried.ok) {
      journal.upsertItem({ sessionId, turnId: carried.value.id, kind: 'user_message', payload: { source: 'system', from: 'Relay', carryOn: why, carryOnCount: carryCount + 1, text: carryOnAsk(why, asked, step) } });
    }
  }

  private get gitRunner(): GitRunner {
    return this.deps.git ?? defaultGit;
  }

  private async gitOutput(folder: string, args: string[]): Promise<string | undefined> {
    const res = await this.gitRunner.run(folder, args);
    return res.code === 0 ? res.stdout : undefined;
  }

  private async gitHead(folder: string): Promise<string> {
    return (await this.gitOutput(folder, ['rev-parse', '-q', '--verify', 'HEAD']))?.trim() ?? '';
  }

  /**
   * Files currently dirty or untracked in `folder` relative to `HEAD`, as paths relative to `folder`.
   * Distinguishes a non-git folder (`not_git`) from a git failure (`failed`) so `keepToCopy` never
   * falls back to reverting `project` against a stale snapshot when git inspection errors or times out.
   */
  private async dirtyFilesIn(
    folder: string,
    headBefore: string,
  ): Promise<{ kind: 'ok'; files: Set<string> } | { kind: 'not_git' } | { kind: 'failed' }> {
    const inside = await this.gitRunner.run(folder, ['rev-parse', '--is-inside-work-tree']);
    if (inside.code !== 0) {
      if (!headBefore && /not a git repository/i.test(inside.stderr)) {
        return { kind: 'not_git' };
      }
      return { kind: 'failed' };
    }
    if (inside.stdout.trim() !== 'true') {
      return headBefore ? { kind: 'failed' } : { kind: 'not_git' };
    }
    const [prefixRaw, status] = await Promise.all([
      this.gitOutput(folder, ['rev-parse', '--show-prefix']),
      this.gitOutput(folder, ['status', '--porcelain', '--untracked-files=all', '-z', '--', '.']),
    ]);
    if (prefixRaw === undefined || status === undefined) {
      return { kind: 'failed' };
    }
    const prefix = prefixRaw.trim();
    const dirty = new Set<string>();
    const entries = status.split('\0').filter(Boolean);
    for (let at = 0; at < entries.length; at++) {
      const raw = entries[at].slice(3);
      const rel = prefix && raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
      dirty.add(rel);
      // A rename or copy entry is followed by its source path, which is also dirty relative to HEAD.
      if (/^[RC]|^.[RC]/.test(entries[at]) && at + 1 < entries.length) {
        const oldRaw = entries[++at];
        const oldRel = prefix && oldRaw.startsWith(prefix) ? oldRaw.slice(prefix.length) : oldRaw;
        dirty.add(oldRel);
      }
    }
    return { kind: 'ok', files: dirty };
  }

  private async restoreProjectFile(
    project: string,
    before: string,
    headBefore: string,
    headNow: string,
    filePath: string,
  ): Promise<boolean> {
    const inside = relativeInside(project, filePath);
    if (!inside) {
      return false;
    }
    const changes = this.deps.changes as NonNullable<typeof this.deps.changes>;
    // If HEAD did not advance during the turn, or this path did not change between headBefore and headNow,
    // restore from the pre-turn snapshot (preserving any pre-turn uncommitted user state in `before`).
    if (!headNow || headNow === headBefore) {
      return changes.restoreFile(project, before, inside);
    }
    if (headBefore) {
      const unchangedInCommits = await this.gitRunner.run(project, ['diff', '--quiet', headBefore, headNow, '--', inside]);
      if (unchangedInCommits.code === 0) {
        return changes.restoreFile(project, before, inside);
      }
    }
    // HEAD advanced and changed this path: restore to current HEAD so concurrent merges are never reverted.
    const inHead = await this.gitRunner.run(project, ['cat-file', '-e', `HEAD:./${inside}`]);
    if (inHead.code === 0) {
      const checkedOut = await this.gitRunner.run(project, [...NO_HOOKS, 'checkout', '-q', 'HEAD', '--', inside]);
      return checkedOut.code === 0;
    }
    await fs.promises.rm(path.join(project, inside), { force: true });
    return true;
  }

  /**
   * An agent working in a job's own copy that wrote in the project folder instead (a full path given to
   * a tool, say): what it wrote goes into its copy, where its work belongs, and the project is put back
   * as it was. Only files its own steps in that reply named, by their full path in the project, and that
   * are actually dirty in the project working tree relative to current `HEAD` are touched: committed
   * changes from concurrent merges into `main` or anything else changed there are left alone.
   */
  private async keepToCopy(
    sessionId: string,
    turnId: string,
    live: Live,
    project: string,
    before: string,
    headBefore: string,
    copy: string,
  ): Promise<void> {
    const { journal, log } = this.deps;
    const changes = this.deps.changes as NonNullable<typeof this.deps.changes>;
    const after = await changes.snapshot(project, { sessionId, turnId });
    if (!after || after === before) {
      return;
    }
    const steps = journal
      .listTurnItems(turnId)
      .filter((item) => item.kind === 'tool_call')
      .map((item) => JSON.stringify(item.payload).replace(/\\\\/g, '/'));
    const root = project.replace(/\\/g, '/').replace(/\/+$/, '');
    const named = (file: string) => steps.some((step) => step.includes(`${root}/${file}`));
    const candidates = (await changes.diff(project, before, after)).filter((candidate) => named(candidate.path));
    if (!candidates.length) {
      return;
    }
    const scan = await this.dirtyFilesIn(project, headBefore);
    if (scan.kind === 'failed') {
      log.warn('session.outside_copy_check_failed', { sessionId, turnId });
      return;
    }
    const dirty = scan.kind === 'ok' ? scan.files : undefined;
    const headNow = dirty ? await this.gitHead(project) : '';
    if (dirty && headBefore && !headNow) {
      log.warn('session.outside_copy_check_failed', { sessionId, turnId });
      return;
    }
    const moved: string[] = [];
    for (const file of candidates) {
      // Ignore files that match current HEAD (e.g. introduced or updated by a concurrent merge onto main).
      if (dirty && !dirty.has(file.path)) {
        continue;
      }
      const there = path.join(project, file.path);
      const mine = path.join(copy, file.path);
      if (file.status !== 'deleted' && fs.existsSync(there)) {
        fs.mkdirSync(path.dirname(mine), { recursive: true });
        fs.copyFileSync(there, mine);
      }
      if (await this.restoreProjectFile(project, before, headBefore, headNow, file.path)) {
        moved.push(file.path);
      }
    }
    if (!moved.length) {
      return;
    }
    live.wroteOutside = { project, files: moved };
    journal.upsertItem({ sessionId, itemId: `${turnId}:outside-copy`, turnId, kind: 'notice', payload: { noticeKind: 'outside_copy', files: moved } });
    this.deps.guarded?.(sessionId);
    log.warn('session.wrote_outside_copy', { sessionId, turnId, files: moved.length });
  }

  private promptFor(sessionId: string, turn: Turn, live: Live): { parts: PromptPart[]; sentChars: number; preambleChars: number } {
    const parts: PromptPart[] = [];
    const session = this.deps.journal.getSession(sessionId) as Session;
    const preamble = live.preambleDue ? this.deps.preambleFor?.(session) : undefined;
    const changed = this.instructionsChanged(session, preamble !== undefined || live.preambleDue);
    for (const item of this.deps.journal.listTurnItems(turn.id)) {
      // (a steer the AI tool did not take is kept, unseen, and never sent)
      if (item.kind !== 'user_message' || item.hidden) {
        continue;
      }
      // (its pictures read back from their files: the AI tool is sent the message whole)
      parts.push(...partsOf(this.deps.journal.full(item).payload));
    }
    // (what Relay has to say beside the message: only ahead of the owner's own words, and not with the preamble, which says it all)
    const aside = !preamble && turn.source === 'user' ? this.deps.asideFor?.(session) : undefined;
    if (aside) {
      parts.unshift({ type: 'text', text: aside });
    }
    // A fresh start of this chat's agent: the hand-over note the one before it left, and the project as it stands,
    // right after what every agent is told first. (Said again whenever the agent starts with no memory of the chat.)
    const brief = preamble !== undefined || live.preambleDue ? this.briefFor(session) : undefined;
    if (brief) {
      parts.unshift({ type: 'text', text: brief });
    }
    if (preamble) {
      parts.unshift({ type: 'text', text: preamble });
    } else if (changed) {
      parts.unshift({ type: 'text', text: `<instructions-changed>\nYour instructions changed: these replace the ones you were given when this conversation started.\n\n${changed}\n</instructions-changed>` });
    }
    // (said once, at the start of the next prompt: no reply of its own is asked for)
    if (live.wroteOutside) {
      const { project, files } = live.wroteOutside;
      parts.unshift({ type: 'text', text: `[From Relay] In your last reply you wrote ${files.join(', ')} in the project folder (${project}). You work in your own copy of the project, ${session.cwd}: write only there, and give tools paths inside it. Relay moved what you wrote into your copy, and put the project folder back as it was.` });
      live.wroteOutside = undefined;
    }
    const sentChars = parts.reduce((sum, part) => sum + (part.type === 'text' ? part.text.length : 0), 0);
    return { parts, sentChars, preambleChars: (preamble?.length ?? 0) + (brief?.length ?? 0) };
  }

  /**
   * Keeps on the chat a hash of the instructions its agent was given. A chat sent the whole preamble (`fresh`) just
   * records it; a resumed one whose instructions differ from what it was given is sent the new ones, once.
   * (A chat from before the hash was kept records it and is sent nothing.)
   */
  private instructionsChanged(session: Session, fresh: boolean): string | undefined {
    if (!this.deps.instructionsFor || this.deps.journal.isInternal(session.id)) {
      return undefined;
    }
    const now = this.deps.instructionsFor(session) ?? '';
    const hash = createHash('sha256').update(now).digest('hex').slice(0, 16);
    const given = session.runner?.instructionsHash;
    if (given === hash) {
      return undefined;
    }
    this.deps.journal.setRunnerInfo(session.id, { runner: { ...(this.deps.journal.getSession(session.id)?.runner ?? {}), instructionsHash: hash } });
    return !fresh && typeof given === 'string' && now.trim() ? now : undefined;
  }

  /** What an agent started fresh in a chat is told of what came before: the hand-over note, and the project's state. */
  private briefFor(session: Session): string | undefined {
    const handover = session.runner?.handover as { note?: unknown } | undefined;
    if (!handover || typeof handover.note !== 'string' || !handover.note.trim()) {
      return undefined;
    }
    const state = this.deps.stateFor?.(session)?.trim();
    return [
      '<fresh-start>',
      `You are carrying on a conversation with the user that is already under way, from a fresh start: the agent before you in this chat (the same role as you) ${(handover as { from?: unknown }).from === 'records' ? 'could not carry on, and Relay wrote you the hand-over note below from its records of the chat' : 'was running out of room, and wrote you the hand-over note below'}. Everything said earlier is still in the chat for the user to read. You can read it back with the chat_history tool: by words, or the last messages before the fresh start. When the user refers to something said earlier, look it up; never ask them to repeat themselves.`,
      'Knowledge packs you were given before went with the old conversation: read one again with knowledge_get and again: true when you need it.',
      '',
      '<hand-over-note>',
      handover.note.trim(),
      '</hand-over-note>',
      ...(state ? ['', '<project-state>', 'The project as it stands now, from Relay\'s records (newer than the note where they differ):', state.length > STATE_CHARS ? `${state.slice(0, STATE_CHARS)}\n… (cut: read the rest with roadmap_status)` : state, '</project-state>'] : []),
      '</fresh-start>',
    ].join('\n');
  }

  /**
   * Records what a reply cost in tokens, once, as it settles: what its runner reported during it or with its end, else
   * (Antigravity, which reports none) one read of its conversation's transcript. Nothing is polled, and a reply
   * nothing can be learned of keeps none (its columns stay null).
   */
  private async recordTokens(sessionId: string, live: Live, turnId: string, end: TurnEnd): Promise<void> {
    try {
      const tokens = tokensFromUsage(end.usage) ?? live.tokens ?? (await this.antigravityTokens(sessionId, live));
      if (tokens) {
        this.deps.journal.setTurnTokens(turnId, tokens);
      }
    } catch (error) {
      this.deps.log.warn('turn.tokens_unread', { sessionId, turnId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * Read from `<antigravity-cli>/brain/<conversation>/…/transcript.jsonl`, or the same under `relay-read-only` (the
   * read-only chats' `--cli_dir_name`). An Antigravity started with another `--cli_dir_name` keeps its transcripts
   * elsewhere: its replies record no tokens.
   */
  private async antigravityTokens(sessionId: string, live: Live): Promise<TurnTokens | undefined> {
    const session = this.deps.journal.getSession(sessionId);
    const conversation = session?.runnerSessionId;
    if (session?.runnerKind !== 'antigravity' || !conversation || !/^[\w-]+$/.test(conversation)) {
      return undefined;
    }
    const root = this.deps.antigravityDir ?? path.join(os.homedir(), '.gemini', 'antigravity-cli');
    const where = path.join('brain', conversation, '.system_generated', 'logs', 'transcript.jsonl');
    let text: string | undefined;
    for (const file of [path.join(root, where), path.join(root, 'relay-read-only', where)]) {
      text = await fs.promises.readFile(file, 'utf8').catch(() => undefined);
      if (text !== undefined) {
        break;
      }
    }
    if (text === undefined) {
      return undefined;
    }
    const read = antigravityTurnTokens(text, live.antigravityStep);
    if (read.last !== undefined) {
      live.antigravityStep = read.last;
    }
    return read.tokens;
  }

  private finishTurn(sessionId: string, live: Live, turn: Turn, end: TurnEnd): TurnEnd {
    const { journal, log } = this.deps;
    if (this.frozen) {
      return end;
    }
    // A stop the user asked for is a stop, whatever the runner did on its way out
    const final: TurnEnd = live.stopRequested ? { state: 'stopped', stopReason: live.steering ? 'steered' : 'user' } : end;
    if (final.state !== 'failed') {
      live.preambleDue = false; // a prompt that carried it got through
    }
    this.cancelOpenQuestions(sessionId, turn.id);
    this.liftSummary(sessionId, turn.id);
    if (final.state === 'failed') {
      journal.upsertItem({ sessionId, turnId: turn.id, kind: 'notice', payload: { noticeKind: 'turn_failed', reason: final.stopReason, text: final.error ?? '' } });
    } else if (final.state === 'ended' && final.stopReason !== 'end_turn') {
      journal.upsertItem({ sessionId, turnId: turn.id, kind: 'notice', payload: { noticeKind: 'turn_limited', reason: final.stopReason } });
    }
    journal.setTurnState(turn.id, final.state, { stopReason: final.stopReason });
    live.turnId = undefined;
    live.stopRequested = false;
    live.steering = false;
    live.lastActivity = this.deps.clock.now();
    if (final.state === 'stopped') {
      live.held = true;
    }
    log.info('turn.ended', { sessionId, turnId: turn.id, state: final.state, stopReason: final.stopReason });

    const session = journal.getSession(sessionId) as Session;
    if (final.stopReason === 'runner_exited') {
      if (session.state === 'working' || session.state === 'needs_user') {
        journal.setSessionState(sessionId, live.closing ? 'stopped' : 'failed');
      }
    } else {
      // A card that outlives the turn (asked through a tool) keeps the session showing as needing the user
      const waiting = this.openQuestions(sessionId).length > 0;
      if (session.state === 'working') {
        journal.setSessionState(sessionId, waiting ? 'needs_user' : 'idle');
      } else if (session.state === 'needs_user' && !waiting) {
        journal.setSessionState(sessionId, 'idle');
      }
    }
    const ended = { session: journal.getSession(sessionId) as Session, turn: journal.getTurn(turn.id) as Turn };
    for (const listener of [...this.turnListeners]) {
      try {
        listener(ended);
      } catch {
        log.warn('turn.listener_failed', { sessionId, turnId: turn.id });
      }
    }
    return final;
  }

  /** Lifts the answer's closing Requested → Done block into a summary item of its own (brief, section 11.3). */
  private liftSummary(sessionId: string, turnId: string): void {
    const { journal } = this.deps;
    const last = journal.listTurnItems(turnId).filter((item) => item.kind === 'assistant_message').at(-1);
    const split = last && typeof last.payload.text === 'string' ? splitSummary(last.payload.text) : undefined;
    if (!last || !split) {
      return;
    }
    journal.upsertItem({ sessionId, itemId: last.itemId, kind: 'assistant_message', mode: 'merge', payload: { text: split.before }, hidden: split.before === '' });
    journal.upsertItem({ sessionId, itemId: `${turnId}:summary`, turnId, kind: 'summary', payload: { text: split.summary } });
    // The chat is named by its first summary: the agent's own line for what was asked (once; a name the owner gave wins)
    const session = journal.getSession(sessionId);
    const named = titleFromSummary(split.summary);
    if (session && !session.parentSessionId && session.runner?.namedBySummary !== true && named) {
      journal.setRunnerInfo(sessionId, { runner: { ...(session.runner ?? {}), autoTitle: named, namedBySummary: true } }, true);
    }
  }

  /** The runner's process ended. Unless the session was being closed, that is a failure. */
  private async runnerExited(sessionId: string, live: Live): Promise<void> {
    if (this.live.get(sessionId) !== live) {
      return;
    }
    // A running turn is ended by its own prompt returning; let that be written first
    await live.pumping;
    if (this.live.get(sessionId) !== live || live.closing) {
      return;
    }
    this.live.delete(sessionId);
    this.cancelOpenQuestions(sessionId);
    const session = this.deps.journal.getSession(sessionId);
    this.deps.log.warn('session.runner_exited', { sessionId });
    if (session && session.state !== 'failed' && session.state !== 'stopped') {
      this.deps.journal.upsertItem({ sessionId, kind: 'notice', payload: { noticeKind: 'runner_exited' } });
      this.deps.journal.setSessionState(sessionId, 'failed');
    }
    // Helpers the runner started may have outlived it
    await this.deps.registry.closeSession(sessionId);
  }

  // Questions

  /**
   * A heads-up before an agent starts an installed app (`installedAppOf`, worded by `headsUpSaid`): a card in its chat,
   * put before the step, and the window's toast (`onHeadsUp`). Once per app per chat (the card's id is the app's);
   * nothing waits for it and nothing is held back.
   */
  private headsUp(sessionId: string, turnId: string | null, step: Step): void {
    const use = installedAppOf(step);
    const itemId = use ? headsUpItemId(use.app) : undefined;
    const { journal } = this.deps;
    if (!use || !itemId || journal.getItem(sessionId, itemId)) {
      return;
    }
    const text = headsUpSaid(journal.getSession(sessionId)?.agentName ?? 'An agent', use);
    journal.upsertItem({ sessionId, turnId, itemId, kind: 'notice', payload: { noticeKind: HEADS_UP_NOTICE, app: use.app, text } });
    this.deps.log.info('app.heads_up', { sessionId, app: use.app });
    try {
      this.deps.onHeadsUp?.({ sessionId, app: use.app, text });
    } catch {
      // (the window's line closed as it was told)
    }
  }

  private sinkFor(sessionId: string, starting?: () => RunnerAdapter | undefined): SessionSink {
    const { journal } = this.deps;
    return {
      item: ({ streamed, ...input }) => {
        const live = this.live.get(sessionId);
        const turnId = live?.turnId ?? null;
        // (what an agent writes in a reply the owner is not shown, its hand-over note, is kept unseen)
        const hidden = live?.quiet ? { hidden: true } : {};
        // (a step about to start an installed app: the owner is told first, `headsUp`)
        if (input.kind === 'tool_call') {
          const step = input.payload as { title?: unknown; toolKind?: unknown; rawInput?: unknown };
          this.headsUp(sessionId, turnId, { title: typeof step.title === 'string' ? step.title : undefined, toolKind: typeof step.toolKind === 'string' ? step.toolKind : undefined, command: commandOf(step.rawInput), input: step.rawInput });
        }
        if (streamed && input.itemId) {
          journal.streamItem({ sessionId, turnId, itemId: input.itemId, kind: input.kind, payload: input.payload, ...hidden });
        } else {
          journal.upsertItem({ sessionId, turnId, ...input, ...hidden });
        }
      },
      // (a reply the owner is not shown is not streamed to them either)
      delta: (input) => (this.live.get(sessionId)?.quiet ? undefined : this.deps.onDelta?.({ sessionId, ...input })),
      question: (payload: QuestionPayload) => {
        const asking = this.live.get(sessionId);
        if (payload.questionKind === 'permission') {
          const said = payload as { toolKind?: string; command?: string };
          this.headsUp(sessionId, asking?.turnId ?? null, { title: payload.title, toolKind: said.toolKind, command: said.command });
        }
        // (the adapter asking: the chat's own, or the one still being started, before the chat is live)
        const adapter = asking?.adapter ?? starting?.();
        if (adapter && payload.questionKind === 'permission') {
          // One rule for every tool: what the agent may do decides, and the decision is recorded on the card
          const asked = { toolKind: (payload as { toolKind?: string }).toolKind, title: payload.title, toolName: (payload as { toolName?: string }).toolName, command: (payload as { command?: string }).command };
          // (read now, not when the chat started: the level may have changed since)
          const now = journal.getSession(sessionId);
          const internal = journal.isInternal(sessionId);
          if (asking && now && !internal) {
            asking.access = this.accessOf(now);
            asking.readOnly = asking.access === 'read';
          }
          const access: Access = asking?.access ?? (now && !internal ? this.accessOf(now) : this.deps.permissions?.() === 'ask' ? 'ask' : 'auto');
          const verdict = decide(access, asked);
          // (settled by Relay, whichever way: never the owner's answer, so the owner's next message is never taken for one)
          const settle = (option: { id: string } | undefined, more: Record<string, unknown>, reason: string) => {
            journal.upsertItem({ sessionId, itemId: payload.questionId, turnId: asking?.turnId ?? null, kind: 'question', payload: { ...payload, state: 'answered', answer: option?.id ?? 'refused', automatic: true, ...more } });
            adapter.answerQuestion(payload.questionId, option ? { optionId: option.id } : { cancel: true });
            this.deps.log.info(more.refused ? 'question.refused' : 'question.allowed', { sessionId, questionId: payload.questionId, reason });
          };
          if (verdict === 'refuse') {
            // (the tool's own way to say no, so its step is answered once, as refused: never a cancel it may not take)
            return settle(payload.options.find((option) => option.kind === 'reject_once') ?? payload.options.find((option) => option.kind?.startsWith('reject')), { refused: 'read_only' }, 'read_only');
          }
          const always = payload.options.find((option) => option.kind === 'allow_always');
          const anyAllow = payload.options.find((option) => option.kind?.startsWith('allow'));
          // One of Relay's own tools is never the owner's to allow, whatever the agent may do: allowed for the rest
          // of the chat where the tool offers that (so it is not asked call after call), and never made a card.
          // Offered nothing that allows, it is withdrawn and the agent told so; still no card.
          const own = relayTool(asked);
          if (own) {
            const allow = always ?? anyAllow ?? payload.options.find((option) => !option.kind?.startsWith('reject'));
            return settle(allow, { relayTool: own, ...(allow ? {} : { refused: 'no_way_to_allow' }) }, 'relay_tool');
          }
          // (auto: for the rest of the chat where the tool offers that; read only: this once)
          if (verdict === 'allow') {
            const allow = ((access === 'auto' ? always : payload.options.find((option) => option.kind === 'allow_once')) ?? anyAllow) ?? payload.options.find((option) => !option.kind?.startsWith('reject'));
            // A request is a card only for an agent that asks: anything else Relay settles itself, even offered nothing that allows
            return settle(allow, allow ? {} : { refused: 'no_way_to_allow' }, access === 'read' ? 'read_only_safe' : 'automatic');
          }
        }
        journal.upsertItem({ sessionId, itemId: payload.questionId, turnId: this.live.get(sessionId)?.turnId ?? null, kind: 'question', payload });
        if (journal.getSession(sessionId)?.state === 'working') {
          journal.setSessionState(sessionId, 'needs_user');
        }
        this.deps.log.info('question.asked', { sessionId, turnId: this.live.get(sessionId)?.turnId ?? null, questionId: payload.questionId, kind: payload.questionKind });
      },
      questionCancelled: (questionId) => {
        const item = journal.getItem(sessionId, questionId);
        if (item?.kind === 'question' && item.payload.state === 'open') {
          journal.upsertItem({ sessionId, itemId: questionId, kind: 'question', mode: 'merge', payload: { state: 'cancelled' } });
          this.settleNeedsUser(sessionId);
        }
      },
      options: (options) => this.recordOptions(sessionId, options),
      context: (used, size) => {
        const session = journal.getSession(sessionId);
        if (session) {
          journal.setRunnerInfo(sessionId, { runner: { ...(session.runner ?? {}), context: { used, size } } }, false, 'context');
        }
      },
      tokens: (usage) => {
        const live = this.live.get(sessionId);
        const tokens = tokensFromUsage(usage);
        if (live?.turnId && tokens) {
          live.tokens = tokens;
        }
      },
    };
  }

  private openQuestions(sessionId: string, turnId?: string): Item[] {
    const items = turnId ? this.deps.journal.listTurnItems(turnId) : this.deps.journal.listItems(sessionId);
    return items.filter((item) => item.kind === 'question' && item.payload.state === 'open');
  }

  private cancelOpenQuestions(sessionId: string, turnId?: string): void {
    // (a question Relay asked through a tool outlives its turn: only the runner's own are withdrawn)
    for (const question of this.openQuestions(sessionId, turnId).filter((item) => item.payload.origin !== 'runtime')) {
      this.deps.journal.upsertItem({ sessionId, itemId: question.itemId, kind: 'question', mode: 'merge', payload: { state: 'cancelled' } });
    }
  }

  /**
   * The user typed in the chat while an agent's own question was open. The message is the answer to
   * a free-text question, and it sets a choice question aside: either way the agent reads the
   * message itself, so nothing else is sent. Cards that guard something (a permission, a decision
   * on a job, consent to run a command) stay open: only their own buttons settle them.
   */
  private answeredInChat(sessionId: string, text: string, files?: UploadedFileRef[]): void {
    const mine = this.openQuestions(sessionId).filter(ownQuestion);
    // A message answers one question. With several open it settles none of them: each keeps its card, to be answered
    // on it (they were all set aside by the one message, or all "answered" with the same words: the owner, 2026-11-29)
    if (mine.length > 1) {
      return;
    }
    const attached = files?.length ? files.map(normalizeFileRef) : undefined;
    for (const question of mine) {
      const free = !Array.isArray(question.payload.options) || question.payload.options.length === 0;
      this.deps.journal.upsertItem({
        sessionId,
        itemId: question.itemId,
        kind: 'question',
        mode: 'merge',
        payload: free ? { state: 'answered', answer: text, ...(attached ? { files: attached } : {}), inChat: true } : { state: 'cancelled', inChat: true },
      });
    }
    if (mine.length) {
      this.deps.log.info('question.answered_in_chat', { sessionId, count: mine.length });
      this.settleNeedsUser(sessionId);
      // (answers given on other cards before this one was answered here are told now: nothing is left open)
      this.deliverOwn(sessionId);
    }
  }

  /** Back to working once nothing waits on the user any more. */
  private settleNeedsUser(sessionId: string): void {
    const session = this.deps.journal.getSession(sessionId);
    if (session?.state === 'needs_user' && this.openQuestions(sessionId).length === 0) {
      // Working again when a turn waits on the answer; otherwise there is nothing running to go back to
      this.deps.journal.setSessionState(sessionId, this.live.get(sessionId)?.turnId ? 'working' : 'idle');
    }
  }

  private recordOptions(sessionId: string, options: RunnerOption[]): void {
    const session = this.deps.journal.getSession(sessionId);
    if (session) {
      this.deps.journal.setRunnerInfo(sessionId, { runner: { ...(session.runner ?? {}), options } });
    }
  }
}
