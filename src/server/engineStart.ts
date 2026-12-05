import { fork } from 'node:child_process';
import * as path from 'node:path';
import { isVirtualPortEnvelope } from '../app/engine/parentTransport';
import { type CachedReading } from '../app/main/readingsCache';
import { type ProjectEntry } from '../app/projectList';
import { recordEngineCrash } from '../app/supervisorCore';
import { type WarmChat } from '../app/warmChats';
import { THEMES, type Theme } from '../shared/contracts/webviewProtocol';
import { NOTIFICATION_EVENT_KEYS, type NotificationEvent } from '../shared/notifications';
import { takeOutEngine } from './engineStop';
import { GLOBAL_ENGINE_ID, type EngineSupervisorHost, type ManagedEngine } from './engineSupervisorTypes';
import { parseLoopbackTarget } from './previewProxy';

const BENIGN_IPC_ERROR_CODES = new Set(['EPIPE', 'ERR_IPC_CHANNEL_CLOSED', 'ECONNRESET']);

export function startEngine(sup: EngineSupervisorHost, entry: ProjectEntry | null, adding = false): ManagedEngine {
  const engineKey = entry ? entry.id : GLOBAL_ENGINE_ID;
  const engineLabel = entry ? entry.name : 'global';
  const existing = sup.engines.get(engineKey);
  if (existing && existing.child.connected && !existing.child.killed) {
    return existing;
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    RELAY_APP_VERSION: sup.opts.version,
    RELAY_APP_RESOURCES: sup.opts.installRoot,
    RELAY_SERVER_MODE: '1',
    ...(sup.opts.relayHomeOverride ? { RELAY_HOME: sup.opts.relayHomeOverride } : {}),
  };
  if (entry) {
    env.RELAY_APP_PROJECT = entry.root;
    delete env.RELAY_APP_GLOBAL_ONLY;
  } else {
    delete env.RELAY_APP_PROJECT;
    env.RELAY_APP_GLOBAL_ONLY = '1';
  }
  if (adding && entry) {
    env.RELAY_APP_ADDING = '1';
  } else {
    delete env.RELAY_APP_ADDING;
  }
  const child = fork(sup.opts.engineEntry, [], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  child.on('error', (err) => {
    handleChildIpcError(sup, 'engine child error', engineLabel, err);
  });
  const engine: ManagedEngine = {
    key: engineKey,
    entry,
    child,
    up: false,
    startingPhase: entry ? 'Starting project engine…' : 'Starting global AI tools…',
    needs: existing?.needs ?? null,
    kinds: existing?.kinds ?? {},
    working: 0,
    problem: null,
    crashes: existing?.crashes ?? [],
    ports: new Map(),
  };
  sup.engines.set(engineKey, engine);

  child.on('message', (data) => handleEngineMessage(sup, engine, data));
  child.stdout?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8').trim();
    if (text) {
      sup.opts.log('info', `engine[${engineLabel}] stdout: ${text.slice(0, 300)}`);
    }
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8').trim();
    if (text) {
      sup.opts.log('warn', `engine[${engineLabel}] stderr: ${text.slice(0, 300)}`);
    }
  });
  child.on('exit', (code, signal) => {
    sup.coordinator.forgetEngine(engine);
    sup.recentSendIds.clearPorts(engine.ports.keys());
    engine.ports.clear();
    engine.up = false;
    engine.startingPhase = null;
    engine.working = 0;
    pickReader(sup);
    if (sup.closing || sup.engines.get(engineKey) !== engine) {
      return;
    }
    const crash = recordEngineCrash(engine.crashes);
    engine.crashes = crash.next;
    if (crash.crashedOut) {
      engine.problem = `The engine stopped repeatedly (exit ${code ?? signal ?? 'unknown'}).`;
      sup.opts.log('warn', 'engine crash-looped', { project: engineLabel, code, signal });
      sup.opts.hooks.onProjectsChanged();
      return;
    }
    sup.opts.log('warn', 'engine exited; restarting in 500ms', { project: engineLabel, code, signal });
    engine.restartTimer = setTimeout(() => {
      if (!sup.closing && sup.engines.get(engineKey) === engine) {
        const restarted = sup.startEngine(entry);
        sup.opts.hooks.onEngineRestarted(engineKey, restarted);
        sup.opts.hooks.onProjectsChanged();
      }
    }, 500);
  });

  sup.coordinator.replayReadingsTo(engine);
  sup.safeSend(engine, { type: 'shown', shown: sup.opts.hooks.hasActiveClients() });
  sup.broadcastAttended();
  return engine;
}

export function handleChildIpcError(sup: EngineSupervisorHost, context: string, engineLabel: string, err: Error | null | undefined): void {
  if (!err) {
    return;
  }
  const code = (err as NodeJS.ErrnoException).code;
  if (code && BENIGN_IPC_ERROR_CODES.has(code)) {
    return;
  }
  sup.opts.log('warn', context, {
    project: engineLabel,
    ...(code ? { code } : {}),
    message: err instanceof Error ? err.message : String(err),
  });
}

export function pickReader(sup: EngineSupervisorHost): void {
  const all = [...sup.engines.values()];
  const preferred = all.filter((one) => one.entry !== null);
  sup.coordinator.pickReader(preferred, all);
}

export function handleEngineMessage(sup: EngineSupervisorHost, engine: ManagedEngine, raw: unknown): void {
  if (isVirtualPortEnvelope(raw)) {
    if (raw.__vport === 'msg') {
      sup.recentSendIds.recordResponse(raw.portId, raw.data);
      engine.ports.get(raw.portId)?.(raw.data);
    }
    return;
  }
  if (!raw || typeof raw !== 'object') {
    return;
  }
  const msg = raw as Record<string, unknown>;
  const engineName = engine.entry?.name ?? 'global';
  if (msg.type === 'engine' && msg.state === 'starting' && typeof msg.phase === 'string') {
    engine.startingPhase = msg.phase;
    sup.opts.hooks.onProjectsChanged();
  } else if (msg.type === 'engine' && msg.state === 'ready') {
    engine.up = true;
    engine.startingPhase = null;
    engine.problem = null;
    pickReader(sup);
    sup.opts.hooks.onProjectsChanged();
    sup.broadcastAttended();
  } else if (msg.type === 'engine' && (msg.state === 'locked' || msg.state === 'failed')) {
    engine.up = false;
    engine.startingPhase = null;
    engine.problem =
      msg.state === 'locked'
        ? `Another Relay (process ${String(msg.heldBy ?? '?')}) has this project open. Quit that one first.`
        : `It stopped with: ${String(msg.message ?? 'an unknown error')}.`;
    sup.opts.hooks.onProjectsChanged();
  } else if (msg.type === 'needs' && typeof msg.count === 'number') {
    engine.needs = msg.count;
    engine.kinds = msg.kinds && typeof msg.kinds === 'object' ? (msg.kinds as Record<string, number>) : {};
    engine.up = true;
    engine.startingPhase = null;
    engine.problem = null;
    sup.opts.hooks.onProjectsChanged();
  } else if (msg.type === 'working' && typeof msg.count === 'number') {
    engine.working = msg.count;
    sup.opts.hooks.onProjectsChanged();
    sup.broadcastAttended();
  } else if (msg.type === 'reading' && msg.reading && typeof msg.reading === 'object') {
    sup.coordinator.shareReading(msg.reading as CachedReading, engine, sup.engines.values());
  } else if (msg.type === 'sharedTeamChanged') {
    sup.broadcastSharedTeamChanged(engine);
  } else if (msg.type === 'warm' && Array.isArray(msg.chats)) {
    const valid = (msg.chats as { id?: unknown; lastActivity?: unknown }[]).filter(
      (chat) => typeof chat.id === 'string' && typeof chat.lastActivity === 'number',
    ) as WarmChat[];
    sup.coordinator.recordWarm(engine, valid);
  } else if (msg.type === 'testSlot' && typeof msg.id === 'number') {
    const label = typeof msg.label === 'string' ? msg.label : engineName;
    sup.coordinator.handleTestSlot(engine, msg.id, msg.op, label, engineName);
  } else if (msg.type === 'prefs' && typeof msg.theme === 'string' && (THEMES as readonly string[]).includes(msg.theme)) {
    sup.opts.hooks.onThemeChanged(msg.theme as Theme);
  } else if (msg.type === 'openExternal' && typeof msg.url === 'string') {
    const parsed = parseLoopbackTarget(msg.url);
    const url =
      parsed && engine.entry
        ? sup.opts.previewHost
          ? `https://${sup.opts.previewHost}${parsed.pathname}${parsed.search}`
          : `/preview/${encodeURIComponent(engine.entry.id)}${parsed.pathname}${parsed.search}`
        : msg.url;
    if (engine.entry) {
      sup.activePreviewProjectId = engine.entry.id;
    }
    sup.opts.hooks.onOpenUrl(engine.key, url);
  } else if (msg.type === 'pickFiles' && typeof msg.id === 'number') {
    sup.safeSend(engine, { type: 'mainAnswer', id: msg.id, value: [] });
  } else if (msg.type === 'removeProject') {
    const deleteData = msg.deleteData === true;
    const said = typeof msg.said === 'string' ? msg.said : undefined;
    void takeOutEngine(sup, engine, deleteData, said);
  } else if (msg.type === 'browser' && typeof msg.path === 'string' && path.isAbsolute(msg.path)) {
    const fileUrl = `/api/file${msg.path.startsWith('/') ? '' : '/'}${msg.path.split('/').map(encodeURIComponent).join('/')}`;
    sup.opts.hooks.onOpenUrl(engine.key, fileUrl);
  } else if (msg.type === 'notify' && typeof msg.title === 'string') {
    const title = msg.title;
    const body = typeof msg.body === 'string' ? msg.body : '';
    const key = typeof msg.key === 'string' ? msg.key : undefined;
    const event =
      typeof msg.event === 'string' && (NOTIFICATION_EVENT_KEYS as readonly string[]).includes(msg.event)
        ? (msg.event as NotificationEvent)
        : undefined;
    let notifyUrl = engine.entry ? `/p/${encodeURIComponent(engine.entry.id)}` : '/';
    const open =
      msg.open && typeof msg.open === 'object'
        ? (msg.open as { kind?: unknown; sessionId?: unknown; specPath?: unknown; milestoneId?: unknown })
        : undefined;
    if (engine.entry && open?.kind === 'chat' && typeof open.sessionId === 'string' && open.sessionId) {
      notifyUrl = `/p/${encodeURIComponent(engine.entry.id)}/chats/${encodeURIComponent(open.sessionId)}`;
    } else if (engine.entry && open?.kind === 'slice' && typeof open.specPath === 'string' && open.specPath) {
      notifyUrl = `/p/${encodeURIComponent(engine.entry.id)}/roadmap?slice=${encodeURIComponent(open.specPath)}&tab=overview`;
    } else if (engine.entry && open?.kind === 'preview') {
      notifyUrl = `/p/${encodeURIComponent(engine.entry.id)}/preview`;
    } else if (engine.entry && open?.kind === 'milestone' && typeof open.milestoneId === 'string' && open.milestoneId) {
      notifyUrl = `/p/${encodeURIComponent(engine.entry.id)}/roadmap?milestone=${encodeURIComponent(open.milestoneId)}`;
    }
    sup.opts.hooks.onNotify({
      title,
      body,
      tag: key ? `relay:${engine.key}:${key}` : `relay:${engine.key}`,
      url: notifyUrl,
      ...(event ? { event } : {}),
    });
  }
}
