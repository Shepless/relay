import type { Changes } from './changes/Changes';
import type { Orchestrator } from './orchestration/Orchestrator';
import type { ProjectChats } from './sessions/ProjectChats';
import type { SessionManager } from './sessions/SessionManager';
import type { JournalStore } from './store/JournalStore';
import type { Outcome, StoreCore } from './store/StoreCore';

/** The members of `Runtime` its request groups (`requests/`) reach. */
export interface RuntimeHost {
  readonly journal: JournalStore;
  readonly sessions: SessionManager;
  readonly changes: Changes;
  readonly orchestrator: Orchestrator;
  readonly relayHome: string;
  readonly core: StoreCore;
  readonly projectChats: ProjectChats;
  dismissNeed(input: { sessionId: string; questionId?: string; gateId?: string }, by: 'owner' | 'lead'): Outcome<{ dismissed: true }>;
}
