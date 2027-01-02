// Narrow edge adapter that runs a single bounded, tool-free, lease-guarded AI turn via Relay's ACP model runner.
import { ItemPayloads, sweepOrphanBlobs } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { idleWatch } from '../acp/idle-watch';
import { makeSessionDir, sessionRuntimeRoot } from '../acp/runtime-dir';
import { AcpSession, whileSession, type AcpSessionOptions } from '../acp/session';
import { runnerLaunch, secretEnvFor, spawnRunner } from '../acp/spawn';
import { dialectFor } from '../dialects/registry';
import { isAccountError } from '../execution/agent-launch';
import { architectureRoute, overrideProblem } from '../routing/router';
import { payloadOf } from '../views/chat-items';
import { BACKGROUND_OWNER } from '../views/chat-reads';
import { ensureBackgroundOwner } from './review-report';

type ExplainModelFailureReason = 'no_model' | 'over_quota' | 'prompt_too_large' | 'timeout' | 'aborted' | 'error';

type ExplainModelResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: ExplainModelFailureReason; readonly message: string };

export type ExplainModelCall = (prompt: string, signal?: AbortSignal) => Promise<ExplainModelResult>;

/** How long the runner may stay silent, once it has its run slot, before the turn is ended. */
const EXPLAIN_IDLE_TIMEOUT_MS = 120_000;
export const ARCHITECTURE_MAX_PROMPT_BYTES = 256 * 1024;
const READ_REPLY = `SELECT id, kind FROM items WHERE session_id = ?
  AND kind IN ('assistant_message', 'agent_message_chunk', 'agent_message') ORDER BY ordinal`;
const AGENT_NAME = 'Architecture';
const OWN_SESSION = 'UPDATE sessions SET parent_session_id = ?, updated_at = ? WHERE id = ?';
const SESSION_BLOBS = `SELECT DISTINCT b.hash AS hash FROM items AS i JOIN item_blobs AS b ON b.item_id = i.id
  WHERE i.session_id = ?`;
const DELETE_SESSION_ITEMS = 'DELETE FROM items WHERE session_id = ?';
// Closed rather than deleted: deleting the row would take its turns, and their token usage, with it.
const CLOSE_SESSION = "UPDATE sessions SET state = 'closed', updated_at = ?1, ended_at = coalesce(ended_at, ?1) WHERE id = ?2";

export interface EngineExplainModelOptions
  extends Pick<AcpSessionOptions, 'conn' | 'blobs' | 'onTurnUsage' | 'onAuthFailed' | 'now'> {
  readonly projectDir: string;
  readonly snapshots: () => Parameters<typeof architectureRoute>[0] & {
    readonly secrets?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  };
  readonly strictLease?: <T>(work: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
  readonly spawn?: AcpSessionOptions['spawn'];
}

type ResolvedLaunch =
  | { readonly ok: true; readonly route: NonNullable<ReturnType<typeof architectureRoute>>; readonly dialect: ReturnType<typeof dialectFor>; readonly command: string[]; readonly env: Record<string, string> }
  | { readonly ok: false; readonly reason: ExplainModelFailureReason; readonly message: string };

function resolveExplainLaunch(options: EngineExplainModelOptions, now: number): ResolvedLaunch {
  const sources = options.snapshots();
  const route = architectureRoute(sources);
  if (!route || !sources.quota) {
    return { ok: false, reason: 'no_model', message: 'No AI model is configured for Architecture.' };
  }
  if (sources.workflows) {
    const problem = overrideProblem(route, { catalog: sources.workflows.catalog, subscriptions: sources.quota.subscriptions, now });
    if (problem) return { ok: false, reason: 'over_quota', message: problem };
  }
  const launch = runnerLaunch(route.runner, sources.quota.subscriptions, secretEnvFor(sources.secrets, route.runner));
  if (typeof launch === 'string') return { ok: false, reason: 'no_model', message: launch };
  return {
    ok: true,
    route,
    dialect: dialectFor(launch.providerKey),
    command: [launch.launch.command, ...launch.launch.args],
    env: launch.launch.env,
  };
}

/** Joins streamed chunks; a complete message replaces what came before it (as `IsolatedAnswer` does). */
function readAssistantReply(options: EngineExplainModelOptions, sessionId: string): string {
  const payloads = new ItemPayloads(options.conn, options.blobs);
  const rows = options.conn.prepare(READ_REPLY).all(sessionId) as { id: number; kind: string }[];
  let reply = '';
  for (const { id, kind } of rows) {
    const payload = payloadOf(payloads.read(id));
    const value = (payload.content as { text?: unknown } | undefined)?.text ?? payload.text;
    if (typeof value !== 'string') continue;
    reply = kind === 'agent_message_chunk' ? reply + value : value;
  }
  return reply.trim();
}

/**
 * Puts the temporary session, as `AcpSession` recorded it, under the background owner: it is never listed as a chat, and
 * an engine that stops mid-turn closes it on the next start, as it does every session with a parent.
 */
function ownSession(options: EngineExplainModelOptions, sessionId: string, at: number): void {
  options.conn.transaction(() => {
    ensureBackgroundOwner(options.conn, at);
    options.conn.prepare(OWN_SESSION).run(BACKGROUND_OWNER, at, sessionId);
    options.conn.changed('sessions', sessionId);
  });
}

/** Drops the temporary transcript, with the blobs only it used, and closes the session. */
function discardSession(options: EngineExplainModelOptions, sessionId: string, at: number): void {
  const hashes = options.conn.transaction(() => {
    const used = options.conn.prepare(SESSION_BLOBS).all(sessionId) as { hash: string }[];
    options.conn.prepare(DELETE_SESSION_ITEMS).run(sessionId);
    if (Number(options.conn.prepare(CLOSE_SESSION).run(at, sessionId).changes) > 0) options.conn.changed('sessions', sessionId);
    return used.map(({ hash }) => hash);
  });
  sweepOrphanBlobs(options.conn, options.blobs, hashes);
}

async function runSinglePrompt(
  options: EngineExplainModelOptions,
  resolved: Extract<ResolvedLaunch, { ok: true }>,
  prompt: string,
  now: () => number,
  signal: AbortSignal,
  onActivity: () => void,
): Promise<ExplainModelResult> {
  const runtimeRoot = sessionRuntimeRoot(options.projectDir);
  const cwd = makeSessionDir(runtimeRoot, 'relay-arch-');
  const sessionId = randomUUID();
  const toolAbort = new AbortController();
  const combined = AbortSignal.any([signal, toolAbort.signal]);

  try {
    const starting = AcpSession.start({
      conn: options.conn,
      blobs: options.blobs,
      spawn: options.spawn ?? spawnRunner,
      dialect: resolved.dialect,
      route: resolved.route,
      command: resolved.command,
      env: resolved.env,
      cwd,
      runtimeRoot,
      resume: null,
      deferThreadSave: true,
      permissions: 'none',
      onToolAttempt: () => toolAbort.abort(new Error('Architecture AI tried to invoke a tool, which is disallowed.')),
      agentName: AGENT_NAME,
      caller: { role: 'chat', sessionId, dispatchId: null },
      now,
      onActivity,
      ...(options.onTurnUsage ? { onTurnUsage: options.onTurnUsage } : {}),
      ...(options.onAuthFailed ? { onAuthFailed: options.onAuthFailed } : {}),
    }, combined);
    // `start` records the session before it first waits, so it is owned before anything else can read it.
    ownSession(options, sessionId, now());
    const session = await starting;

    return await whileSession(session, combined, async () => {
      const reply = await session.prompt(prompt, 'system');
      // A runner stopped for silence or by the caller may still answer `end_turn`: say why it was stopped, not what it left.
      signal.throwIfAborted();
      if (reply.state !== 'done' || (reply.stopReason && reply.stopReason !== 'end_turn')) {
        const reason: ExplainModelFailureReason = reply.accountRefused ? 'over_quota' : combined.aborted ? 'aborted' : 'error';
        return { ok: false as const, reason, message: reply.stopReason ?? 'The AI runner failed to finish the turn.' };
      }
      const text = readAssistantReply(options, sessionId);
      if (!text) return { ok: false as const, reason: 'error', message: 'The AI runner returned an empty reply.' };
      return { ok: true as const, text };
    });
  } finally {
    discardSession(options, sessionId, now());
    rmSync(cwd, { recursive: true, force: true });
  }
}

function classifyError(error: unknown, outerSignal: AbortSignal | undefined, timedOut: boolean): ExplainModelResult {
  if (outerSignal?.aborted) return { ok: false, reason: 'aborted', message: 'Architecture AI request was cancelled.' };
  if (timedOut) return { ok: false, reason: 'timeout', message: 'Architecture AI request timed out.' };
  const msg = error instanceof Error ? error.message : String(error);
  return { ok: false, reason: isAccountError(error) ? 'over_quota' : 'error', message: msg.slice(0, 320) || 'Architecture AI request failed.' };
}

/**
 * Creates a tool-free (`permissions: 'none'`), empty-cwd, lease-guarded model runner backed by Relay's configured
 * Architecture / Lead model. Enforces the shared strict concurrency lease and a hard 256 KiB UTF-8 prompt cap while
 * keeping Claude, Codex, and Antigravity working reliably.
 */
export function createEngineExplainModel(options: EngineExplainModelOptions): ExplainModelCall {
  return async (prompt, outerSignal) => {
    if (outerSignal?.aborted) {
      return { ok: false, reason: 'aborted', message: 'Architecture AI request was cancelled.' };
    }
    const promptBytes = Buffer.byteLength(prompt, 'utf8');
    if (promptBytes > ARCHITECTURE_MAX_PROMPT_BYTES) {
      return {
        ok: false,
        reason: 'prompt_too_large',
        message: `Prompt size (${Math.round(promptBytes / 1024)} KiB) exceeds the ${ARCHITECTURE_MAX_PROMPT_BYTES / 1024} KiB safety limit.`,
      };
    }

    const now = options.now ?? Date.now;
    const resolved = resolveExplainLaunch(options, now());
    if (!resolved.ok) return resolved;

    const timeout = new AbortController();
    const signal = outerSignal ? AbortSignal.any([outerSignal, timeout.signal]) : timeout.signal;

    try {
      const exec = async () => {
        const watch = idleWatch(EXPLAIN_IDLE_TIMEOUT_MS, () => timeout.abort());
        try {
          return await runSinglePrompt(options, resolved, prompt, now, signal, watch.beat);
        } finally {
          watch.stop();
        }
      };
      return options.strictLease ? await options.strictLease(exec, signal) : await exec();
    } catch (error) {
      return classifyError(error, outerSignal, timeout.signal.aborted);
    }
  };
}
