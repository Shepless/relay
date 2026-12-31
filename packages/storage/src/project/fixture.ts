// Test-only: never imported by a program.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { onTestFinished } from 'vitest';
import { migratedGlobalDb } from '../global/fixture';
import { openProjectDatabase, PROJECT_MIGRATIONS } from '../index';
import type { Migration } from '../migrations/runner';

/**
 * An in-memory `project.db`, migrated through `migrations` (all of them unless given). The in-memory set-up is
 * written once, in `migratedGlobalDb`, which takes any migration list.
 */
export function migratedProjectDb(migrations: readonly Migration[] = PROJECT_MIGRATIONS): DatabaseSync {
  return migratedGlobalDb(migrations);
}

export function seedPrimaryLead(db: DatabaseSync, id = 'lead'): void {
  db.prepare(`INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at)
    VALUES (?, 'Lead', 'claude', 1, 'open', 1, 1)`).run(id);
}

/** Use the shared schema template for live chats, leaving older migration fixtures in control of their own rows. */
export function primaryLeadDb(id = 'lead'): DatabaseSync {
  const dir = mkdtempSync(join(tmpdir(), 'lead-'));
  let db: DatabaseSync | undefined;
  onTestFinished(() => {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db = openProjectDatabase(join(dir, 'project.db')).db;
  seedPrimaryLead(db, id);
  return db;
}

/**
 * One row in every table, linked the way the engine links them: milestone `m1` with slice `s1` (depending on `s2`),
 * its run `r1` led by session `lead`, dispatch `d1` on worktree `w1`, worker session `w` with turn 1 and item 1
 * (payload in a blob), mail from `w` to `lead`, check run 1, file change, release `rel1`, and knowledge and ops rows.
 */
export function seedProject(db: DatabaseSync): void {
  seedPrimaryLead(db);
  db.exec(`
    INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m1', 'Storage', 1, 1, 1);
    INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at)
      VALUES ('rel1', 'm1', 'm1-v1', 'v1', 'git-tag', 'pending', 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, state, release_id, created_at, updated_at)
      VALUES ('s1', 'm1', 'Schema', 1, 'active', 'rel1', 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, created_at, updated_at) VALUES ('s2', 'm1', 'Core', 2, 1, 1);
    INSERT INTO slice_dependencies (slice_id, depends_on_id) VALUES ('s1', 's2');
    INSERT INTO slice_checklist (slice_id, position, text) VALUES ('s1', 1, 'Write the migration');
    INSERT INTO acceptance_checks (id, slice_id, check_key, position, text) VALUES (1, 's1', 'integrity', 1, 'Checks pass');
    INSERT INTO runs (id, slice_id, lead_session_id, objective, pipeline_json, state, created_at, updated_at)
      VALUES ('r1', 's1', 'lead', 'Build it', '[]', 'active', 1, 1);
    INSERT INTO worktrees (id, run_id, kind, path, base_commit, state, created_at) VALUES ('w1', 'r1', 'build', '/wt/1', 'abc', 'ready', 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, worktree_id, state, created_at, updated_at)
      VALUES ('d1', 'r1', 'build', 'agent', 'w1', 'running', 1, 1);
    INSERT INTO pipeline_runtime (slice_id, run_id, replan_dispatch_id, merge_queue_seq, updated_at) VALUES ('s1', 'r1', 'd1', 1, 1);
    INSERT INTO pipeline_events (slice_id, run_id, dispatch_id, kind, from_state, to_state, at)
      VALUES ('s1', 'r1', 'd1', 'transition', 'queued', 'active', 1);
    INSERT INTO sessions (id, agent_name, runner_kind, dispatch_id, parent_session_id, state, created_at, updated_at)
      VALUES ('w', 'Coder', 'codex', 'd1', 'lead', 'open', 1, 1);
    INSERT INTO turns (id, session_id, dispatch_id, ordinal, source, state, created_at) VALUES (1, 'w', 'd1', 1, 'agent', 'done', 1);
    INSERT INTO items (id, session_id, turn_id, item_key, ordinal, kind, created_at, updated_at) VALUES (1, 'w', 1, 'i1', 1, 'tool', 1, 1);
    INSERT INTO item_blobs (item_id, hash, size_bytes) VALUES (1, '${'a'.repeat(64)}', 5000);
    INSERT INTO agent_mail (run_id, sender_session_id, recipient_session_id, kind, body, created_at) VALUES ('r1', 'w', 'lead', 'report', 'Done', 1);
    INSERT INTO check_runs (id, slice_id, dispatch_id, acceptance_check_id, command, outcome, created_at) VALUES (1, 's1', 'd1', 1, 'npm test', 'passed', 1);
    INSERT INTO file_changes (turn_id, dispatch_id, slice_id, path, at) VALUES (1, 'd1', 's1', 'src/a.ts', 1);
    INSERT INTO knowledge_deliveries (session_id, pack_name, pack_hash, delivered_at) VALUES ('w', 'v3', 'h1', 1);
    INSERT INTO investigations (id, milestone_id, n, question, mode, dispatch_id, created_at) VALUES ('i1', 'm1', 1, 'Which tables?', 'ask', 'd1', 1);
    INSERT INTO decisions (id, milestone_id, n, sentence, reason, investigation_id, created_at) VALUES ('dc1', 'm1', 1, '26 tables', 'Spec', 'i1', 1);
    INSERT INTO proposals (id, kind, agent, session_id, payload_json, state, created_at) VALUES ('p1', 'note', 'Coder', 'w', '{}', 'pending', 1);
    INSERT INTO baselines (commit_id, check_run_id, outcome, created_at) VALUES ('abc', 1, 'passed', 1);
    INSERT INTO standing_consents (key, label, value, created_at) VALUES ('push', 'Push to main', 'no', 1);
    INSERT INTO active_processes (pid, kind, dispatch_id, session_id, command, started_at) VALUES (4242, 'runner', 'd1', 'w', 'codex', 1);
  `);
}

/** How many rows of `table` match `where`. */
export function count(db: DatabaseSync, table: string, where = '1'): number {
  return (db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n;
}
