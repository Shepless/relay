import type { LimitStop } from '../shared/contracts/dashboard';
import type { Changes } from './changes/Changes';
import type { LookCopies } from './core/lookCopy';
import type { Upkeep } from './knowledge/Upkeep';
import type { Orchestrator } from './orchestration/Orchestrator';
import type { SharedReading } from './runtimeTypes';
import type { ProjectChats } from './sessions/ProjectChats';
import type { SessionManager } from './sessions/SessionManager';
import type { JournalStore } from './store/JournalStore';
import type { OrchestrationStore } from './store/OrchestrationStore';
import type { Outcome, StoreCore } from './store/StoreCore';
import type { UsageService } from './usage/UsageService';

/** The members of `Runtime` its request groups (`requests/`) reach. */
export interface RuntimeHost {
  readonly journal: JournalStore;
  readonly orchestration: OrchestrationStore;
  readonly sessions: SessionManager;
  readonly changes: Changes;
  readonly orchestrator: Orchestrator;
  readonly usage: UsageService;
  readonly upkeep: Upkeep;
  readonly relayHome: string;
  readonly core: StoreCore;
  readonly projectChats: ProjectChats;
  readonly lookCopies: LookCopies;
  readonly trials: Map<string, { command: string; args: string[]; env?: Record<string, string> }>;
  readonly quietStart: boolean;
  readonly othersStore: boolean;
  shareReading: (reading: SharedReading) => void;
  now(): number;
  closeFinishedJobs(sessionId?: string): number;
  settleChat(sessionId: string, line: string): boolean;
  limitStops(): LimitStop[];
  dismissNeed(input: { sessionId: string; questionId?: string; gateId?: string }, by: 'owner' | 'lead'): Outcome<{ dismissed: true }>;
}
