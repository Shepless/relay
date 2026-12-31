// Freeze storage bounds here so changes to the live validators cannot change an upgrade.
function line(value: string, bytes: number): string {
  return `octet_length(${value}) BETWEEN 1 AND ${bytes}
    AND trim(${value}, char(9, 32)) <> ''
    AND instr(${value}, char(0)) = 0 AND instr(${value}, char(10)) = 0 AND instr(${value}, char(13)) = 0`;
}

function array(value: string, min: number, max: number, bytes: number): string {
  return `octet_length(${value}) <= ${bytes} AND json_valid(${value})
    AND json_type(${value}) = 'array' AND json_array_length(${value}) BETWEEN ${min} AND ${max}`;
}

// SQLite CHECK expressions cannot iterate JSON. Validate only the changed row, including
// uniqueness by pattern (counts travel with their rule through a reorder).
function uniqueStrings(list: string): string {
  return `(SELECT count(DISTINCT value) FROM json_each(${list})
    WHERE type = 'text' AND ${line('value', 1024)}) = json_array_length(${list})`;
}

function validateOwners(event: 'INSERT' | 'UPDATE'): string {
  return `
CREATE TRIGGER code_owners_validate_${event.toLowerCase()} AFTER ${event} ON code_owners BEGIN
  SELECT RAISE(ABORT, 'invalid owner paths') WHERE NOT ${uniqueStrings('NEW.paths_json')};
  SELECT RAISE(ABORT, 'invalid protected rules') WHERE (
    SELECT count(DISTINCT value ->> '$.pattern') FROM json_each(NEW.protected_json) AS rules
    WHERE type = 'object' AND json_type(value, '$.pattern') = 'text'
      AND (SELECT count(*) FROM json_each(rules.value)) = 3
      AND ${line("value ->> '$.pattern'", 1024)}
      AND json_type(value, '$.current') = 'integer' AND json_type(value, '$.ceiling') = 'integer'
      AND (value ->> '$.current') BETWEEN 0 AND 9007199254740991
      AND (value ->> '$.ceiling') BETWEEN 0 AND (value ->> '$.current')
  ) <> json_array_length(NEW.protected_json);
  SELECT RAISE(ABORT, 'invalid pure roots') WHERE (
    SELECT count(DISTINCT value ->> '$.root') FROM json_each(NEW.pure_roots_json) AS roots
    WHERE type = 'object' AND json_type(value, '$.root') = 'text'
      AND (SELECT count(*) FROM json_each(roots.value)) = 2
      AND ${line("value ->> '$.root'", 1024)}
      AND json_type(value, '$.forbidden') = 'array'
      AND json_array_length(value, '$.forbidden') BETWEEN 1 AND 64
      AND ${uniqueStrings("roots.value -> '$.forbidden'")}
  ) <> json_array_length(NEW.pure_roots_json);
END;`;
}

function settled(lane: 'check' | 'review'): string {
  const ids = `settled_${lane}_json`;
  return `
ALTER TABLE pipeline_runtime ADD COLUMN ${ids} TEXT NOT NULL DEFAULT '[]' CHECK (
  ${array(ids, 0, 2, 512)}
  AND (json_array_length(${ids}) = 0 OR (json_type(${ids}, '$[0]') = 'text' AND ${line(`${ids} ->> 0`, 128)}))
  AND (json_array_length(${ids}) < 2 OR (json_type(${ids}, '$[1]') = 'text' AND ${line(`${ids} ->> 1`, 128)}
    AND (${ids} ->> 0) <> (${ids} ->> 1)))
);`;
}

export default `
CREATE TABLE engineering_standards (
  position INTEGER PRIMARY KEY CHECK (position >= 0),
  do_text TEXT NOT NULL CHECK (${line('do_text', 1024)}),
  dont_text TEXT NOT NULL CHECK (${line('dont_text', 1024)})
) STRICT;

ALTER TABLE project_settings ADD COLUMN standards_rev INTEGER NOT NULL DEFAULT 0 CHECK (standards_rev >= 0);
ALTER TABLE project_settings ADD COLUMN owners_configured INTEGER NOT NULL DEFAULT 0 CHECK (owners_configured IN (0, 1));
ALTER TABLE project_settings ADD COLUMN owners_rev INTEGER NOT NULL DEFAULT 0 CHECK (owners_rev >= 0);
ALTER TABLE project_settings ADD COLUMN owners_base TEXT CHECK (owners_base IS NULL OR (${line('owners_base', 128)}));

CREATE TABLE code_owners (
  id TEXT PRIMARY KEY CHECK (${line('id', 128)}),
  position INTEGER NOT NULL UNIQUE CHECK (position >= 0),
  job TEXT NOT NULL UNIQUE CHECK (${line('job', 256)}),
  paths_json TEXT NOT NULL CHECK (${array('paths_json', 1, 64, 16384)}),
  protected_json TEXT NOT NULL CHECK (${array('protected_json', 1, 64, 16384)}),
  pure_roots_json TEXT NOT NULL DEFAULT '[]' CHECK (${array('pure_roots_json', 0, 64, 16384)})
) STRICT;
${validateOwners('INSERT')}
${validateOwners('UPDATE')}
${settled('check')}
${settled('review')}
`;
