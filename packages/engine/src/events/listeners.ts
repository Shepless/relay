import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { leadListener } from './lead';
import type { Listeners } from './subscription';

export function listeners(conn: SqlConnection, blobs: BlobStore): Listeners {
  return new Map([['lead', leadListener(conn, blobs)]]);
}
