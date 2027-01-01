// Narrow edge adapter that runs a single bounded, tool-free, lease-guarded AI turn via Relay's ACP model runner.
import { ItemPayloads } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { makeSessionDir, sessionRuntimeRoot } from '../acp/runtime-dir';
import { AcpSession, whileSession, type AcpSessionOptions } from '../acp/session';
import { runnerLaunch, secretEnvFor, spawnRunner } from '../acp/spawn';
import { dialectFor } from '../dialects/registry';
import { architectureRoute, overrideProblem } from '../routing/router';
import { messageOf } from '../views/chat-items';

type ExplainModelFailureReason = 'no_model' | 'over_quota' | 'prompt_too_large' | 'timeout' | 'aborted' | 'error';

type ExplainModelResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: ExplainModelFailureReason; readonly message: string };

export type ExplainModelCall = (prompt: string, signal?: AbortSignal) => Promise<ExplainModelResult>;

const EXPLAIN_TIMEOUT_MS = 120_000;
const ARCHITECTURE_MAX_PROMPT_BYTES = 256 * 1024;
const READ_REPLY = "SELECT id FROM items WHERE session_id = ? AND kind = 'assistant_message' ORDER BY ordinal";
const DELETE_SESSION_ITEMS = 'DELETE FROM items WHERE session_id = ?';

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

function readAssistantReply(options: EngineExplainModelOptions, sessionId: string, inlineAnswer?: string): string {
  if (inlineAnswer?.trim()) return inlineAnswer;
  const payloads = new ItemPayloads(options.conn, options.blobs);
  const rows = options.conn.prepare(READ_REPLY).all(sessionId) as { id: number }[];
  return rows.map((row) => messageOf(payloads.read(row.id)).text).join('').trim();
}

async function runSinglePrompt(
  options: EngineExplainModelOptions,
  resolved: Extract<ResolvedLaunch, { ok: true }>,
  prompt: string,
  now: () => number,
  signal: AbortSignal,
): Promise<ExplainModelResult> {
  const runtimeRoot = sessionRuntimeRoot(options.projectDir);
  const cwd = makeSessionDir(runtimeRoot, 'relay-arch-');
  const sessionId = randomUUID();
  const toolAbort = new AbortController();
  const combined = AbortSignal.any([signal, toolAbort.signal]);

  try {
    const session = await AcpSession.start({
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
      agentName: 'Architecture',
      caller: { role: 'chat', sessionId, dispatchId: null },
      now,
      ...(options.onTurnUsage ? { onTurnUsage: options.onTurnUsage } : {}),
      ...(options.onAuthFailed ? { onAuthFailed: options.onAuthFailed } : {}),
    }, combined);

    return await whileSession(session, combined, async () => {
      const reply = await session.prompt(prompt, 'system');
      if (reply.state !== 'done' || (reply.stopReason && reply.stopReason !== 'end_turn')) {
        const reason: ExplainModelFailureReason = reply.accountRefused ? 'over_quota' : combined.aborted ? 'aborted' : 'error';
        return { ok: false as const, reason, message: reply.stopReason ?? 'The AI runner failed to finish the turn.' };
      }
      const text = readAssistantReply(options, sessionId, reply.answer);
      if (!text) return { ok: false as const, reason: 'error', message: 'The AI runner returned an empty reply.' };
      return { ok: true as const, text };
    });
  } finally {
    // Discard temporary transcript items so background architecture turns never bloat project.db or Agents UI.
    options.conn.prepare(DELETE_SESSION_ITEMS).run(sessionId);
    rmSync(cwd, { recursive: true, force: true });
  }
}

function classifyError(error: unknown, outerSignal: AbortSignal | undefined, timedOut: boolean): ExplainModelResult {
  if (outerSignal?.aborted) return { ok: false, reason: 'aborted', message: 'Architecture AI request was cancelled.' };
  if (timedOut) return { ok: false, reason: 'timeout', message: 'Architecture AI request timed out.' };
  const msg = error instanceof Error ? error.message : String(error);
  return { ok: false, reason: 'error', message: msg.slice(0, 320) || 'Architecture AI request failed.' };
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
    const timer = setTimeout(() => timeout.abort(), EXPLAIN_TIMEOUT_MS);
    const signal = outerSignal ? AbortSignal.any([outerSignal, timeout.signal]) : timeout.signal;

    try {
      const exec = () => runSinglePrompt(options, resolved, prompt, now, signal);
      return options.strictLease ? await options.strictLease(exec, signal) : await exec();
    } catch (error) {
      return classifyError(error, outerSignal, timeout.signal.aborted);
    } finally {
      clearTimeout(timer);
    }
  };
}
