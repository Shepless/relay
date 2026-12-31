import { TRIGGER_EVENT_KINDS, type TriggerEventKind } from '@relay-v3/contract';
import { DomainEventsStore, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import type { ArchitectureService } from '../architecture/service';
import type { EventFacts, TriggerReceiver } from '../views/triggers-view';
import { leadListener } from './lead';
import type { Listeners, Subscription } from './subscription';

type Fact = Parameters<Subscription['prepare']>[0]['fact'];
export const triggerReceiver = Symbol('project trigger receiver');
// The runner and dispatcher share one project connection. Keep their binding local to its lifetime.
export type ProjectConnection = SqlConnection & {
  [triggerReceiver]?: { receiver: TriggerReceiver; store?: DomainEventsStore };
};

// Only the original objective fields cross into a thinking workflow.
function baselineContext({ payload }: Fact): EventFacts | null {
  const { commit, command, exitCode } = payload;
  if (typeof commit !== 'string' || (command != null && typeof command !== 'string') ||
    (exitCode != null && typeof exitCode !== 'number')) return null;
  return { commit, command: command ?? null, exitCode: exitCode ?? null };
}

function releaseContext({ payload, subject }: Fact): EventFacts | null {
  const { milestoneIds, version } = payload;
  if (version != null && typeof version !== 'string') return null;
  const ids = Array.isArray(milestoneIds) && milestoneIds.every(id => typeof id === 'string') ? milestoneIds.join(',') : milestoneIds;
  return typeof ids === 'string' ? { releaseId: subject, milestoneIds: ids, version: version ?? null } : null;
}

function context(fact: Fact): EventFacts | null {
  const { kind, payload, occurredAt } = fact;
  switch (kind) {
    case 'baseline.failed': return baselineContext(fact);
    case 'preview.unhealthy':
      return typeof payload.detail === 'string' && occurredAt <= 8.64e15
        ? { detail: payload.detail, at: new Date(occurredAt).toISOString() } : null;
    case 'release.shipped': return releaseContext(fact);
    default: return null;
  }
}

function triggerListener(triggers: TriggerReceiver, kind: TriggerEventKind): Subscription {
  return {
    revision: id => triggers.revision(id, kind),
    async prepare({ destination, fact, signal }) {
      const facts = context(fact);
      if (!facts) return 'dead';
      return () => signal.aborted ? 'skipped' : triggers.accept(destination, kind, facts);
    },
  };
}

export function listeners(conn: ProjectConnection, blobs: BlobStore, architecture?: Pick<ArchitectureService, 'auditSubscription'>): Listeners {
  const result = new Map<Parameters<Listeners['get']>[0], Subscription>([['lead', leadListener(conn, blobs)]]);
  const binding = conn[triggerReceiver];
  if (binding) {
    binding.store = new DomainEventsStore(conn, blobs);
    for (const kind of TRIGGER_EVENT_KINDS) result.set(`trigger:${kind}`, triggerListener(binding.receiver, kind));
  }
  if (architecture) {
    for (const event of ['milestone_completed', 'release_shipped'] as const) {
      result.set(`audit:${event}`, architecture.auditSubscription(event));
    }
  }
  return result;
}
