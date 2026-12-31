import { TRIGGER_EVENT_KINDS, type ServerToEngine, type TriggerEventKind } from '@relay-v3/contract';
import { DomainEventsStore, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import type { ArchitectureService } from '../architecture/service';
import type { ReleaseRow } from '../release/store';
import type { EventFacts, TriggerReceiver } from '../views/triggers-view';
import { leadListener } from './lead';
import type { Listeners, Subscription } from './subscription';

type Fact = Parameters<Subscription['prepare']>[0]['fact'];
type PreviewPage = Extract<ServerToEngine, { type: 'handoff.previews' }>['failures'];
type Destinations = Parameters<DomainEventsStore['record']>[1];
type RecordFact = (targets: Destinations) => string;

type TriggerTargets = { targets(kind: TriggerEventKind): Destinations };

export const triggerReceiver = Symbol('project trigger receiver');
// The runner and dispatcher share one project connection. Keep their binding local to its lifetime.
export type ProjectConnection = SqlConnection & {
  [triggerReceiver]?: { receiver: TriggerReceiver & TriggerTargets };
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
    for (const kind of TRIGGER_EVENT_KINDS) result.set(`trigger:${kind}`, triggerListener(binding.receiver, kind));
  }
  if (architecture) {
    for (const event of ['milestone_completed', 'release_shipped'] as const) {
      result.set(`audit:${event}`, architecture.auditSubscription(event));
    }
  }
  return result;
}

export function releaseWriter(conn: SqlConnection, blobs: BlobStore, triggers: TriggerTargets) {
  const store = new DomainEventsStore(conn, blobs);
  return (release: ReleaseRow, milestoneIds: readonly string[]): void => {
    const source = {
      expected: release.idempotencyKey,
      current: () => conn.prepare("SELECT idempotency_key FROM releases WHERE id = ? AND state = 'released'")
        .get(release.id)?.idempotency_key as string | undefined ?? null,
    };
    store.withPrepared({
      kind: 'release.shipped', subject: release.id, occurrence: 'ship', occurredAt: Date.now(), schemaVersion: 1,
      payload: { milestoneIds, version: release.version },
    }, source, record => conn.transaction(() => record(triggers.targets('release_shipped'))));
  };
}

function previewTargets(conn: ProjectConnection) {
  const targets = conn[triggerReceiver]?.receiver.targets('preview_unhealthy') ?? [];
  const starts = conn.prepare(`SELECT t.id, coalesce(a.created_at, t.created_at) AS since
    FROM json_each(?) j JOIN workflow_triggers t ON t.id = j.value
    LEFT JOIN standing_consents a ON a.key = 'preview:activation:' || t.id AND a.value = CAST(t.rowid AS TEXT)`)
    .all(JSON.stringify(targets.map(t => t.destination)));
  const since = new Map(starts.map(row => [String(row.id), Number(row.since)]));
  return (at: number) => targets.filter(t => since.get(t.destination)! <= at);
}

// Configuration revisions move on edits and re-enabling. Keep their start time in the
// same write, since a run also updates updated_at without starting a new subscription.
export function previewImporter(conn: ProjectConnection, blobs: BlobStore) {
  conn.db.exec(`
    CREATE TEMP TRIGGER IF NOT EXISTS preview_activation AFTER UPDATE ON main.workflow_triggers
    WHEN NEW.rowid <> OLD.rowid AND NEW.enabled = 1 AND NEW.event_kind = 'preview_unhealthy' BEGIN
      INSERT OR REPLACE INTO standing_consents (key, label, value, created_at)
        VALUES ('preview:activation:' || NEW.id, 'Preview trigger revision', NEW.rowid, NEW.updated_at);
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS preview_removed AFTER DELETE ON main.workflow_triggers BEGIN
      DELETE FROM standing_consents WHERE key = 'preview:activation:' || OLD.id;
    END;
  `);
  const store = new DomainEventsStore(conn, blobs);
  const accepted = () => Number(conn.prepare("SELECT value FROM standing_consents WHERE key = 'preview:through'").get()?.value ?? 0);

  return (failures: PreviewPage): void => {
    const through = accepted();
    const pending = failures.filter(failure => failure.sequence > through);
    const last = pending.at(-1);
    if (!last) return;

    const records: RecordFact[] = [];
    let current: number;
    const source = { expected: through, current: () => current };
    const commit = () => conn.transaction(() => {
      current = accepted();
      const targetsAt = previewTargets(conn);
      records.forEach((write, i) => write(targetsAt(pending[i]!.occurredAt)));
      conn.prepare(`INSERT OR REPLACE INTO standing_consents (key, label, value, created_at)
        VALUES ('preview:through', 'Last accepted preview failure', ?, ?)`).run(String(last.sequence), last.occurredAt);
    });

    // Nest at most one IPC page of preparations to keep overflow blobs pinned through commit.
    function prepare(index: number): void {
      const failure = pending[index];
      if (!failure) return commit();
      const { sequence, occurredAt, detail } = failure;
      store.withPrepared({
        kind: 'preview.unhealthy', subject: 'preview', occurrence: String(sequence), occurredAt, schemaVersion: 1, payload: { detail },
      }, source, record => {
        records.push(record);
        prepare(index + 1);
      });
    }
    prepare(0);
  };
}
