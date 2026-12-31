import type { BlobStore, DomainEventsStore, SqlConnection } from '@relay-v3/storage';
import { leadListener } from './lead';

type Listener = Parameters<DomainEventsStore['due']>[0];
type Fact = NonNullable<ReturnType<DomainEventsStore['read']>>;

interface Context {
  readonly eventId: string;
  readonly destination: string;
  readonly fact: Readonly<Fact>;
  readonly signal: AbortSignal;
}

// Only this synchronous local operation runs in the receipt transaction.
type Acceptance = 'dead' | 'skipped' | (() => 'delivered' | 'skipped');

export interface Subscription {
  revision(destination: string): number | null;
  prepare(context: Context): Promise<Acceptance>;
}

export type Listeners = ReadonlyMap<Listener, Subscription>;

export function listeners(conn: SqlConnection, blobs: BlobStore): Listeners {
  return new Map([['lead', leadListener(conn, blobs)]]);
}
