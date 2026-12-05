import type { Migration } from '../migrations';

export const CACHE_WRITE_MIGRATIONS: readonly Migration[] = [
  {
    // What a reply wrote to its AI tool's cache (ACP `cachedWriteTokens`), beside the input, cache read and output of 68.
    // Null where the tool reported no such figure, and for every reply recorded before this: not recorded, never 0.
    version: 69,
    sql: '',
    columns: [{ table: 'turns', name: 'cache_write_tokens', type: 'INTEGER' }],
  },
];
