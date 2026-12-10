// global.db 002: unified Delivery, Thinking & Release workflows (the host's, and each project's overrides of them),
// with an explicit on_failure policy; the Lead chat's default model and the spill watermark; agents' role behaviour;
// and the end of the fast/standard/deep model pools and their bucket-wide efforts. Forward-only: never edited.
// As in 001, value sets the contract enforces (runners, efforts, speeds) are not repeated as CHECKs.
export default `
-- 1. Models are chosen per workflow step now: the tier pools and their efforts go.
DROP TABLE model_pools;
ALTER TABLE settings DROP COLUMN effort_fast;
ALTER TABLE settings DROP COLUMN effort_standard;
ALTER TABLE settings DROP COLUMN effort_deep;

-- 2. The Lead chat's default model (all NULL: not set) and the usage percent at which work spills to another subscription.
ALTER TABLE settings ADD COLUMN lead_default_runner TEXT CHECK (lead_default_runner IS NULL OR lead_default_runner <> '');
ALTER TABLE settings ADD COLUMN lead_default_model TEXT CHECK (lead_default_model IS NULL OR lead_default_model <> '');
ALTER TABLE settings ADD COLUMN lead_default_effort TEXT;
ALTER TABLE settings ADD COLUMN lead_default_speed TEXT;
ALTER TABLE settings ADD COLUMN spill_watermark_percent INTEGER NOT NULL DEFAULT 80
  CHECK (spill_watermark_percent BETWEEN 1 AND 100);

-- 3. What an agent may do and know; it names no model, tier or effort.
ALTER TABLE agents ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1));
ALTER TABLE agents ADD COLUMN tools_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE agents ADD COLUMN knowledge_packs_json TEXT NOT NULL DEFAULT '[]';

-- 4. Workflows: the host's (project_id NULL) and each project's overrides, which go with the project.
CREATE TABLE workflows (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects (id) ON DELETE CASCADE,
  slug TEXT NOT NULL CHECK (slug <> ''),
  title TEXT NOT NULL CHECK (title <> ''),
  kind TEXT NOT NULL CHECK (kind IN ('delivery', 'thinking', 'release')),
  uses_worktree INTEGER NOT NULL DEFAULT 1 CHECK (uses_worktree IN (0, 1)),
  on_failure TEXT NOT NULL DEFAULT 'pause_owner'
    CHECK (on_failure IN ('repair_then_replan', 'repair_only', 'pause_owner')),
  built_in INTEGER NOT NULL DEFAULT 0 CHECK (built_in IN (0, 1)),
  updated_at INTEGER NOT NULL
) STRICT;
-- Non-partial, so a project's delete finds its overrides without a scan.
CREATE INDEX workflows_project ON workflows (project_id);
CREATE UNIQUE INDEX workflows_global_slug ON workflows (slug) WHERE project_id IS NULL;
CREATE UNIQUE INDEX workflows_project_slug ON workflows (project_id, slug) WHERE project_id IS NOT NULL;

-- 5. A workflow's ordered, flat steps. UNIQUE (workflow_id, position) is the index on its foreign key.
CREATE TABLE workflow_steps (
  id INTEGER PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES workflows (id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 0),
  step_name TEXT NOT NULL CHECK (step_name <> ''),
  step_type TEXT NOT NULL CHECK (step_type IN ('agent', 'command', 'review', 'repair', 'gate', 'merge')),
  role TEXT,
  adapter TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  max_retries INTEGER NOT NULL DEFAULT 0 CHECK (max_retries >= 0),
  timeout_ms INTEGER NOT NULL CHECK (timeout_ms > 0),
  idle_timeout_ms INTEGER CHECK (idle_timeout_ms IS NULL OR idle_timeout_ms > 0),
  token_or_cost_cap REAL CHECK (token_or_cost_cap IS NULL OR token_or_cost_cap > 0),
  UNIQUE (workflow_id, position),
  UNIQUE (workflow_id, step_name)
) STRICT;

-- 6. A model step's ordered fallback models. UNIQUE (step_id, position) is the index on its foreign key; the route
-- index lets a bulk model replacement find its slots without a scan.
CREATE TABLE workflow_step_models (
  id INTEGER PRIMARY KEY,
  step_id INTEGER NOT NULL REFERENCES workflow_steps (id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 0),
  runner TEXT NOT NULL CHECK (runner <> ''),
  model TEXT NOT NULL CHECK (model <> ''),
  effort TEXT,
  speed TEXT,
  UNIQUE (step_id, position)
) STRICT;
CREATE INDEX workflow_step_models_route ON workflow_step_models (runner, model);
`;
