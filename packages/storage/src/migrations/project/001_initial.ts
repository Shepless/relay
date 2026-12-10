// project.db 001: everything one project's engine owns, in one single-writer database. Forward-only: once shipped,
// never edited. No table carries a `project` column: the file is the project.
//
// ON DELETE follows one rule: CASCADE for detail a row owns, RESTRICT where the parent is an execution root (a slice
// that has run, a milestone with slices or releases), SET NULL for an optional link. Every FK has an index that starts
// with it; "active" rows (open, unread, queued, unanswered) have partial indexes so hot reads never touch history.
// Value sets the contract enforces at the RPC boundary (slice kinds, hold kinds, step types, runners) are not repeated
// as CHECKs, so a value the contract adds needs no table rebuild; the lifecycle state, which the transition allowlist
// owns, is.
import chats from './001_chats';
import records from './001_records';
import work from './001_work';

// Times are epoch milliseconds; flags are 0 or 1. Tables may name a later one in a REFERENCES clause: SQLite resolves
// a foreign key when a row is written, not when the table is created.
export default [work, chats, records].join('\n');
