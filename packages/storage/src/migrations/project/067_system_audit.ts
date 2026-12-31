// One count per distinct availability time, including the zero bucket for open
// issues. A long sleep changes the range of buckets read, never the saved decision.
function countTriggers(table: 'issues' | 'run_records') {
  const links = table === 'run_records';
  const adjust = (row: 'NEW' | 'OLD', verified = false) => {
    const generation = links ? row + '.generation' : "'@'";
    const target = links ? row + '.target' : verified ? `'verified:' || ${row}.last_verified_run` : "'issues'";
    const rank = links ? row + '.rank' : `coalesce(${row}.available_at,0)`;
    const state = links ? row + '.state' : `CASE WHEN ${row}.available_at IS NULL THEN 'resolved' ELSE 'available' END`;
    const id = `${state} || ':' || ${rank}`;
    const key = `generation=${generation} AND family='control' AND scope=${target} AND id=${id}`;
    if (row === 'OLD') return `
      UPDATE architecture_run_records SET revision=revision-1 WHERE ${key};
      DELETE FROM architecture_run_records WHERE ${key} AND revision=0;`;
    return `
      UPDATE architecture_run_records SET revision=revision+1 WHERE ${key};
      INSERT INTO architecture_run_records(generation,family,scope,id,rank,target,state,revision,at,body)
      SELECT ${generation},'control',${target},${id},${rank},${target},${state},1,0,'{}' WHERE changes()=0;`;
  };
  const counts = (row: 'NEW' | 'OLD') => adjust(row) + (links ? '' : adjust(row, true));
  return (['INSERT', 'UPDATE', 'DELETE'] as const).map(event => `
    CREATE TRIGGER architecture_${table}_${event} AFTER ${links && event === 'UPDATE' ? 'UPDATE OF state,rank' : event} ON architecture_${table}
    ${links ? `WHEN ${event === 'DELETE' ? 'OLD' : 'NEW'}.family='membership'
      AND ${event === 'DELETE' ? 'OLD' : 'NEW'}.state IN ('available','resolved')` : ''}
    BEGIN
      ${event === 'INSERT' ? '' : counts('OLD')}
      ${event === 'DELETE' ? '' : counts('NEW')}
    END;`).join('\n');
}

// SQLite hex() reads the complete byte string, including bytes after embedded zeros.
// Keep NULL distinct from empty text. Plain INSERT makes archive collisions fatal.
export default `
INSERT INTO standing_consents(key,label,value,created_at)
VALUES ('archive:architecture:settings','Previous architecture settings',
  (SELECT json_object('enabled',architecture_enabled,'automatic',architecture_auto_refresh,
    'scheduleHex',CASE WHEN architecture_schedule_json IS NOT NULL THEN hex(architecture_schedule_json) END,
    'revision',architecture_schedule_updated_at,'lastRefresh',architecture_last_auto_refresh_at)
   FROM project_settings WHERE id=1),0);

INSERT INTO standing_consents(key,label,value,created_at)
SELECT 'archive:architecture:suppression:' || hex(finding_key),'Previous architecture decision',
  json_object('keyHex',hex(finding_key),'kept',kept_as_is,'noteHex',CASE WHEN note IS NOT NULL THEN hex(note) END,
    'createdAt',created_at,'updatedAt',updated_at),created_at
FROM architecture_suppressions;

-- CASE short-circuits malformed JSON before any extraction. Counting members also
-- rejects duplicate keys, which a normal JSON object decoder would overwrite.
UPDATE project_settings SET
  architecture_auto_refresh = CASE
    WHEN architecture_enabled=1 AND architecture_auto_refresh=1
      AND architecture_schedule_updated_at BETWEEN 1 AND 8640000000000000
      AND instr(architecture_schedule_json,char(0))=0 AND json_valid(architecture_schedule_json)
    THEN CASE WHEN json_type(architecture_schedule_json)='object'
      AND (SELECT count(*) FROM json_each(architecture_schedule_json))=2
      AND json_extract(architecture_schedule_json,'$.mode')='event'
      AND json_extract(architecture_schedule_json,'$.event')='milestone_completed'
      THEN 1 ELSE 0 END
    ELSE 0 END,
  architecture_schedule_updated_at = CASE WHEN architecture_schedule_updated_at BETWEEN 1 AND 8640000000000000
    THEN architecture_schedule_updated_at END;

UPDATE project_settings SET architecture_schedule_json = CASE
  WHEN architecture_auto_refresh=1 OR (architecture_enabled=0 AND architecture_schedule_json IS NULL) THEN NULL
  WHEN CASE WHEN json_valid(architecture_schedule_json) THEN json_extract(architecture_schedule_json,'$.mode') END='manual'
    THEN NULL
  ELSE json_quote('The previous schedule was retired. Reviews now start manually.') END;
ALTER TABLE project_settings DROP COLUMN architecture_last_auto_refresh_at;

UPDATE event_deliveries SET state='skipped', due_at=NULL, terminal_at=unixepoch()*1000,
  reason='The previous architecture schedule no longer applies.'
WHERE state IN ('pending','claimed') AND destination='architecture'
  AND (listener IN ('audit:after_merge','audit:release_shipped')
    OR (listener='audit:milestone_completed' AND NOT EXISTS (
      SELECT 1 FROM project_settings WHERE id=1 AND architecture_auto_refresh=1
        AND architecture_schedule_updated_at=event_deliveries.config_revision)));

DROP TABLE architecture_audit_slots;
DROP TABLE architecture_suppressions;
DROP TABLE architecture_snapshots;

CREATE TABLE architecture_run_records (
  generation TEXT NOT NULL CHECK(octet_length(generation) BETWEEN 1 AND 256),
  family TEXT NOT NULL CHECK(family IN ('control','header','inventory','symbol','reference','fact','module',
    'edge','concern','membership','citation','area','range')),
  scope TEXT NOT NULL CHECK(octet_length(scope)<=512),
  id TEXT NOT NULL CHECK(octet_length(id) BETWEEN 1 AND 256),
  rank INTEGER NOT NULL CHECK(rank BETWEEN 0 AND 9007199254740991),
  target TEXT NOT NULL CHECK(octet_length(target)<=512),
  state TEXT NOT NULL CHECK(state IN ('ready','pending','running','done','blocked','available','resolved')),
  revision INTEGER NOT NULL CHECK(revision BETWEEN 0 AND 9007199254740991),
  at INTEGER NOT NULL CHECK(at BETWEEN 0 AND 8640000000000000),
  body TEXT NOT NULL CHECK(octet_length(body)<=16384 AND instr(body,char(0))=0
    AND json_valid(body) AND json_type(body)='object'),
  CHECK(state NOT IN ('available','resolved') OR family IN ('control','membership')),
  CHECK(family <> 'membership' OR scope=target),
  CHECK(family NOT IN ('module','edge','concern','area','fact','citation') OR
    (length(id)=64 AND id NOT GLOB '*[^0-9a-f]*' AND json_extract(body,'$.id') IS id)),
  PRIMARY KEY(generation,family,scope,id)
) STRICT;
CREATE INDEX architecture_target_state ON architecture_run_records(generation,family,target,state,rank,id);
CREATE INDEX architecture_target ON architecture_run_records(generation,family,target,rank,id);
CREATE INDEX architecture_inverse ON architecture_run_records(generation,family,id,scope) WHERE family='membership';

CREATE TABLE architecture_issues (
  id TEXT PRIMARY KEY CHECK(length(id)=64 AND id NOT GLOB '*[^0-9a-f]*'),
  kind TEXT NOT NULL CHECK(kind IN ('Duplicate logic','Wrong layer','No owner','Doing too much','Outdated doc')),
  responsibility TEXT NOT NULL CHECK(length(trim(responsibility)) BETWEEN 1 AND 512),
  anchor TEXT NOT NULL CHECK(length(anchor)=64 AND anchor NOT GLOB '*[^0-9a-f]*'),
  rev INTEGER NOT NULL CHECK(rev BETWEEN 1 AND 9007199254740991),
  material_digest TEXT NOT NULL CHECK(length(material_digest)=64 AND material_digest NOT GLOB '*[^0-9a-f]*'),
  first_seen INTEGER NOT NULL CHECK(first_seen>=0),
  last_seen INTEGER NOT NULL CHECK(last_seen>=first_seen),
  last_verified_run TEXT NOT NULL CHECK(octet_length(last_verified_run) BETWEEN 1 AND 256),
  verified_sha TEXT NOT NULL CHECK(length(verified_sha) IN (40,64) AND verified_sha NOT GLOB '*[^0-9a-f]*'),
  proof TEXT NOT NULL CHECK(octet_length(proof)<=16384 AND instr(proof,char(0))=0
    AND json_valid(proof) AND json_type(proof)='object'),
  decision TEXT NOT NULL CHECK(decision IN ('open','ignored','resolved')),
  reason TEXT CHECK(length(trim(reason)) BETWEEN 1 AND 240),
  expires_at INTEGER CHECK(expires_at BETWEEN 1 AND 8640000000000000),
  fix_ref TEXT CHECK(length(fix_ref) IN (40,64) AND fix_ref NOT GLOB '*[^0-9a-f]*'),
  actor TEXT,
  decided_at INTEGER CHECK(decided_at>=0),
  previous_decision TEXT CHECK(octet_length(previous_decision)<=4096 AND json_valid(previous_decision)
    AND json_type(previous_decision)='object'),
  available_at INTEGER GENERATED ALWAYS AS (CASE WHEN decision='open' THEN 0 WHEN decision='ignored' THEN expires_at END) STORED,
  UNIQUE(kind,responsibility,anchor),
  CHECK((decision='open')=(reason IS NULL) AND (decision='ignored')=(expires_at IS NOT NULL)
    AND (decision='resolved')=(fix_ref IS NOT NULL))
) STRICT;
CREATE INDEX architecture_available ON architecture_issues(available_at,id);
CREATE INDEX architecture_decision ON architecture_issues(decision,id);
CREATE INDEX architecture_verified ON architecture_issues(last_verified_run,available_at,id);
${countTriggers('issues')}
${countTriggers('run_records')}
-- Page totals live beside their scope. Staged replacements (revision zero)
-- change availability only, so they contribute no new inverse membership.
CREATE INDEX architecture_new_links ON architecture_run_records(generation,family,id,revision,scope) WHERE family='membership' AND generation GLOB '@links:*';
CREATE TRIGGER architecture_area_insert AFTER INSERT ON architecture_run_records WHEN NEW.family='area'
BEGIN
  INSERT INTO architecture_run_records VALUES (NEW.generation,'control','','area:'||NEW.state,0,'','ready',1,0,'{}')
    ON CONFLICT(generation,family,scope,id) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER architecture_area_update AFTER UPDATE OF state ON architecture_run_records
WHEN NEW.family='area' AND NEW.state<>OLD.state
BEGIN
  UPDATE architecture_run_records SET revision=revision-1
    WHERE generation=OLD.generation AND family='control' AND scope='' AND id='area:'||OLD.state;
  INSERT INTO architecture_run_records VALUES (NEW.generation,'control','','area:'||NEW.state,0,'','ready',1,0,'{}')
    ON CONFLICT(generation,family,scope,id) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER architecture_scope_insert AFTER INSERT ON architecture_run_records
WHEN NEW.family NOT IN ('control','header') AND
  (NEW.family<>'membership' OR NEW.state='ready' OR NEW.revision>0)
BEGIN
  INSERT INTO architecture_run_records VALUES (NEW.generation,'control',
    CASE WHEN NEW.family='membership' AND NEW.state<>'ready' THEN NEW.id ELSE NEW.target END,
    CASE WHEN NEW.family='membership' AND NEW.state<>'ready' THEN substr(NEW.target,1,instr(NEW.target,':')-1)
      ELSE NEW.family END,0,'','ready',1,0,'{}')
    ON CONFLICT(generation,family,scope,id) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER architecture_scope_delete AFTER DELETE ON architecture_run_records
WHEN OLD.generation GLOB '@links:*' AND
  (OLD.family='citation' OR (OLD.family='membership' AND OLD.revision>0))
BEGIN
  UPDATE architecture_run_records SET revision=revision-1
    WHERE generation=OLD.generation AND family='control'
      AND scope=CASE WHEN OLD.family='citation' THEN OLD.target ELSE OLD.id END
      AND id=CASE WHEN OLD.family='citation' THEN 'citation' ELSE substr(OLD.target,1,instr(OLD.target,':')-1) END;
END;
`;
