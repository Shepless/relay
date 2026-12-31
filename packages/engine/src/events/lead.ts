import { eventPolicy } from '@relay-v3/contract';
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { keepMail, leadTarget } from '../pipeline/mail';
import { primaryLead } from '../views/primary-lead';
import type { Subscription } from './subscription';

/** Capture the logical destination. The primary can change between preparation and receipt settlement. */
export function leadListener(conn: SqlConnection, blobs: BlobStore): Subscription {
  return {
    revision: destination => destination === leadTarget.destination ? leadTarget.configRevision : null,
    async prepare({ eventId, fact, signal }) {
      const route = eventPolicy(fact).summary;
      if (!route || signal.aborted) return 'skipped';
      const { summary, pendingMail } = fact.payload;
      const content = typeof summary === 'string' && summary.trim()
        ? { body: summary, at: fact.occurredAt }
        : typeof pendingMail === 'string' && /^[a-f0-9]{64}$/.test(pendingMail) ? { pending: pendingMail } : null;
      if (!content) return 'dead';
      return () => {
        if (signal.aborted) return 'skipped';
        const to = primaryLead(conn, Date.now);
        keepMail(conn, { route, eventKey: eventId, to, ...content }, blobs);
        return 'delivered';
      };
    },
  };
}
