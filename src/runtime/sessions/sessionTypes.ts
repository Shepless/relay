import type { QuestionAnswer, QuestionUpload, UploadedFileRef } from '../../shared/contracts/items';
import type { Item, Session, TurnSource, TurnTokens, Turn } from '../../shared/contracts/journal';
import type { FileChange } from '../../shared/contracts/changes';
import type { StreamDelta } from '../../shared/contracts/runtimeApi';
import type { Changes } from '../changes/Changes';
import type { GitRunner } from '../git/Git';
import type { Tier } from '../review/risk';
import type { ProcessRegistry } from '../processes/ProcessRegistry';
import type { McpServerSpec, PromptPart, RunnerAdapter, SessionSink, TurnEnd } from '../runners/RunnerAdapter';
import type { JournalStore } from '../store/JournalStore';
import type { Clock, Outcome, RuntimeLog } from '../store/StoreCore';
import type { Access } from './access';
import type { IdleChat } from './idle';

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
  /**
   * A chat that only looks works in a copy of the project of its own (`core/lookCopy.ts`): `ready` gives the folder its
   * AI tool is opened in (nothing for a chat with no copy), `refresh` sets it to what is merged before each reply, and
   * says false when the copy was made again, so the tool is started again. The chat's own folder stays the project.
   */
  lookCopy?: {
    ready(session: Session): Promise<string | undefined>;
    refresh(session: Session): Promise<boolean>;
  };
  mcpServersFor?(session: Session): McpServerSpec[];
  /**
   * What the session's agent file asks for: the model, effort and mode to run on, and whether the
   * agent may only look. Applied when the runner is up, from the options the runner reports.
   */
  settingsFor?(session: Session): AgentSettings | undefined;
  /** Where a new chat for an agent should run, when not simply on its own AI tool and model. */
  routeFor?(agentName: string, need: { differFromSession?: string; secondOpinion?: boolean; /** The size of the check it is part of, for a reviewer (D.7: its effort follows it). */ tier?: Tier; round?: number; /** A builder's turn: `fix` is the small fixes after an approval. */ step?: 'build' | 'fix'; /** Whether the chat can use an AI tool: one it cannot is never picked, and the pick says why it was skipped. */ canUse?: (runner: string, runnerKind: string) => boolean }): SessionRoute | undefined;
  /**
   * Where a chat whose reply was cut off by a usage limit carries on: the agent's fallback list, in its order, the
   * first option after the one it is on that has room (`tried`: options already cut off for this message, passed over).
   */
  nextRouteFor?(session: Session, tried?: { runner: string; model?: string }[], canUse?: (runner: string, runnerKind: string) => boolean): NextRoute | undefined;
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
  /** Whether it has room: set when a tool the chat cannot use was skipped (`false`: every usable option is at its limit). */
  room?: boolean;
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

export interface Live {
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
  /** The folder of its own copy of the project, when it works in one: it is told so with the preamble. */
  lookFolder?: string;
  pumping: Promise<void> | undefined;
  closing: boolean;
  /** The runner's process has ended. */
  gone: boolean;
  lastActivity: number;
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


/** What the functions that left `SessionManager` reach on it; grows as more of its method groups move out. */
export interface SessionHost {
  readonly deps: SessionManagerDeps;
  /** The live connection to each running chat's runner. */
  readonly live: Map<string, Live>;
  /** Told when the owner answers a question Relay itself asked (`onRuntimeAnswer`). */
  readonly answerListeners: Set<(sessionId: string, question: Item, answer: QuestionAnswer) => void>;
  /** Told the owner's answers to an agent's own questions, together (`onOwnAnswers`). */
  readonly ownListeners: Set<(sessionId: string, answers: OwnAnswer[]) => void>;
  /** Relay is going away (`closing`): nothing more is started. */
  frozen: boolean;
  /** Told after every turn reaches its terminal state (`onTurnEnded`). */
  readonly turnListeners: Set<(ended: TurnEnded) => void>;
  /** Chats closed only to free memory: mail may start them again without the user. */
  readonly retired: Set<string>;
  /** Runners being started right now: closing waits for them. */
  readonly startings: Set<Promise<unknown>>;
  /** Options a usage limit cut off for the message each chat is on. */
  readonly limitTried: Map<string, { runner: string; model?: string }[]>;
  /** Told when a chat's agent is up (`onOpened`). */
  readonly openListeners: Set<(session: Session) => void>;
  /** What is done once, when a new chat's agent is first live, before its first message goes. */
  readonly onceLive: Map<string, () => Promise<void>>;
  /** Chats with a message that waits to be sent the moment they are live. */
  readonly waiting: Set<string>;
  /** Each chat's start under way. */
  readonly resuming: Map<string, Promise<Outcome<Session>>>;
  resume(sessionId: string, options?: { preserveAutoContinues?: boolean }): Promise<Outcome<Session>>;
  start(session: Session, earlierRunnerSessionId: string | undefined, authenticate?: string): Promise<Outcome<Session>>;
  record(sessionId: string, input: SendInput): Outcome<Turn>;
  pump(sessionId: string, live: Live): void;
  /** Closes under way, by chat. */
  readonly closings: Map<string, Promise<Outcome<Session>>>;
  /** Keeps a start under way for a waiting message, for `settled`. */
  track(sessionId: string, started: Promise<unknown>): void;
  send(sessionId: string, input: SendInput): Outcome<Turn>;
  continueQueue(sessionId: string): Outcome<number>;
  stop(sessionId: string): Promise<Outcome<Turn | undefined>>;
  close(sessionId: string): Promise<Outcome<Session>>;
  idleChats(policy?: { spare?(session: Session): boolean; finished?(session: Session): boolean; kept?(session: Session): boolean }): IdleChat[];
  askUser(sessionId: string, question: { title: string; options: { id: string; label: string; description?: string }[]; questionKind?: 'choice' | 'text'; upload?: QuestionUpload; context?: Record<string, unknown> }): Outcome<Item>;
  gitHead(folder: string): Promise<string>;
  keepToCopy(sessionId: string, turnId: string, live: Live, project: string, before: string, headBefore: string, copy: string): Promise<void>;
  promptFor(sessionId: string, turn: Turn, live: Live): { parts: PromptPart[]; sentChars: number; preambleChars: number };
  finishTurn(sessionId: string, live: Live, turn: Turn, end: TurnEnd): TurnEnd;
  afterUsageLimit(sessionId: string, live: Live, turn: Turn, end: TurnEnd): Promise<boolean>;
  carryOnAfter(sessionId: string, live: Live, turn: Turn, end: TurnEnd): void;
}
