// project.db 014: heals the open releases an earlier v2 migration carried verbatim, so every unshipped release is one
// the release runner can drive. Each heal reads open releases only, through `releases_open` (a release's runs through
// `runs_release`, a run's dispatches through `step_dispatches_run_created`), so no statement scans a table.
//   1. A v2 state v3 does not know (`ready`, …) waits again, unversioned, marked "Not yet" so it never ships by itself.
//   2. A version that is not semver (`side-requests.1`) is forgotten: its open release runs (and their open dispatches)
//      end `stopped` / `interrupted`, and the release waits again for a version to be chosen.
//   3. A release `running`, `awaiting_gate` or `held` with no open run has nothing driving it: it waits again.
// Forward-only: never edited.

const NOW = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const OPEN = 'releases INDEXED BY releases_open';
const DATA = "CASE WHEN json_valid(data_json) THEN data_json ELSE '{}' END";
const KNOWN = "('pending', 'running', 'awaiting_gate', 'held')";
const NOT_SEMVER = "version IS NOT NULL AND version NOT GLOB 'v[0-9]*.[0-9]*.[0-9]*'";
const NON_SEMVER = `SELECT id FROM ${OPEN} WHERE released_at IS NULL AND ${NOT_SEMVER}`;
const LEGACY = `SELECT id FROM ${OPEN} WHERE released_at IS NULL AND state NOT IN ${KNOWN}`;
const CLOSE = `${NON_SEMVER} UNION ${LEGACY}`;

export default `
-- 1+2. Open runs (and their open dispatches) of legacy-state and non-semver releases end first.
UPDATE step_dispatches SET state = 'ended', outcome = 'interrupted', updated_at = ${NOW}, ended_at = ${NOW}
  WHERE ended_at IS NULL AND run_id IN (SELECT id FROM runs WHERE ended_at IS NULL AND release_id IN (${CLOSE}));
UPDATE runs SET state = 'stopped', updated_at = ${NOW}, ended_at = ${NOW} WHERE ended_at IS NULL AND release_id IN (${CLOSE});

-- 1. Legacy v2 open states.
UPDATE ${OPEN} SET state = 'pending', version = NULL,
    data_json = json_set(${DATA}, '$.notYet', json('true'), '$.notYetNote', 'Migrated from v2'), updated_at = ${NOW}
  WHERE released_at IS NULL AND state NOT IN ${KNOWN};

-- 2. Non-semver open releases.
UPDATE ${OPEN} SET state = 'pending', version = NULL, updated_at = ${NOW} WHERE released_at IS NULL AND ${NOT_SEMVER};

-- 3. Runless open releases.
UPDATE ${OPEN} SET state = 'pending', version = NULL, updated_at = ${NOW}
  WHERE released_at IS NULL AND state IN ('running', 'awaiting_gate', 'held')
    AND NOT EXISTS (SELECT 1 FROM runs AS u WHERE u.release_id = releases.id AND u.ended_at IS NULL);
`;
