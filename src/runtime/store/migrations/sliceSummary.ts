import type { Migration } from '../migrations';

export const SLICE_SUMMARY_MIGRATIONS: readonly Migration[] = [
  {
    // Where a slice of the new core stands, kept on its row (`summaryOf` in src/runtime/core/sliceSummary.ts): its core
    // state, the rest of its summary as JSON, and the seq of the last event it was worked out from. Written by
    // `SliceLog.add` in the same transaction as each event. Not filled here: SQL cannot replay a list, so the start-up
    // self-heal (`SliceLog.heal`) fills every row whose `log_seq` is behind its list, which after this is all of them, once.
    version: 72,
    // (each part is made only where it is missing: a store whose records were set back runs this again)
    sql: '',
    columns: [
      { table: 'slices', name: 'core_state', type: 'TEXT' },
      { table: 'slices', name: 'core_json', type: 'TEXT' },
      { table: 'slices', name: 'log_seq', type: 'INTEGER NOT NULL DEFAULT 0' },
    ],
  },
  {
    // (after the columns, which a version's own SQL runs before)
    version: 73,
    sql: 'CREATE INDEX IF NOT EXISTS slices_core_state ON slices (core_state);',
  },
  {
    // A slice's summary now keeps the backup taken before its merge (so the Roadmap reads no history for it): every row
    // is written again, in the new shape, by the start-up heal (`SliceLog.heal`).
    version: 74,
    sql: 'UPDATE slices SET log_seq = 0;',
  },
];
