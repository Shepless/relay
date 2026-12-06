import type { Migration } from '../migrations';

/** The slice a chat last built: the spec path of its latest slice job, with `/` for `\`. */
const OWN_SLICE = `(
  SELECT replace(r1.spec_path, '\\', '/') FROM runs r1
  WHERE r1.coordinator_session_id = sessions.id AND r1.spec_path IS NOT NULL
  ORDER BY r1.created_at DESC, r1.rowid DESC LIMIT 1
)`;

/**
 * The landing time of that slice's latest build in the same project, whichever chat it was built in (each build opens
 * its own chat): null when that build never merged (failed, stopped, waiting on the owner).
 */
const LATEST_LANDED = `(
  SELECT r2.landed_at FROM runs r2 JOIN sessions s2 ON s2.id = r2.coordinator_session_id
  WHERE r2.spec_path IS NOT NULL AND replace(r2.spec_path, '\\', '/') = ${OWN_SLICE} AND s2.cwd IS sessions.cwd
  ORDER BY r2.created_at DESC, r2.rowid DESC LIMIT 1
)`;

export const BUILD_CHATS_DONE_MIGRATIONS: readonly Migration[] = [
  {
    // The build chats of a slice already merged are done, at its merge (as the pipeline now marks them when it merges):
    // only where not marked yet, and never the project's kept chat (which is never marked done). A chat whose slice's
    // latest build has no merge is left as it is; nothing is deleted.
    version: 71,
    sql: `UPDATE sessions SET done_at = ${LATEST_LANDED} WHERE done_at IS NULL AND parent_session_id IS NULL AND id NOT IN (SELECT session_id FROM project_chats) AND ${LATEST_LANDED} IS NOT NULL;`,
  },
];
