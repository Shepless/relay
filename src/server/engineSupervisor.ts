import { type VirtualPortEnvelope } from '../app/engine/parentTransport';
import { listProjects, type ProjectEntry } from '../app/projectList';
import { EngineCoordinator } from '../app/supervisorCore';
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
import { handleChildIpcError, handleEngineMessage, startEngine } from './engineStart';
import { closeAll, restartProjectEngine, stopEngineChild, stopProjectEngine } from './engineStop';
import { type EngineSupervisorOptions, type ManagedEngine } from './engineSupervisorTypes';
import { RecentRequestIds } from './recentRequestIds';

export { RecentRequestIds } from './recentRequestIds';
export { GLOBAL_ENGINE_ID } from './engineSupervisorTypes';
export type { EngineSupervisorHost, EngineSupervisorOptions, ManagedEngine, SupervisorHooks } from './engineSupervisorTypes';

export class EngineSupervisor {
  readonly engines = new Map<string, ManagedEngine>();
  readonly recentSendIds = new RecentRequestIds(200);
  activePreviewProjectId: string | null;

  readonly coordinator: EngineCoordinator<ManagedEngine>;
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
        handleChildIpcError(this, 'engine IPC send failed', engineLabel, err);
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

  stopProjectEngine(id: string): Promise<boolean> {
    return stopProjectEngine(this, id);
  }

  restartProjectEngine(id: string): Promise<{ ok: boolean; message: string }> {
    return restartProjectEngine(this, id);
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
    return startEngine(this, entry, adding);
  }

  closeAll(): Promise<void> {
    return closeAll(this);
  }

  stopEngineChild(engine: ManagedEngine): Promise<void> {
    return stopEngineChild(this, engine);
  }
  handleEngineMessage(engine: ManagedEngine, raw: unknown): void {
    handleEngineMessage(this, engine, raw);
  }
}
