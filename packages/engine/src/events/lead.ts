import { eventPolicy } from '@relay-v3/contract';
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { keepMail } from '../pipeline/mail';
import { primaryLead } from '../views/primary-lead';
import type { Subscription } from './listeners';

/** Capture the logical destination. The primary can change between preparation and receipt settlement. */
export function leadListener(conn: SqlConnection, blobs: BlobStore): Subscription {
  return {
    revision: destination => destination === 'primary' ? 1 : null,
    async prepare({ eventId, fact, signal }) {
      const route = eventPolicy(fact).summary;
      if (!route || signal.aborted) return 'skipped';
      const { summary } = fact.payload;
      if (typeof summary !== 'string' || !summary.trim()) return 'dead';
      return () => {
        if (signal.aborted) return 'skipped';
        const to = primaryLead(conn, Date.now);
        keepMail(conn, { route, eventKey: eventId, to, body: summary, at: fact.occurredAt }, blobs);
        return 'delivered';
      };
    },
  };
}
