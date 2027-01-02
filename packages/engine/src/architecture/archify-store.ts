// Single canonical SQLite store for Architecture finding decisions, durable AI review runs, checkpoints, and enrichments.
import {
  ARCHIFY_LIMITS,
  type ArchifyConcernView,
  type ArchifyFindingCategory,
  type ArchifyStage2Progress,
  type ArchitectureAuditWriteInput,
  type ConcernState,
  type RpcOutput,
} from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { cleanIds, cleanLocations, normalizeFindingCategory } from './archify-normalize';
import type {
  FindingDecisionRecord,
  Stage2Enrichment,
  Stage2FindingUpgrade,
  Stage2ModuleRole,
} from './archify-pure';

const { concern: CONCERN, finding: FINDING } = ARCHIFY_LIMITS;

const EMPTY_PROGRESS: ArchifyStage2Progress = {
  state: 'idle',
  runId: null,
  phase: null,
  done: 0,
  total: 0,
  failed: 0,
  error: null,
  startedAt: null,
  currentItem: null,
};

function safeJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface ModuleRoleRecord {
  readonly moduleId: string;
  readonly plainRole: string;
  readonly subsystem: string | null;
  readonly cohesion: 'clean' | 'mixed' | 'god';
  readonly concerns: readonly string[];
}

export interface FindingEnrichmentRecord {
  readonly findingId: string;
  readonly category: ArchifyFindingCategory;
  readonly severity: 'error' | 'warning' | 'info';
  readonly title: string;
  readonly summary: string;
  readonly whyItMatters: string | null;
  readonly howToFix: string;
  readonly verify: string | null;
  readonly provenance: 'static+ai' | 'ai';
  readonly boxIds: readonly string[];
  readonly edgeIds: readonly string[];
  readonly where: readonly { readonly file: string; readonly line: number; readonly endLine?: number }[];
  readonly suppressedAsExpected: boolean;
}

export interface ConcernRecord {
  readonly concernId: string;
  readonly label: string;
  readonly state: ConcernState;
  readonly summary: string;
  readonly ownerBoxIds: readonly string[];
  readonly participatingBoxIds: readonly string[];
  readonly where: readonly { readonly file: string; readonly line: number }[];
}

export interface ArchitectureSettings {
  readonly enabled: boolean;
  readonly afterMilestone: boolean;
  readonly configRev: number;
  readonly upgradeNotice: string | null;
}

type ConfigureInput = Extract<ArchitectureAuditWriteInput, { op: 'configure' }>;

/** Reads the Architecture schedule shown beside triggers, or null when Architecture is turned off. */
export function readAuditSchedule(conn: Pick<SqlConnection, 'prepare'>): RpcOutput<'triggers.list'>['architectureSchedule'] {
  const row = conn.prepare(
    `SELECT architecture_enabled AS enabled, architecture_auto_refresh AS afterMilestone, architecture_schedule_json AS upgradeNotice
     FROM project_settings WHERE id = 1`,
  ).get() as { enabled: number; afterMilestone: number; upgradeNotice: string | null } | undefined;
  if (!row || row.enabled !== 1) return null;
  const run = conn.prepare('SELECT run_id AS runId, state FROM architecture_stage2_runs WHERE id = 1').get() as {
    runId: string | null; state: string;
  } | undefined;
  const afterMilestone = row.afterMilestone === 1;
  return {
    afterMilestone,
    active: afterMilestone,
    lastCompleteRunId: run?.state === 'complete' ? run.runId : null,
    upgradeNotice: row.upgradeNotice ?? null,
  };
}

/** Owns every read and write to the `architecture_v2` SQLite tables and `project_settings` architecture flags. */
export class ArchifyStore {
  constructor(private readonly conn: SqlConnection) {}

  private inTx<T>(fn: () => T): T {
    return this.conn.db.isTransaction ? fn() : this.conn.transaction(fn);
  }

  readSettings(): ArchitectureSettings {
    const row = this.conn.prepare(
      `SELECT architecture_enabled AS enabled, architecture_auto_refresh AS afterMilestone,
              coalesce(architecture_schedule_updated_at, 0) AS configRev, architecture_schedule_json AS upgradeNotice
       FROM project_settings WHERE id = 1`,
    ).get() as { enabled?: number; afterMilestone?: number; configRev?: number; upgradeNotice?: string | null } | undefined;
    return {
      enabled: row?.enabled === 1,
      afterMilestone: row?.afterMilestone === 1,
      configRev: Number(row?.configRev ?? 0),
      upgradeNotice: row?.upgradeNotice ?? null,
    };
  }

  configure(input: ConfigureInput, now: number): number {
    return this.inTx(() => {
      const current = this.readSettings();
      if (current.configRev !== input.expectedRev) throw new Error('stale_config');
      const nextRev = Math.max(current.configRev + 1, now);
      const afterMilestone = input.enabled ? (input.afterMilestone ? 1 : 0) : 0;
      const notice = input.enabled ? null : current.upgradeNotice;
      this.conn.prepare(
        `UPDATE project_settings
         SET architecture_enabled = ?, architecture_auto_refresh = ?, architecture_schedule_updated_at = ?, architecture_schedule_json = ?
         WHERE id = 1`,
      ).run(input.enabled ? 1 : 0, afterMilestone, nextRev, notice);
      this.conn.changed('project_settings', 1);
      return nextRev;
    });
  }

  readDecisions(): Map<string, FindingDecisionRecord> {
    const rows = this.conn.prepare(
      'SELECT finding_id AS id, status, reason, expires_at AS expiresAt FROM architecture_finding_decisions',
    ).all() as Array<{ id: string; status: 'open' | 'ignored'; reason: string | null; expiresAt: number | null }>;
    return new Map(rows.map((r) => [r.id, { status: r.status, reason: r.reason, expiresAt: r.expiresAt }]));
  }

  saveDecision(findingId: string, status: 'open' | 'ignored', reason: string | null, expiresAt: number | null, now: number): void {
    this.inTx(() => {
      this.conn.prepare(
        `INSERT INTO architecture_finding_decisions (finding_id, status, reason, expires_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(finding_id) DO UPDATE SET
           status = excluded.status, reason = excluded.reason, expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
      ).run(findingId, status, reason, expiresAt, now);
      this.conn.changed('architecture_finding_decisions', findingId);
    });
  }

  readRunProgress(): ArchifyStage2Progress {
    const row = this.conn.prepare(
      `SELECT run_id AS runId, state, phase, done, total, failed, error, started_at AS startedAt, current_item AS currentItem, phases_json AS phasesJson
       FROM architecture_stage2_runs WHERE id = 1`,
    ).get() as {
      runId: string | null;
      state: ArchifyStage2Progress['state'];
      phase: ArchifyStage2Progress['phase'];
      done: number;
      total: number;
      failed: number;
      error: string | null;
      startedAt: number | null;
      currentItem: string | null;
      phasesJson: string | null;
    } | undefined;
    if (!row) return { ...EMPTY_PROGRESS };
    const phases = safeJson<ArchifyStage2Progress['phases']>(row.phasesJson, undefined);
    return {
      state: row.state,
      runId: row.runId,
      phase: row.phase,
      done: row.done,
      total: row.total,
      failed: row.failed,
      error: row.error,
      startedAt: row.startedAt,
      currentItem: row.currentItem,
      ...(phases ? { phases } : {}),
    };
  }

  saveRunProgress(commitSha: string | null, progress: ArchifyStage2Progress, now: number): void {
    this.inTx(() => {
      this.conn.prepare(
        `INSERT INTO architecture_stage2_runs
           (id, run_id, commit_sha, state, phase, done, total, failed, error, started_at, current_item, phases_json, updated_at)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           run_id = excluded.run_id, commit_sha = excluded.commit_sha, state = excluded.state, phase = excluded.phase,
           done = excluded.done, total = excluded.total, failed = excluded.failed, error = excluded.error,
           started_at = excluded.started_at, current_item = excluded.current_item, phases_json = excluded.phases_json,
           updated_at = excluded.updated_at`,
      ).run(
        progress.runId,
        commitSha,
        progress.state,
        progress.phase,
        progress.done,
        progress.total,
        progress.failed ?? 0,
        progress.error,
        progress.startedAt ?? null,
        progress.currentItem ?? null,
        progress.phases ? JSON.stringify(progress.phases) : null,
        now,
      );
      this.conn.changed('architecture_stage2_runs', progress.runId ?? 'head');
    });
  }

  /** How long the run on record had been going when it was last saved. */
  readRunActiveMs(): number {
    const row = this.conn.prepare('SELECT max(0, updated_at - started_at) AS ms FROM architecture_stage2_runs WHERE id = 1').get() as
      { ms: number | null } | undefined;
    return row?.ms ?? 0;
  }

  /** Settles an in-flight Stage-2 run left running when the engine stopped so the owner can explicitly resume it.
   *  It keeps its last save time, so the time the engine was down never counts as time spent reviewing. */
  recoverInterruptedRun(): boolean {
    const current = this.readRunProgress();
    if (current.state !== 'running') return false;
    const pausedPhases = current.phases && current.phase
      ? { ...current.phases, [current.phase]: { ...current.phases[current.phase], state: 'paused' as const } }
      : current.phases;
    const row = this.conn.prepare('SELECT commit_sha AS commitSha, updated_at AS updatedAt FROM architecture_stage2_runs WHERE id = 1').get() as
      { commitSha: string | null; updatedAt: number };
    this.saveRunProgress(row.commitSha, {
      ...current,
      state: 'paused',
      currentItem: null,
      error: 'The engine restarted while this review was running. Resume to continue.',
      ...(pausedPhases ? { phases: pausedPhases } : {}),
    }, row.updatedAt);
    return true;
  }

  readCompletedUnits(commitSha: string): Set<string> {
    const rows = this.conn.prepare(
      "SELECT unit_key AS unitKey FROM architecture_stage2_checkpoints WHERE commit_sha = ? AND status = 'done'",
    ).all(commitSha) as Array<{ unitKey: string }>;
    return new Set(rows.map((r) => r.unitKey));
  }

  markCheckpointDone(commitSha: string, unitKey: string, kind: 'modules' | 'concerns' | 'smells', runId: string, now: number): void {
    this.conn.prepare(
      `INSERT INTO architecture_stage2_checkpoints (commit_sha, unit_key, unit_kind, status, run_id, error, updated_at)
       VALUES (?, ?, ?, 'done', ?, NULL, ?)
       ON CONFLICT(commit_sha, unit_key) DO UPDATE SET status = 'done', run_id = excluded.run_id, error = NULL, updated_at = excluded.updated_at`,
    ).run(commitSha, unitKey, kind, runId, now);
  }

  markCheckpointFailed(commitSha: string, unitKey: string, kind: 'modules' | 'concerns' | 'smells', runId: string, error: string, now: number): void {
    this.conn.prepare(
      `INSERT INTO architecture_stage2_checkpoints (commit_sha, unit_key, unit_kind, status, run_id, error, updated_at)
       VALUES (?, ?, ?, 'failed', ?, ?, ?)
       ON CONFLICT(commit_sha, unit_key) DO UPDATE SET status = 'failed', run_id = excluded.run_id, error = excluded.error, updated_at = excluded.updated_at`,
    ).run(commitSha, unitKey, kind, runId, error.slice(0, 380), now);
  }

  saveModuleBatch(
    commitSha: string,
    runId: string,
    unitKey: string,
    roles: readonly ModuleRoleRecord[],
    mixedFindings: readonly FindingEnrichmentRecord[],
    now: number,
  ): void {
    this.conn.transaction(() => {
      const upsertRole = this.conn.prepare(
        `INSERT INTO architecture_module_roles (commit_sha, module_id, plain_role, subsystem, cohesion, evidence_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(commit_sha, module_id) DO UPDATE SET
           plain_role = excluded.plain_role, subsystem = excluded.subsystem, cohesion = excluded.cohesion,
           evidence_json = excluded.evidence_json, updated_at = excluded.updated_at`,
      );
      for (const r of roles) {
        upsertRole.run(commitSha, r.moduleId, r.plainRole, r.subsystem, r.cohesion, JSON.stringify(r.concerns), now);
      }
      for (const f of mixedFindings) this.upsertFinding(commitSha, f, now);
      this.markCheckpointDone(commitSha, unitKey, 'modules', runId, now);
    });
  }

  saveConcernUnit(
    commitSha: string,
    runId: string,
    unitKey: string,
    concern: ConcernRecord,
    finding: FindingEnrichmentRecord | null,
    now: number,
  ): void {
    this.conn.transaction(() => {
      this.conn.prepare(
        `INSERT INTO architecture_concerns
           (commit_sha, concern_id, label, state, summary, owner_box_ids_json, participating_box_ids_json, bypass_edge_ids_json, where_json, provenance, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, 'static+ai', ?)
         ON CONFLICT(commit_sha, concern_id) DO UPDATE SET
           label = excluded.label, state = excluded.state, summary = excluded.summary,
           owner_box_ids_json = excluded.owner_box_ids_json, participating_box_ids_json = excluded.participating_box_ids_json,
           where_json = excluded.where_json, provenance = 'static+ai', updated_at = excluded.updated_at`,
      ).run(
        commitSha, concern.concernId, concern.label, concern.state, concern.summary,
        JSON.stringify(concern.ownerBoxIds), JSON.stringify(concern.participatingBoxIds), JSON.stringify(concern.where), now,
      );
      if (finding) this.upsertFinding(commitSha, finding, now);
      this.markCheckpointDone(commitSha, unitKey, 'concerns', runId, now);
    });
  }

  saveSmellBatch(
    commitSha: string,
    runId: string,
    unitKey: string,
    upgrades: readonly FindingEnrichmentRecord[],
    now: number,
  ): void {
    this.conn.transaction(() => {
      for (const u of upgrades) this.upsertFinding(commitSha, u, now);
      this.markCheckpointDone(commitSha, unitKey, 'smells', runId, now);
    });
  }

  private upsertFinding(commitSha: string, f: FindingEnrichmentRecord, now: number): void {
    this.conn.prepare(
      `INSERT INTO architecture_finding_enrichments
         (commit_sha, finding_id, category, severity, title, summary, why_it_matters, how_to_fix, verify, provenance, box_ids_json, edge_ids_json, where_json, suppressed_as_expected, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(commit_sha, finding_id) DO UPDATE SET
         category = excluded.category, severity = excluded.severity, title = excluded.title, summary = excluded.summary,
         why_it_matters = excluded.why_it_matters, how_to_fix = excluded.how_to_fix, verify = excluded.verify,
         box_ids_json = excluded.box_ids_json, edge_ids_json = excluded.edge_ids_json, where_json = excluded.where_json,
         suppressed_as_expected = excluded.suppressed_as_expected, updated_at = excluded.updated_at`,
    ).run(
      commitSha, f.findingId, f.category, f.severity, f.title, f.summary, f.whyItMatters, f.howToFix, f.verify,
      f.provenance, JSON.stringify(f.boxIds), JSON.stringify(f.edgeIds), JSON.stringify(f.where),
      f.suppressedAsExpected ? 1 : 0, now,
    );
  }

  loadSavedModuleThemes(commitSha: string): Map<string, string[]> {
    const rows = this.conn.prepare(
      'SELECT module_id AS id, evidence_json AS json FROM architecture_module_roles WHERE commit_sha = ?',
    ).all(commitSha) as Array<{ id: string; json: string }>;
    const out = new Map<string, string[]>();
    for (const row of rows) {
      const parsed = safeJson<unknown>(row.json, []);
      if (Array.isArray(parsed)) {
        out.set(row.id, parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0));
      }
    }
    return out;
  }

  loadEnrichment(commitSha: string | null, progress: ArchifyStage2Progress | null): Stage2Enrichment | null {
    const key = commitSha || 'working';
    const roleRows = this.conn.prepare(
      'SELECT module_id AS id, plain_role AS plainRole, subsystem, cohesion FROM architecture_module_roles WHERE commit_sha = ?',
    ).all(key) as Array<{ id: string; plainRole: string; subsystem: string | null; cohesion: 'clean' | 'mixed' | 'god' }>;

    const concernRows = this.conn.prepare(
      'SELECT concern_id AS id, label, state, summary, owner_box_ids_json AS ownerJson, participating_box_ids_json AS partJson, bypass_edge_ids_json AS bypassJson, where_json AS whereJson, provenance FROM architecture_concerns WHERE commit_sha = ?',
    ).all(key) as Array<{
      id: string; label: string; state: ConcernState; summary: string;
      ownerJson: string; partJson: string; bypassJson: string; whereJson: string; provenance: 'static' | 'static+ai' | 'ai';
    }>;

    const findingRows = this.conn.prepare(
      'SELECT finding_id AS id, category, severity, title, summary, why_it_matters AS whyItMatters, how_to_fix AS howToFix, verify, provenance, box_ids_json AS boxJson, edge_ids_json AS edgeJson, where_json AS whereJson, suppressed_as_expected AS suppressed FROM architecture_finding_enrichments WHERE commit_sha = ?',
    ).all(key) as Array<{
      id: string; category: string; severity: 'error' | 'warning' | 'info'; title: string; summary: string;
      whyItMatters: string | null; howToFix: string; verify: string | null; provenance: 'static' | 'static+ai' | 'ai';
      boxJson: string; edgeJson: string; whereJson: string; suppressed: number;
    }>;

    const roles = new Map<string, Stage2ModuleRole>(
      roleRows.map((r) => [r.id, { plainRole: r.plainRole, subsystem: r.subsystem, cohesion: r.cohesion }]),
    );
    const concerns: ArchifyConcernView[] = concernRows.map((r) => ({
      id: r.id,
      label: r.label,
      state: r.state,
      summary: r.summary,
      ownerBoxIds: cleanIds(safeJson(r.ownerJson, []), null, CONCERN.owners),
      participatingBoxIds: cleanIds(safeJson(r.partJson, []), null, CONCERN.participants),
      bypassEdgeIds: cleanIds(safeJson(r.bypassJson, []), null, CONCERN.bypasses, ARCHIFY_LIMITS.edgeId),
      where: cleanLocations(safeJson(r.whereJson, []), null, CONCERN.where),
      provenance: r.provenance,
    }));
    const findingUpgrades = new Map<string, Stage2FindingUpgrade>();
    for (const r of findingRows) {
      const cat = normalizeFindingCategory(r.category);
      if (!cat) continue;
      findingUpgrades.set(r.id, {
        category: cat,
        severity: r.severity,
        title: r.title,
        summary: r.summary,
        whyItMatters: r.whyItMatters,
        howToFix: r.howToFix,
        verify: r.verify,
        provenance: r.provenance,
        boxIds: cleanIds(safeJson(r.boxJson, []), null, FINDING.boxes),
        edgeIds: cleanIds(safeJson(r.edgeJson, []), null, FINDING.edges, ARCHIFY_LIMITS.edgeId),
        where: cleanLocations(safeJson(r.whereJson, []), null, FINDING.where),
        suppressedAsExpected: r.suppressed === 1,
      });
    }

    if (!roles.size && !concerns.length && !findingUpgrades.size && !progress) return null;
    return { roles, concerns, findingUpgrades, progress };
  }

  clearCommit(commitSha: string | null): void {
    const key = commitSha || 'working';
    this.conn.transaction(() => {
      this.conn.prepare('DELETE FROM architecture_stage2_checkpoints WHERE commit_sha = ?').run(key);
      this.conn.prepare('DELETE FROM architecture_module_roles WHERE commit_sha = ?').run(key);
      this.conn.prepare('DELETE FROM architecture_concerns WHERE commit_sha = ?').run(key);
      this.conn.prepare('DELETE FROM architecture_finding_enrichments WHERE commit_sha = ?').run(key);
    });
  }

  pruneOtherCommits(keepCommitSha: string | null): void {
    const key = keepCommitSha || 'working';
    this.conn.transaction(() => {
      this.conn.prepare('DELETE FROM architecture_stage2_checkpoints WHERE commit_sha <> ?').run(key);
      this.conn.prepare('DELETE FROM architecture_module_roles WHERE commit_sha <> ?').run(key);
      this.conn.prepare('DELETE FROM architecture_concerns WHERE commit_sha <> ?').run(key);
      this.conn.prepare('DELETE FROM architecture_finding_enrichments WHERE commit_sha <> ?').run(key);
    });
  }
}
