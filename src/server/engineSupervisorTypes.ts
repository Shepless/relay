import { type ChildProcess } from 'node:child_process';
import { type ProjectEntry } from '../app/projectList';
import { type EngineCoordinator } from '../app/supervisorCore';
import { type Theme } from '../shared/contracts/webviewProtocol';
import { type NotificationEvent } from '../shared/notifications';
import { type RecentRequestIds } from './recentRequestIds';

export const GLOBAL_ENGINE_ID = '__global__';

export interface ManagedEngine {
  key: string;
  entry: ProjectEntry | null;
  child: ChildProcess;
  up: boolean;
  startingPhase: string | null;
  needs: number | null;
  kinds: Record<string, number>;
  working: number;
  problem: string | null;
  crashes: number[];
  restartTimer?: ReturnType<typeof setTimeout>;
  ports: Map<string, (data: unknown) => void>;
}

export interface SupervisorHooks {
  onProjectsChanged(): void;
  onThemeChanged(theme: Theme): void;
  onOpenUrl(engineKey: string, url: string): void;
  onNotify(payload: { title: string; body: string; tag: string; url: string; event?: NotificationEvent }): void;
  onEngineRestarted(engineKey: string, engine: ManagedEngine): void;
  onProjectAdded(entry: ProjectEntry): void;
  onProjectRemoved(removedId: string, nextProjectId: string | null, nextUrl: string): void;
  onSharedTeamChanged?(sourceEngineKey: string): void;
  hasActiveClients(): boolean;
  clientCount(): number;
}

export interface EngineSupervisorOptions {
  installRoot: string;
  engineEntry: string;
  homeDir: string;
  relayHomeOverride?: string;
  version: string;
  previewHost: string;
  spawnEngines: boolean;
  startedAt: number;
  withRelayHome<T>(fn: () => T): T;
  readHomeSettings(): Record<string, unknown>;
  log(level: 'info' | 'warn', message: string, facts?: Record<string, unknown>): void;
  hooks: SupervisorHooks;
}

/** The members of `EngineSupervisor` that the functions in `engineOps.ts`, `engineStart.ts` and `engineStop.ts` reach. */
export interface EngineSupervisorHost {
  readonly engines: Map<string, ManagedEngine>;
  readonly recentSendIds: RecentRequestIds;
  readonly coordinator: EngineCoordinator<ManagedEngine>;
  activePreviewProjectId: string | null;
  readonly opts: EngineSupervisorOptions;
  lastSaid: { at: number; text: string } | undefined;
  closing: boolean;
  safeSend(engine: ManagedEngine | undefined, message: unknown): boolean;
  broadcastAttended(): void;
  broadcastSharedTeamChanged(source?: ManagedEngine): void;
  startEngine(entry: ProjectEntry | null, adding?: boolean): ManagedEngine;
  stopEngineChild(engine: ManagedEngine): Promise<void>;
}
