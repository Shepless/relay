// Asks the outgoing Lead for its handover brief without touching its conversation: on a copy of it (`session/fork`), or,
// only for a runner that offers no copying, on a fresh session told the chat's saved history. Either way the runner is
// given no tool, any attempt to use one ends the handover, and the runner, its session and its folder are gone afterwards
// (behind a valid brief, which is answered at once; before a failure is reported).
// It runs as a hidden child session of the source chat (its own turns and usage), under a `chat` lease.
import { OWNER_VOICE_RULE, type StepSlotConfig, type Subscription } from '@relay-v3/contract';
import { ItemPayloads, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { dialectFor } from '../dialects/registry';
import { messageOf } from '../views/chat-items';
import { withLease, type LeaseClient } from '../views/session';
import { isLead, routeOf, type ChatRoute } from './chat-runner';
import { buildTranscriptDigest } from './handover-brief';
import { makeSessionDir } from './runtime-dir';
import { AccountError } from '../execution/agent-launch';
import { AcpSession, ForkError, type AcpSessionOptions } from './session';
import { runnerLaunch, secretEnvFor, type RunnerLaunch } from './spawn';

/** How long a whole handover may take: its lease, its prompt and its one retry. */
export const HANDOVER_TIMEOUT_MS = 120_000;

export interface HandoverForkOptions {
  readonly conn: SqlConnection;
  readonly blobs: BlobStore;
  readonly spawn: AcpSessionOptions['spawn'];
  /** The project's folder: a copy is made where its source runs. */
  readonly cwd: string;
  readonly subscriptions: () => readonly Subscription[] | null;
  readonly secrets?: () => Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly leases?: LeaseClient;
  /** Where the runner's settings folder and the fresh session's empty working folder go (`sessionRuntimeRoot`); the system temp directory without it. */
  readonly runtimeRoot?: string;
  readonly onAuthFailed?: AcpSessionOptions['onAuthFailed'];
  readonly onTurnUsage?: AcpSessionOptions['onTurnUsage'];
  /** Given the teardown still running behind a returned brief (never rejects): await it before the database closes. */
  readonly onTeardown: (ended: Promise<void>) => void;
  readonly now?: () => number;
}

export interface HandoverRequest {
  /** The open primary Lead chat handing over. */
  readonly sourceSessionId: string;
  /** What the outgoing Lead is asked. */
  readonly prompt: string;
  /** Whether a finished reply is in the asked format; when not, `retryPrompt` is sent once. */
  readonly accepts: (reply: string) => boolean;
  readonly retryPrompt: string;
  /** The owner's cancel. */
  readonly signal?: AbortSignal;
}

export interface HandoverReply {
  readonly text: string;
  /** `fork`: from a copy of the conversation itself. `transcript`: from a fresh session told its saved history. */
  readonly mode: 'fork' | 'transcript';
}

type HandoverFailure = 'timeout' | 'cancelled' | 'history_unavailable' | 'unsupported' | 'generation_failed';

export class HandoverError extends Error {
  constructor(readonly reason: HandoverFailure, message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

const SOURCE = `SELECT agent_name AS agent, is_primary_lead AS primaryLead, runner_kind AS runner, model_id AS model, effort,
  external_thread_id AS thread FROM sessions WHERE id = ? AND parent_session_id IS NULL AND dispatch_id IS NULL AND ended_at IS NULL`;
const ADD_SESSION = `INSERT INTO sessions (id, agent_name, runner_kind, model_id, effort, parent_session_id, title, state, created_at, updated_at)
  VALUES (?, 'Lead', ?, ?, ?, ?, 'Handover brief', 'open', ?, ?)`;
const CLOSE_SESSION = "UPDATE sessions SET state = 'closed', updated_at = ?1, ended_at = coalesce(ended_at, ?1) WHERE id = ?2";
const REPLY = `SELECT id FROM items WHERE session_id = ?1 AND turn_id = (SELECT max(id) FROM turns WHERE session_id = ?1)
  AND kind = 'agent_message_chunk' ORDER BY ordinal`;

/** One handover attempt: the source it speaks for, the hidden session it runs as, and what ends it. */
interface Attempt {
  readonly id: string;
  readonly chat: ChatRoute;
  readonly route: StepSlotConfig;
  readonly runner: RunnerLaunch;
  readonly abort: AbortController;
}

/** How one runner of an attempt is opened: a copy of a conversation (`fork`), else afresh and told `history` first. */
interface Opening {
  readonly cwd: string;
  readonly fork?: { readonly from: string | null };
  readonly history?: string;
  readonly budget: AcpSessionOptions['budget'];
  /** Removes what was made for this runner, once it is gone behind a returned brief. */
  readonly discard?: () => void;
}

/** The outgoing Lead's reply to `request.prompt`; fails with a {@link HandoverError}, the source chat untouched either way. */
export async function generateHandover(options: HandoverForkOptions, request: HandoverRequest): Promise<HandoverReply> {
  const { conn, now = Date.now } = options;
  const source = sourceOf(options, request.sourceSessionId);
  const abort = new AbortController();
  const cancel = (): void => abort.abort(new HandoverError('cancelled', 'The handover was cancelled'));
  request.signal?.addEventListener('abort', cancel, { once: true });
  if (request.signal?.aborted) cancel();
  const timer = setTimeout(
    () => abort.abort(new HandoverError('timeout', `The handover had no answer within ${HANDOVER_TIMEOUT_MS / 1000} seconds`)),
    HANDOVER_TIMEOUT_MS,
  );
  const id = randomUUID();
  try {
    abort.signal.throwIfAborted();
    const { route } = source;
    conn.transaction(() => {
      conn.prepare(ADD_SESSION).run(id, route.runner, route.model, route.effort ?? null, request.sourceSessionId, now(), now());
      conn.changed('sessions', id);
    });
    const attempt: Attempt = { ...source, id, abort };
    return await withLease(options.leases, 'chat', id, ({ budget }) => copyOrRetell(options, request, attempt, budget), abort.signal);
  } catch (error) {
    throw abort.signal.aborted ? abort.signal.reason : handoverError(error);
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener('abort', cancel);
    conn.transaction(() => {
      if (Number(conn.prepare(CLOSE_SESSION).run(now(), id).changes) > 0) conn.changed('sessions', id);
    });
  }
}

/** What chat `sessionId` hands over with: its own route (at low effort where offered) and runner; refused before anything is started. */
function sourceOf(options: HandoverForkOptions, sessionId: string): Pick<Attempt, 'chat' | 'route' | 'runner'> {
  const chat = options.conn.prepare(SOURCE).get(sessionId) as ChatRoute | undefined;
  if (!chat || !isLead(chat)) throw new HandoverError('unsupported', `No open Lead chat ${sessionId}`);
  const route = routeOf(chat);
  if (typeof route === 'string') throw new HandoverError('unsupported', route);
  const runner = runnerLaunch(route.runner, options.subscriptions(), secretEnvFor(options.secrets?.(), route.runner));
  if (typeof runner === 'string') throw new HandoverError('unsupported', runner);
  return { chat, route: briefRoute(route, options.subscriptions()), runner };
}

/** The chat's route, thinking lightly (a brief is a summary) when its subscription offers that. */
function briefRoute(route: StepSlotConfig, subscriptions: readonly Subscription[] | null): StepSlotConfig {
  const thought = subscriptions?.find((each) => each.id === route.runner)?.options.find((option) => option.category === 'thought_level');
  return thought?.values.some((value) => value.id.toLowerCase() === 'low') ? { ...route, effort: 'low' } : route;
}

function handoverError(error: unknown): HandoverError {
  if (error instanceof HandoverError) return error;
  const reason = error instanceof ForkError ? 'history_unavailable' : 'generation_failed';
  return new HandoverError(reason, error instanceof Error ? error.message : String(error), { cause: error });
}

async function copyOrRetell(options: HandoverForkOptions, request: HandoverRequest, attempt: Attempt, budget: AcpSessionOptions['budget']): Promise<HandoverReply> {
  try {
    return { mode: 'fork', text: await ask(options, request, attempt, { cwd: options.cwd, fork: { from: attempt.chat.thread }, budget }) };
  } catch (error) {
    // Only a runner that offers no copying falls back: any other failure of one that does is the handover's.
    if (!(error instanceof ForkError) || error.reason !== 'unsupported') throw error;
    attempt.abort.signal.throwIfAborted();
    return { mode: 'transcript', text: await askFromHistory(options, request, attempt, budget) };
  }
}

/** The fallback: a fresh session in an empty folder of its own (removed afterwards), told the chat's saved history first. */
async function askFromHistory(options: HandoverForkOptions, request: HandoverRequest, attempt: Attempt, budget: AcpSessionOptions['budget']): Promise<string> {
  const history = buildTranscriptDigest(options.conn, (hash) => options.blobs.read(hash), request.sourceSessionId);
  if (history === '') throw new HandoverError('history_unavailable', 'This chat has no saved history to hand over');
  const cwd = makeSessionDir(options.runtimeRoot, 'relay-handover-');
  const discard = (): void => rmSync(cwd, { recursive: true, force: true });
  try {
    return await ask(options, request, attempt, { cwd, history, budget, discard });
  } catch (error) {
    discard();
    throw error;
  }
}

/**
 * Starts one tool-free runner, prompts it (and once more for a misformatted reply), and ends it however that goes: a
 * failure waits for the end, an accepted reply leaves it to `onTeardown`.
 */
async function ask(options: HandoverForkOptions, request: HandoverRequest, attempt: Attempt, how: Opening): Promise<string> {
  const { signal } = attempt.abort;
  const acp = await start(options, attempt, how);
  const aborted = new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true }));
  aborted.catch(() => undefined);
  let turn: Promise<unknown> = Promise.resolve();
  const reply = async (prompt: string): Promise<string> => {
    signal.throwIfAborted();
    const running = acp.prompt(prompt, 'system');
    turn = running;
    const end = await Promise.race([running, aborted]);
    signal.throwIfAborted();
    // Only a turn the runner says it finished: a cancelled or cut-off reply is no brief.
    if (end.state !== 'done' || end.stopReason !== 'end_turn') {
      const why = end.stopReason ?? 'the turn failed';
      throw end.accountRefused ? new AccountError(why) : new Error(`The handover turn did not finish: ${why}`);
    }
    const payloads = new ItemPayloads(options.conn, options.blobs);
    return (options.conn.prepare(REPLY).all(attempt.id) as { id: number }[]).map((item) => messageOf(payloads.read(item.id)).text).join('');
  };
  let accepted = false;
  try {
    let text = await reply([how.history, request.prompt, OWNER_VOICE_RULE].filter(Boolean).join('\n\n---\n\n'));
    if (!request.accepts(text)) text = await reply(request.retryPrompt);
    if (!request.accepts(text)) throw new HandoverError('generation_failed', 'The handover reply was not in the asked format');
    accepted = true;
    return text;
  } finally {
    if (accepted) options.onTeardown(endBehind(acp, request.sourceSessionId, how.discard));
    else {
      await acp.shutdown();
      await turn;
    }
  }
}

/** Ends a runner nobody waits on; what fails is only reported, and never keeps the folder from being removed. */
function endBehind(acp: AcpSession, sessionId: string, discard?: () => void): Promise<void> {
  const report = (error: unknown): void => console.error(`relay-engine: ending the handover runner of chat ${sessionId}:`, error);
  return acp.shutdown().catch(report).then(discard).catch(report);
}

function start(options: HandoverForkOptions, { id, chat, route, runner, abort }: Attempt, how: Opening): Promise<AcpSession> {
  const { conn, blobs, spawn, now = Date.now } = options;
  return AcpSession.start({
    conn, blobs, spawn, route, now, cwd: how.cwd, budget: how.budget, resume: null, deferThreadSave: true, permissions: 'none',
    onToolAttempt: () => abort.abort(new HandoverError('generation_failed', 'The handover tried to use a tool, which it may not')),
    ...(how.fork ? { fork: how.fork } : {}),
    ...(options.runtimeRoot === undefined ? {} : { runtimeRoot: options.runtimeRoot }),
    env: runner.launch.env, dialect: dialectFor(runner.providerKey), agentName: chat.agent, command: [runner.launch.command, ...runner.launch.args],
    caller: { role: 'chat', sessionId: id, dispatchId: null },
    ...(options.onAuthFailed ? { onAuthFailed: options.onAuthFailed } : {}),
    ...(options.onTurnUsage ? { onTurnUsage: options.onTurnUsage } : {}),
  }, abort.signal);
}
