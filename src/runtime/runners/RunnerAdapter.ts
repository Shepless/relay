import type { QuestionAnswer, QuestionPayload } from '../../shared/contracts/items';
import type { ItemKind } from '../../shared/contracts/journal';

/**
 * The one contract the session layer drives, implemented per runner (brief, section 8.1). An adapter
 * turns what its runner says into journal items and reports through the sink. It never touches the
 * UI or the orchestration tables. One adapter instance serves one session.
 */

/** How to start a runner's process. */
export interface RunnerLaunch {
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** 'login' runs the command through the user's login shell so their PATH applies (the default for real runners). */
  shell?: 'login' | 'none';
}

export interface McpServerSpec {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface OpenRequest {
  cwd: string;
  /** Continue the runner's earlier session, when the runner can. */
  resume?: { runnerSessionId: string };
  mcpServers?: McpServerSpec[];
  /** Sign in first, with this method of the runner's (the user chose it on the sign-in card). */
  authenticate?: string;
  /** Folders outside `cwd` the agent may also work in (absolute), when the runner can be told of them. */
  folders?: string[];
  /** Environment laid over the one its command is started with (a look-only chat's scratch folder as TMPDIR). */
  env?: Record<string, string>;
}

/** The runner will not open a session until the user has signed in to it. */
export class SignInNeededError extends Error {
  constructor(readonly methods: { id: string; name: string; description?: string }[]) {
    super('This AI tool needs you to sign in before it can work.');
    this.name = 'SignInNeededError';
  }
}

/** What the runner says it can do. Recorded, never assumed. */
export interface RunnerCapabilities {
  /** Can continue an earlier session without replaying it. */
  resume: boolean;
  /** Can load an earlier session by replaying it. */
  load: boolean;
  /** Has a call to close a session. */
  close: boolean;
  /** Accepts images in prompts. */
  images: boolean;
  /** Takes a message into the turn that is running, without stopping it (steering). */
  steer?: boolean;
  /** Can be given folders outside its working folder to work in too. */
  folders?: boolean;
}

export interface RunnerOption {
  id: string;
  category: 'model' | 'effort' | 'permission_mode' | 'other';
  label: string;
  current: string | null;
  values: { id: string; label: string }[];
}

export interface OpenResult {
  runnerSessionId: string;
  /** False when the runner started a fresh session, so it holds none of the earlier conversation. */
  resumed: boolean;
  capabilities: RunnerCapabilities;
  options: RunnerOption[];
}

export type PromptPart = { type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string } | { type: 'file'; path: string; name: string };

export interface TurnRequest {
  turnId: string;
  parts: PromptPart[];
}

/** How a turn finished. A user stop is `stopped`; it is not a failure. */
export interface TurnEnd {
  state: 'ended' | 'stopped' | 'failed';
  /** The runner's own reason where it gave one (end_turn, max_tokens, refusal, ...), else ours. */
  stopReason: string;
  /** For a failure: what went wrong, for the transcript. */
  error?: string;
  /** The token counts the runner gave with the turn's end (ACP prompt response `usage`), kept as sent. */
  usage?: unknown;
}

/** Where an adapter reports. Calls made while a turn runs belong to that turn. */
export interface SessionSink {
  /** `streamed`: the growing text of an item already written once; written as it is, with nothing read back. */
  item(input: { itemId?: string; kind: ItemKind; payload: Record<string, unknown>; mode?: 'replace' | 'merge'; hidden?: boolean; streamed?: boolean }): void;
  /**
   * The words an item being written grew by, the moment they arrived (`offset`: its text's length before them): passed
   * straight on to the open chat, ahead of the store, which has them a moment later through `item`.
   */
  delta?(input: { itemId: string; kind: 'assistant_message' | 'reasoning'; offset: number; text: string }): void;
  /** The runner needs the user: recorded as a question item, and the session shows as needing them. */
  question(payload: QuestionPayload): void;
  /** A question the runner no longer waits on (the turn was stopped, or the runner withdrew it). */
  questionCancelled(questionId: string): void;
  /** The options the runner offers changed. */
  options(options: RunnerOption[]): void;
  /** How full the model's context is, as the runner reports it. */
  context(used: number, size: number): void;
  /** A runner's mid-turn usage report (ACP `usage_update`), kept as sent: token counts only where it carries any (the ACP schema's own has none). */
  tokens?(usage: unknown): void;
}

export interface RunnerAdapter {
  /** Starts the runner and a session in it, new or resumed. Rejects when the runner cannot be started. */
  open(request: OpenRequest): Promise<OpenResult>;
  /** Sends one turn and resolves when it is over, however it ended. Never rejects. */
  sendTurn(turn: TurnRequest): Promise<TurnEnd>;
  /** Asks the runner to stop the running turn. The turn's own promise reports the end. */
  stopTurn(): Promise<void>;
  /**
   * Gives the running turn a message to read now, without stopping it. True when the runner took it into that turn;
   * false when it could not (no turn running, or the runner cannot steer), and nothing was sent.
   */
  steer?(parts: PromptPart[]): Promise<boolean>;
  /** Passes the user's answer to a waiting question. False when the runner is not waiting on it. */
  answerQuestion(questionId: string, answer: QuestionAnswer): boolean;
  setOption(optionId: string, value: string): Promise<RunnerOption[]>;
  /** Ends the session politely. The processes are closed by their owner, the process registry. */
  close(): Promise<void>;
  /** Resolves when the runner's process has gone, whatever the cause. */
  readonly exited: Promise<void>;
}
