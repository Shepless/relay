-- Stand-in project.db schema for the benchmark harness's own tests.
-- REPLACE IN M3/03: once the real project.db migration lands, tests build the fixture from it instead.
CREATE TABLE milestones (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  position INTEGER NOT NULL
) STRICT;

CREATE TABLE slices (
  id TEXT PRIMARY KEY,
  milestone_id TEXT NOT NULL REFERENCES milestones(id) ON DELETE RESTRICT,
  title TEXT NOT NULL,
  position INTEGER NOT NULL
) STRICT;

CREATE INDEX slices_milestone ON slices(milestone_id, position);
