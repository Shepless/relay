import * as fs from 'node:fs';
import * as path from 'node:path';
import { AcpAdapter } from '../acp/session/AcpAdapter';
import { dialectFor } from '../acp/dialects';
import { antigravityHoldsReadOnly, antigravityToolPermission, canIsolateAntigravityReadOnly, ensureAntigravityReadOnlySettings, isolateAntigravityReadOnly, upgradeAntigravityReadOnlyHookIfPresent } from '../acp/dialects/antigravitySettings';
import type { ProcessRegistry } from '../processes/ProcessRegistry';
import { STARTED_BY, type ProcessSpawner } from '../processes/ProcessSpawner';
import type { SessionManagerDeps } from '../sessions/SessionManager';
import type { Clock, RuntimeLog } from '../store/StoreCore';
import type { RuntimeHost } from '../runtimeHost';
import type { RuntimeDeps } from '../runtimeTypes';
import { copyOnlyOf, inOwnCopy, ownsChat, inOthersCopy } from '../start';
import { reachedResetAt, rememberLimitReset } from '../limitCarryOn';
import { agentEnv } from '../coreFacts';
import { describeTools } from '../orchestration/tools';

type Registry = ConstructorParameters<typeof ProcessRegistry>;

/** What the process registry is told of agents' browsers: where their profile roots are, and who hears of one left running. */
export function processBrowsers(rt: RuntimeHost, deps: RuntimeDeps): Registry[5] {
  return deps.profilesHome ? {
    home: deps.profilesHome,
    // (said in Relay's health, so a recurrence is seen)
    leftRunning: (found) => rt.health.note({ kind: 'agent_browser', severity: 'warning', what: 'A browser an agent started was still running after the agent ended. Relay ended it.', count: found.length, ids: [...new Set(found.flatMap((browser) => (browser.sessionId ? [browser.sessionId] : [])))] }, rt.now()),
    ...(deps.worktreesHome ? { copies: deps.worktreesHome, copyOf: (sessionId: string) => copyOnlyOf(rt, sessionId), ownCopy: (folder: string) => inOwnCopy(rt, folder) } : {}),
  } : undefined;
}

/** What the process registry is told of this Relay's home, and who hears of a process it left alone. */
export function processHome(rt: RuntimeHost): Registry[6] {
  return {
    home: rt.relayHome,
    // (left running, never signalled: said in Relay's health, so the owner can see what was not ended and why)
    strays: (found) => {
      for (const why of ['other_home', 'unproven'] as const) {
        const these = found.filter((stray) => stray.why === why);
        if (these.length) {
          rt.health.note({ kind: 'stray_process', severity: 'warning', what: why === 'other_home' ? 'A process this project\'s store lists as running was started by another Relay (another RELAY_HOME). Relay left it alone.' : 'A process this project\'s store lists as running could not be shown to be this Relay\'s (it does not carry this Relay\'s home, or that cannot be read). Relay left it alone.', count: these.length, ids: these.map((stray) => String(stray.record.pid)) }, rt.now());
        }
      }
    },
  };
}

/** Where a chat's list of Relay's tools is handed to its tool-server (`RELAY_TOOLS`): under this home, named for the chat. */
export const toolListPath = (rt: Pick<RuntimeHost, 'relayHome'>, sessionId: string): string => path.join(rt.relayHome, 'tool-lists', `${sessionId}.json`);

/**
 * Writes the chat's tool list for its tool-server, so it answers `tools/list` at once rather than by a round trip to a
 * busy engine, which can outlast the AI tool's start-up limit. Undefined when it could not be written: the tool-server
 * then asks the engine, as before.
 */
function handToolList(rt: RuntimeHost, log: RuntimeLog, sessionId: string): string | undefined {
  const file = toolListPath(rt, sessionId);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(describeTools(rt.tools, sessionId)), { mode: 0o600 });
    return file;
  } catch (error) {
    log.warn('tool_list.not_written', { sessionId, error: (error as Error).message });
    return undefined;
  }
}

/** The process registry as the session manager reaches it: closing a chat's processes also removes its tool list. */
function closingToolLists(rt: RuntimeHost): ProcessRegistry {
  return new Proxy(rt.processes, {
    get: (target, key) => {
      if (key === 'closeSession') {
        return async (sessionId: string) => {
          try {
            return await target.closeSession(sessionId);
          } finally {
            try {
              fs.rmSync(toolListPath(rt, sessionId), { force: true });
            } catch {
              // (a list that cannot be removed must not stop the chat closing: it holds no secret, only tool names)
            }
          }
        };
      }
      const value: unknown = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** What the session manager is given: the runtime's parts it reaches, and how each chat's AI tool is started. */
export function sessionDeps(rt: RuntimeHost, deps: RuntimeDeps, parts: { log: RuntimeLog; clock: Clock; spawner: ProcessSpawner; roadmapOf: (project: string | undefined) => string | undefined; projectUploadsDir: string | undefined }): SessionManagerDeps {
  const { log, clock, spawner, roadmapOf, projectUploadsDir } = parts;
  return {
    changes: rt.changes,
    // (a listener that throws never stops the reply being written)
    onDelta: (delta) => rt.streamListeners.forEach((listener) => {
      try {
        listener(delta);
      } catch {
        // (the window's line closed as it was written to)
      }
    }),
    // (a session in a job's copy: the project the copy was made from, watched for files written there by mistake)
    projectOf: (session) => (session.worktreeId ? rt.worktrees?.get(session.worktreeId)?.repoRoot : undefined),
    lookCopy: { ready: (session) => rt.lookCopies.ready(session), refresh: (session) => rt.lookCopies.refresh(session) },
    // (the new core: a chat in the project folder only looks there, and what its steps change there is put back)
    projectFolder: { looksOnly: (session) => rt.newCore.looksOnly(session), watch: (session, folder) => rt.newCore.watch(session, folder) },
    journal: rt.journal,
    guarded: (sessionId) => rt.guarded(sessionId),
    registry: closingToolLists(rt),
    clock,
    log,
    stopGraceMs: deps.timing?.stopGraceMs,
    settingsFor: deps.settingsFor,
    routeFor: deps.routeFor,
    nextRouteFor: deps.nextRouteFor,
    routeTo: deps.routeTo,
    launchKindFor: deps.launchKindFor,
    // (the next chat for this agent should see the limit, so it starts on a fallback)
    onUsageLimit: (session) => {
      const resetsAt = reachedResetAt(rt, session.runnerKind);
      if (resetsAt) {
        rememberLimitReset(rt, session.runnerKind, resetsAt);
      }
      void rt.request('usage.refresh', { runnerKind: session.runnerKind });
    },
    resetsAtFor: (runnerKind) => reachedResetAt(rt, runnerKind),
    onHeadsUp: (input) => rt.headsUpListeners.forEach((listener) => listener(input)),
    permissions: deps.permissions,
    continueAfterRestart: deps.continueAfterRestart !== false,
    // The session's own preamble, then a short index of the packs that concern it. Pack text is
    // never sent here: an agent reads a pack with knowledge_get when its task touches it.
    preambleFor: (session) => {
      // (only the packs that concern this agent are listed; any pack can still be read by name)
      const packs = (deps.knowledgeFor?.(session) ?? []).filter((pack) => pack.concerns !== false);
      const index = packs.length
        ? `<knowledge-index>\nThis project keeps knowledge packs. Read one in full with the knowledge_get tool when your task touches it.\n${packs.map((pack) => `- ${pack.name}: ${pack.summary}`).join('\n')}\n</knowledge-index>`
        : '';
      // (the project's own chat: what Relay has left the owner in it, so its agent can say what Relay suggested)
      return [deps.preambleFor?.(session) ?? '', index, rt.projectChats.told(session.id) ?? ''].filter(Boolean).join('\n\n') || undefined;
    },
    instructionsFor: (session) => deps.preambleFor?.(session),
    asideFor: (session) => rt.projectChats.untold(session.id),
    // (a slice's question is one question, however many cards show it: answering one answers them all)
    twinsOf: (sessionId, item) => rt.sliceQuestions.twins(sessionId, item),
    // (a chat of another Relay home's, in a store copied from it, never continues that Relay's conversation, nor starts in its copies)
    home: { home: rt.relayHome, owns: (session) => ownsChat(rt, session), othersCopy: (folder) => inOthersCopy(rt, folder) },
    uploadsDir: projectUploadsDir,
    // (Antigravity asks before it acts when isolated to Relay's own `relay-read-only` CLI dir, or when its own setting says so)
    keepsReadOnly: (runnerKind, session) => {
      if (runnerKind !== 'antigravity') {
        return true;
      }
      const launch = session ? deps.launchFor?.(session) : undefined;
      if (canIsolateAntigravityReadOnly(launch) && ensureAntigravityReadOnlySettings(deps.antigravitySettings)) {
        return true;
      }
      if (antigravityHoldsReadOnly(antigravityToolPermission(deps.antigravitySettings))) {
        return true;
      }
      rt.health.note({ kind: 'agent_guard', severity: 'warning', what: 'Antigravity is set to always proceed, so Relay cannot keep its read-only chats from writing; Lead and reviewers run elsewhere.', count: 1, ids: [] }, rt.now());
      return false;
    },
    // (for an agent started fresh in a chat: the roadmap and where each slice stands, as its own tool would read it)
    stateFor: (session) => roadmapOf((session.worktreeId ? rt.worktrees?.get(session.worktreeId)?.repoRoot : undefined) ?? session.cwd ?? undefined),
    mcpServersFor: (session) => [
      ...(deps.mcpServersFor?.(session) ?? []),
      ...(deps.mcpServer && rt.toolServer.listening
        ? (() => {
            // (its list of tools is written now, before the session request that names it, and removed with the chat's processes)
            const tools = handToolList(rt, log, session.id);
            // (its pid is recorded when it says hello: it carries this home as everything Relay starts does, since an AI
            // tool may start it with only a few of its own variables)
            return [{ name: 'relay', command: deps.mcpServer.command, args: [deps.mcpServer.script], env: { ...(deps.mcpServer.env ?? {}), RELAY_URL: rt.toolServer.url, RELAY_TOKEN: rt.toolServer.token, RELAY_CALLER: session.id, ...(tools ? { RELAY_TOOLS: tools } : {}), [STARTED_BY]: rt.relayHome } }];
          })()
        : []),
    ],
    adapterFor: (session, sink) => {
      // (a start command being tried for a tool is used for Relay's own chat on it, and for nothing else)
      const trial = rt.journal.isInternal(session.id) ? rt.trials.get(session.agentName) : undefined;
      const usual = deps.launchFor?.(session);
      // (started the same way as the tool's usual command: through the same kind of shell)
      const launch = trial ? { ...trial, shell: usual?.shell ?? ('login' as const), nativeSubagents: true } : usual;
      if (!launch) {
        throw new Error(`No runner is configured for ${session.agentName}.`);
      }
      const wanted = deps.settingsFor?.(session);
      const readOnly = (() => {
        // (a chat asked only to look is read only in its runner's own terms as well)
        if (rt.journal.getSession(session.id)?.runner?.lookOnly) {
          return true;
        }
        // (nor is one given work that changes files, whatever its agent usually may do)
        if (rt.journal.getSession(session.id)?.runner?.mayChange) {
          return false;
        }
        // (nor does any chat change files in the project folder of a project on the new core)
        if (rt.newCore.looksOnly(session)) {
          return true;
        }
        return wanted?.access === 'read' || (wanted?.access === undefined && wanted?.readOnly === true);
      })();
      const askOnly = !readOnly && (wanted?.access === 'ask' || (wanted?.access === undefined && deps.permissions?.() === 'ask'));
      if (session.runnerKind === 'antigravity' && !rt.journal.isInternal(session.id) && !readOnly) {
        upgradeAntigravityReadOnlyHookIfPresent(deps.antigravitySettings);
      }
      const isolatedLaunch = session.runnerKind === 'antigravity' && !rt.journal.isInternal(session.id) && (readOnly || askOnly) ? isolateAntigravityReadOnly(launch, deps.antigravitySettings, { readOnly }) : launch;
      // Grant Antigravity sessions (both read-only Lead and writable workers) workspace visibility into staged uploads
      const effectiveLaunch = (() => {
        if (session.runnerKind !== 'antigravity' || rt.journal.isInternal(session.id) || !projectUploadsDir || !isolatedLaunch.args.includes('acp')) {
          return isolatedLaunch;
        }
        try {
          fs.mkdirSync(projectUploadsDir, { recursive: true, mode: 0o700 });
        } catch {
          return isolatedLaunch;
        }
        return { ...isolatedLaunch, args: [...isolatedLaunch.args, '--add-dir', projectUploadsDir] };
      })();
      return new AcpAdapter({
        sessionId: session.id,
        launch: { ...effectiveLaunch, env: agentEnv(rt, session, effectiveLaunch.env) },
        nativeSubagents: effectiveLaunch.nativeSubagents,
        readOnly,
        dialect: dialectFor(session.runnerKind),
        spawner,
        registry: rt.processes,
        sink,
        log,
        clientInfo: deps.clientInfo ?? { name: 'relay', version: '0.0.0' },
        resumeBusyWaitMs: deps.timing?.resumeBusyWaitMs,
        onNotification: (method, params) => {
          rt.usage.notification(session.runnerKind, method, params);
          // Who is signed in, when the tool says: kept in memory only, shown on its subscription, never logged
          const status = method === '_auth/status_update' ? (params.authStatus as { label?: unknown; account?: { email?: unknown; plan?: unknown } } | undefined) : undefined;
          if (status) {
            const text = (value: unknown) => (typeof value === 'string' && value ? value : null);
            const account = { label: text(status.label), email: text(status.account?.email), plan: text(status.account?.plan) };
            rt.signedIn.set(session.runnerKind, account);
            rt.shareReading({ kind: 'account', runnerKind: session.runnerKind, account });
          }
        },
      });
    },
  };
}
