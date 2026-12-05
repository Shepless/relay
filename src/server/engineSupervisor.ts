import { fork } from 'node:child_process';
import * as path from 'node:path';
import { type VirtualPortEnvelope, isVirtualPortEnvelope } from '../app/engine/parentTransport';
import { type CachedReading } from '../app/main/readingsCache';
import { forgetProjectData, listProjects, rememberRemoved, removeProject, type ProjectEntry } from '../app/projectList';
import { EngineCoordinator, recordEngineCrash } from '../app/supervisorCore';
import { type WarmChat } from '../app/warmChats';
import { THEMES, type Theme } from '../shared/contracts/webviewProtocol';
import { NOTIFICATION_EVENT_KEYS, type NotificationEvent } from '../shared/notifications';
import {
  addProjectFolder,
  engineStats,
  findFallbackEngineId,
  health,
  listProjectStoreBackups,
  previewStatus,
  projectsSnapshot,
  restoreProjectStoreBackup,
  selectActivePreview,
} from './engineOps';
import { GLOBAL_ENGINE_ID, type EngineSupervisorOptions, type ManagedEngine } from './engineSupervisorTypes';
import { parseLoopbackTarget } from './previewProxy';
import { RecentRequestIds } from './recentRequestIds';

export { RecentRequestIds } from './recentRequestIds';
export { GLOBAL_ENGINE_ID } from './engineSupervisorTypes';
export type { EngineSupervisorHost, EngineSupervisorOptions, ManagedEngine, SupervisorHooks } from './engineSupervisorTypes';

const BENIGN_IPC_ERROR_CODES = new Set(['EPIPE', 'ERR_IPC_CHANNEL_CLOSED', 'ECONNRESET']);

export class EngineSupervisor {
  readonly engines = new Map<string, ManagedEngine>();
  readonly recentSendIds = new RecentRequestIds(200);
  activePreviewProjectId: string | null;

  private readonly coordinator: EngineCoordinator<ManagedEngine>;
  private nextPortSeq = 1;
  lastSaid: { at: number; text: string } | undefined;
  closing = false;

  constructor(readonly opts: EngineSupervisorOptions) {
    this.activePreviewProjectId = opts.withRelayHome(() => listProjects())[0]?.id ?? null;
    this.coordinator = new EngineCoordinator<ManagedEngine>(
      (engine, msg) => this.safeSend(engine, msg),
      () => opts.readHomeSettings()['tests.runsAtOnce'],
    );
  }

  startInitial(): void {
    if (!this.opts.spawnEngines) {
      return;
    }
    const listed = this.opts.withRelayHome(() => listProjects());
    if (listed.length > 0) {
      for (const entry of listed) {
        this.startEngine(entry);
      }
    } else {
      this.startEngine(null);
    }
  }

  safeSend(engine: ManagedEngine | undefined, message: unknown): boolean {
    if (!engine || !engine.child.connected || engine.child.killed) {
      return false;
    }
    const engineLabel = engine.entry?.name ?? 'global';
    try {
      const sent = engine.child.send(message as Record<string, unknown>, (err) => {
        this.handleChildIpcError('engine IPC send failed', engineLabel, err);
      });
      return sent !== false;
    } catch {
      return false;
    }
  }

  setShown(shown: boolean): void {
    for (const eng of this.engines.values()) {
      this.safeSend(eng, { type: 'shown', shown });
    }
  }

  broadcastAttended(): void {
    const anyWorking = [...this.engines.values()].some((one) => one.working > 0);
    const attended = this.opts.hooks.hasActiveClients() || anyWorking;
    for (const one of this.engines.values()) {
      this.safeSend(one, { type: 'attended', attended });
    }
  }

  /** Propagates a shared-agent change (~/.relay/agents) to all other loaded project engines. */
  broadcastSharedTeamChanged(source?: ManagedEngine): void {
    for (const other of this.engines.values()) {
      if (other !== source) {
        this.safeSend(other, { type: 'sharedTeamChanged' });
      }
    }
    if (source) {
      this.opts.hooks.onSharedTeamChanged?.(source.key);
    }
  }

  projectsSnapshot(shown: string) {
    return projectsSnapshot(this, shown);
  }

  findFallbackEngineId(): string | null {
    return findFallbackEngineId(this);
  }

  openVirtualPort(engine: ManagedEngine, onData: (data: unknown) => void): string | null {
    const portId = `vp-${this.nextPortSeq++}`;
    engine.ports.set(portId, onData);
    if (!this.safeSend(engine, { __vport: 'open', portId } satisfies VirtualPortEnvelope)) {
      engine.ports.delete(portId);
      return null;
    }
    return portId;
  }

  closeVirtualPort(engine: ManagedEngine | undefined, portId: string | null): void {
    if (!portId) {
      return;
    }
    this.recentSendIds.clearPort(portId);
    if (!engine) {
      return;
    }
    if (engine.ports.delete(portId)) {
      this.safeSend(engine, { __vport: 'close', portId } satisfies VirtualPortEnvelope);
    }
  }

  forwardWithDedupe(
    engine: ManagedEngine | undefined,
    portId: string | null,
    data: unknown,
    replyOnDuplicate: (response: unknown) => void,
  ): void {
    if (!engine || !portId) {
      return;
    }
    let trackedClientReqId: string | null = null;
    let trackedReqId: number | undefined;
    if (
      data &&
      typeof data === 'object' &&
      (data as { type?: unknown }).type === 'request' &&
      (data as { name?: unknown }).name === 'session.send'
    ) {
      const req = data as { id?: number; params?: { clientRequestId?: unknown } };
      const clientReqId = typeof req.params?.clientRequestId === 'string' ? req.params.clientRequestId.trim() : '';
      if (clientReqId) {
        if (this.recentSendIds.dedupe(clientReqId, req.id, replyOnDuplicate)) {
          return;
        }
        trackedClientReqId = clientReqId;
        trackedReqId = req.id;
        this.recentSendIds.track(clientReqId, portId, req.id);
      }
    }
    const sent = this.safeSend(engine, { __vport: 'msg', portId, data } satisfies VirtualPortEnvelope);
    if (!sent && trackedClientReqId) {
      this.recentSendIds.clearPort(portId);
      if (typeof trackedReqId === 'number') {
        replyOnDuplicate({
          type: 'response',
          id: trackedReqId,
          response: { ok: false, error: { code: 'engine_disconnected', issues: ['Engine is not connected.'] } },
        });
      }
    }
  }

  health() {
    return health(this);
  }

  engineStats() {
    return engineStats(this);
  }

  async stopProjectEngine(id: string): Promise<boolean> {
    const existing = this.engines.get(id);
    if (!existing) {
      return false;
    }
    this.engines.delete(id);
    await this.stopEngineChild(existing);
    return true;
  }

  async restartProjectEngine(id: string): Promise<{ ok: boolean; message: string }> {
    const listed = this.opts.withRelayHome(() => listProjects());
    const entry = listed.find((one) => one.id === id);
    if (!entry) {
      return { ok: false, message: 'Project not found.' };
    }
    const existing = this.engines.get(id);
    if (existing) {
      this.engines.delete(id);
      await this.stopEngineChild(existing);
    }
    if (this.opts.spawnEngines && !this.closing) {
      const restarted = this.startEngine(entry);
      this.opts.hooks.onEngineRestarted(id, restarted);
    }
    this.opts.hooks.onProjectsChanged();
    return { ok: true, message: `Restarted ${entry.name} engine.` };
  }

  previewStatus() {
    return previewStatus(this);
  }

  selectActivePreview(id: string): { ok: boolean; activeProjectId: string | null; message: string } {
    return selectActivePreview(this, id);
  }

  listProjectStoreBackups(id: string): { id: string; fromVersion: number; toVersion: number; at: number }[] {
    return listProjectStoreBackups(this, id);
  }

  restoreProjectStoreBackup(id: string, backupId: string): Promise<{ ok: boolean; message: string }> {
    return restoreProjectStoreBackup(this, id, backupId);
  }

  addProjectFolder(folder: string): { ok: true; entry: ProjectEntry } | { ok: false; problem: string } {
    return addProjectFolder(this, folder);
  }

  startEngine(entry: ProjectEntry | null, adding = false): ManagedEngine {
    const engineKey = entry ? entry.id : GLOBAL_ENGINE_ID;
    const engineLabel = entry ? entry.name : 'global';
    const existing = this.engines.get(engineKey);
    if (existing && existing.child.connected && !existing.child.killed) {
      return existing;
    }
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      RELAY_APP_VERSION: this.opts.version,
      RELAY_APP_RESOURCES: this.opts.installRoot,
      RELAY_SERVER_MODE: '1',
      ...(this.opts.relayHomeOverride ? { RELAY_HOME: this.opts.relayHomeOverride } : {}),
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
    const child = fork(this.opts.engineEntry, [], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    child.on('error', (err) => {
      this.handleChildIpcError('engine child error', engineLabel, err);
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
    this.engines.set(engineKey, engine);

    child.on('message', (data) => this.handleEngineMessage(engine, data));
    child.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text) {
        this.opts.log('info', `engine[${engineLabel}] stdout: ${text.slice(0, 300)}`);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text) {
        this.opts.log('warn', `engine[${engineLabel}] stderr: ${text.slice(0, 300)}`);
      }
    });
    child.on('exit', (code, signal) => {
      this.coordinator.forgetEngine(engine);
      this.recentSendIds.clearPorts(engine.ports.keys());
      engine.ports.clear();
      engine.up = false;
      engine.startingPhase = null;
      engine.working = 0;
      this.pickReader();
      if (this.closing || this.engines.get(engineKey) !== engine) {
        return;
      }
      const crash = recordEngineCrash(engine.crashes);
      engine.crashes = crash.next;
      if (crash.crashedOut) {
        engine.problem = `The engine stopped repeatedly (exit ${code ?? signal ?? 'unknown'}).`;
        this.opts.log('warn', 'engine crash-looped', { project: engineLabel, code, signal });
        this.opts.hooks.onProjectsChanged();
        return;
      }
      this.opts.log('warn', 'engine exited; restarting in 500ms', { project: engineLabel, code, signal });
      engine.restartTimer = setTimeout(() => {
        if (!this.closing && this.engines.get(engineKey) === engine) {
          const restarted = this.startEngine(entry);
          this.opts.hooks.onEngineRestarted(engineKey, restarted);
          this.opts.hooks.onProjectsChanged();
        }
      }, 500);
    });

    this.coordinator.replayReadingsTo(engine);
    this.safeSend(engine, { type: 'shown', shown: this.opts.hooks.hasActiveClients() });
    this.broadcastAttended();
    return engine;
  }

  async closeAll(): Promise<void> {
    this.closing = true;
    const live = [...this.engines.values()].filter((one) => {
      if (one.restartTimer) {
        clearTimeout(one.restartTimer);
      }
      return one.child.pid !== undefined && one.child.exitCode === null && one.child.signalCode === null;
    });
    if (live.length) {
      await new Promise<void>((resolve) => {
        let left = live.length;
        const done = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          for (const one of live) {
            if (one.child.exitCode === null) {
              try {
                one.child.kill('SIGKILL');
              } catch {
                // already gone
              }
            }
          }
          resolve();
        }, 7_000);
        for (const one of live) {
          let settled = false;
          const step = () => {
            if (settled) {
              return;
            }
            settled = true;
            if (--left <= 0) {
              done();
            }
          };
          one.child.once('exit', step);
          if (!this.safeSend(one, { type: 'quit' })) {
            step();
          }
        }
      });
    }
    this.engines.clear();
  }

  private handleChildIpcError(context: string, engineLabel: string, err: Error | null | undefined): void {
    if (!err) {
      return;
    }
    const code = (err as NodeJS.ErrnoException).code;
    if (code && BENIGN_IPC_ERROR_CODES.has(code)) {
      return;
    }
    this.opts.log('warn', context, {
      project: engineLabel,
      ...(code ? { code } : {}),
      message: err instanceof Error ? err.message : String(err),
    });
  }

  private pickReader(): void {
    const all = [...this.engines.values()];
    const preferred = all.filter((one) => one.entry !== null);
    this.coordinator.pickReader(preferred, all);
  }

  async stopEngineChild(engine: ManagedEngine): Promise<void> {
    if (engine.restartTimer) {
      clearTimeout(engine.restartTimer);
    }
    this.recentSendIds.clearPorts(engine.ports.keys());
    engine.ports.clear();
    this.coordinator.forgetEngine(engine);
    if (engine.child.pid !== undefined && engine.child.exitCode === null && engine.child.signalCode === null) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          try {
            engine.child.kill('SIGKILL');
          } catch {
            // already gone
          }
          finish();
        }, 7_000);
        engine.child.once('exit', finish);
        if (!this.safeSend(engine, { type: 'quit' })) {
          finish();
        }
      });
    }
    this.coordinator.forgetEngine(engine);
  }

  private async takeOutEngine(engine: ManagedEngine, deleteData: boolean, said?: string): Promise<void> {
    if (!engine.entry || this.engines.get(engine.key) !== engine) {
      return;
    }
    const removedEntry = engine.entry;
    this.engines.delete(engine.key);

    // Wait for the engine child to finish shutting down and close SQLite before deleting project data
    await this.stopEngineChild(engine);

    this.opts.withRelayHome(() => {
      removeProject(removedEntry.id);
      if (deleteData) {
        forgetProjectData(removedEntry.id);
      } else {
        rememberRemoved(removedEntry);
      }
    });
    if (said) {
      this.lastSaid = { at: Date.now(), text: said };
    }

    const remaining = this.opts.withRelayHome(() => listProjects());
    if (this.activePreviewProjectId === removedEntry.id) {
      this.activePreviewProjectId = remaining[0]?.id ?? null;
    }
    if (this.opts.spawnEngines && remaining.length === 0 && !this.closing) {
      this.startEngine(null);
    }
    this.pickReader();

    const nextProjectId = remaining[0]?.id ?? null;
    const nextUrl = nextProjectId ? `/p/${encodeURIComponent(nextProjectId)}` : '/all';
    this.opts.hooks.onProjectRemoved(removedEntry.id, nextProjectId, nextUrl);
    this.opts.hooks.onProjectsChanged();
  }

  private handleEngineMessage(engine: ManagedEngine, raw: unknown): void {
    if (isVirtualPortEnvelope(raw)) {
      if (raw.__vport === 'msg') {
        this.recentSendIds.recordResponse(raw.portId, raw.data);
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
      this.opts.hooks.onProjectsChanged();
    } else if (msg.type === 'engine' && msg.state === 'ready') {
      engine.up = true;
      engine.startingPhase = null;
      engine.problem = null;
      this.pickReader();
      this.opts.hooks.onProjectsChanged();
      this.broadcastAttended();
    } else if (msg.type === 'engine' && (msg.state === 'locked' || msg.state === 'failed')) {
      engine.up = false;
      engine.startingPhase = null;
      engine.problem =
        msg.state === 'locked'
          ? `Another Relay (process ${String(msg.heldBy ?? '?')}) has this project open. Quit that one first.`
          : `It stopped with: ${String(msg.message ?? 'an unknown error')}.`;
      this.opts.hooks.onProjectsChanged();
    } else if (msg.type === 'needs' && typeof msg.count === 'number') {
      engine.needs = msg.count;
      engine.kinds = msg.kinds && typeof msg.kinds === 'object' ? (msg.kinds as Record<string, number>) : {};
      engine.up = true;
      engine.startingPhase = null;
      engine.problem = null;
      this.opts.hooks.onProjectsChanged();
    } else if (msg.type === 'working' && typeof msg.count === 'number') {
      engine.working = msg.count;
      this.opts.hooks.onProjectsChanged();
      this.broadcastAttended();
    } else if (msg.type === 'reading' && msg.reading && typeof msg.reading === 'object') {
      this.coordinator.shareReading(msg.reading as CachedReading, engine, this.engines.values());
    } else if (msg.type === 'sharedTeamChanged') {
      this.broadcastSharedTeamChanged(engine);
    } else if (msg.type === 'warm' && Array.isArray(msg.chats)) {
      const valid = (msg.chats as { id?: unknown; lastActivity?: unknown }[]).filter(
        (chat) => typeof chat.id === 'string' && typeof chat.lastActivity === 'number',
      ) as WarmChat[];
      this.coordinator.recordWarm(engine, valid);
    } else if (msg.type === 'testSlot' && typeof msg.id === 'number') {
      const label = typeof msg.label === 'string' ? msg.label : engineName;
      this.coordinator.handleTestSlot(engine, msg.id, msg.op, label, engineName);
    } else if (msg.type === 'prefs' && typeof msg.theme === 'string' && (THEMES as readonly string[]).includes(msg.theme)) {
      this.opts.hooks.onThemeChanged(msg.theme as Theme);
    } else if (msg.type === 'openExternal' && typeof msg.url === 'string') {
      const parsed = parseLoopbackTarget(msg.url);
      const url =
        parsed && engine.entry
          ? this.opts.previewHost
            ? `https://${this.opts.previewHost}${parsed.pathname}${parsed.search}`
            : `/preview/${encodeURIComponent(engine.entry.id)}${parsed.pathname}${parsed.search}`
          : msg.url;
      if (engine.entry) {
        this.activePreviewProjectId = engine.entry.id;
      }
      this.opts.hooks.onOpenUrl(engine.key, url);
    } else if (msg.type === 'pickFiles' && typeof msg.id === 'number') {
      this.safeSend(engine, { type: 'mainAnswer', id: msg.id, value: [] });
    } else if (msg.type === 'removeProject') {
      const deleteData = msg.deleteData === true;
      const said = typeof msg.said === 'string' ? msg.said : undefined;
      void this.takeOutEngine(engine, deleteData, said);
    } else if (msg.type === 'browser' && typeof msg.path === 'string' && path.isAbsolute(msg.path)) {
      const fileUrl = `/api/file${msg.path.startsWith('/') ? '' : '/'}${msg.path.split('/').map(encodeURIComponent).join('/')}`;
      this.opts.hooks.onOpenUrl(engine.key, fileUrl);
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
      this.opts.hooks.onNotify({
        title,
        body,
        tag: key ? `relay:${engine.key}:${key}` : `relay:${engine.key}`,
        url: notifyUrl,
        ...(event ? { event } : {}),
      });
    }
  }
}
