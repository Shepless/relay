// Durable, resumable AI review runner for modules, cross-cutting concerns, and findings with honest failure accounting.
import {
  ARCHIFY_LIMITS,
  CONCERN_STATES,
  type ArchifyFinding,
  type ArchifyStage2Progress,
  type ConcernState,
  type SubsystemOwner,
} from '@relay-v3/contract';
import { createHash } from 'node:crypto';
import { buildBoxCatalog, isPureBarrelFile } from './archify-ai-context';
import { buildCallGraphIndex } from './archify-callgraph';
import type { RawArchifyScan } from './archify-findings';
import type { ExplainModelCall } from './archify-model';
import {
  asList,
  asRecord,
  boundedId,
  cleanIds,
  cleanLocations,
  clipText,
  isActiveFindingCategory,
  isNoisePath,
  normalizeArchitectureText,
  normalizeFindingCategory,
  parseJsonObject,
  stemToken,
  type CleanLocation,
} from './archify-normalize';
import {
  analyzeConcernFullFiles,
  buildModulePrompt,
  buildSmellPrompt,
  type ConcernAnalysis,
  type ModelReply,
  type UnitOutcome,
} from './archify-prompts';
import { overviewBucket } from './archify-pure';
import { PinnedSourceReader } from './archify-source';
import type { ArchifyStore, ConcernRecord, FindingEnrichmentRecord, ModuleRoleRecord } from './archify-store';

const { concern: CONCERN, finding: FINDING } = ARCHIFY_LIMITS;
const MODULE_BATCH_SIZE = 8;
const SMELL_BATCH_SIZE = 8;
const STAGE2_CONCURRENCY = 4;
const MAX_FAILURES_IN_A_ROW = 3;
const CONCERN_FILLER_WORDS = new Set([
  'handling', 'handler', 'management', 'manager', 'system', 'layer', 'logic', 'service', 'services',
  'flow', 'flows', 'support', 'integration', 'integrations', 'configuration', 'config', 'setup',
  'access', 'storage', 'control', 'state', 'data', 'ops', 'operations', 'processing', 'helper',
  'helpers', 'utility', 'utilities', 'utils', 'routing', 'client', 'server', 'core', 'shared',
]);

export interface Stage2RunnerOptions {
  readonly store: ArchifyStore;
  readonly repoDir: string;
  readonly now: () => number;
  readonly callModel?: ExplainModelCall;
  readonly readSecrets?: () => readonly string[];
  readonly onUpdate?: (progress: ArchifyStage2Progress) => void;
}

function chunkList<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function hashIds(prefix: string, ids: readonly string[]): string {
  const digest = createHash('sha1').update([...ids].sort().join('\0')).digest('hex').slice(0, 16);
  return `${prefix}:${digest}`;
}

function filesForModuleMap(scan: RawArchifyScan): Map<string, string[]> {
  const byMod = new Map<string, string[]>();
  for (const [file, modId] of Object.entries(scan.moduleGraph.fileModules ?? {})) {
    if (isNoisePath(file)) continue;
    const list = byMod.get(modId);
    if (list) list.push(file);
    else byMod.set(modId, [file]);
  }
  return byMod;
}

function collectKnownFiles(scan: RawArchifyScan): Set<string> {
  const known = new Set<string>(Object.keys(scan.moduleGraph.fileModules ?? {}));
  for (const mod of scan.moduleGraph.modules) {
    for (const f of mod.entry ?? []) known.add(f);
  }
  return known;
}

function validSeverity(raw: unknown, fallback: 'error' | 'warning' | 'info' = 'warning'): 'error' | 'warning' | 'info' {
  if (raw === 'error' || raw === 'warning' || raw === 'info') return raw;
  return fallback;
}

interface DiscoveredTheme {
  readonly label: string;
  readonly files: readonly string[];
}

type RawModule = RawArchifyScan['moduleGraph']['modules'][number];

/** A module's own entry files, which stand for it when one of its concerns is reviewed. */
const entryFiles = (mod: RawModule): string[] => (mod.entry ?? []).filter((file) => !isNoisePath(file));

function buildMixedFindingRecord(mod: RawModule, raw: ModelReply, knownFiles: ReadonlySet<string>): FindingEnrichmentRecord | null {
  const title = normalizeArchitectureText(raw.title, FINDING.title);
  const summary = normalizeArchitectureText(raw.summary, FINDING.summary);
  const where = cleanLocations([raw], knownFiles, 1);
  if (!title || !summary || !where.length) return null;
  return {
    findingId: `AI-MIXED-${createHash('sha1').update(mod.id).digest('hex').slice(0, 12)}`,
    category: 'mixed_responsibilities',
    severity: 'warning',
    title,
    summary,
    whyItMatters: normalizeArchitectureText(raw.whyItMatters, FINDING.whyItMatters) || null,
    howToFix: normalizeArchitectureText(raw.howToFix, FINDING.howToFix) || 'Split unrelated jobs into focused modules.',
    verify: null,
    provenance: 'ai',
    boxIds: [overviewBucket(mod.path).id],
    edgeIds: [],
    where,
    suppressedAsExpected: false,
  };
}

function moduleRole(moduleId: string, plainRole: string, raw: Record<string, unknown>, isBarrel: boolean) {
  return {
    moduleId,
    plainRole,
    subsystem: normalizeArchitectureText(raw.subsystem, 80) || null,
    cohesion: !isBarrel && (raw.cohesion === 'mixed' || raw.cohesion === 'god') ? raw.cohesion : 'clean',
    concerns: asList(raw.concerns).map((t) => normalizeArchitectureText(t, 80)).filter(Boolean).slice(0, 3),
  } satisfies ModuleRoleRecord;
}

async function prepareModuleSave(
  reply: ModelReply,
  batch: readonly RawModule[],
  knownFiles: ReadonlySet<string>,
  reader: PinnedSourceReader,
): Promise<{ readonly roles: ModuleRoleRecord[]; readonly mixedFindings: FindingEnrichmentRecord[]; readonly themes: DiscoveredTheme[] }> {
  const byId = new Map(batch.map((m) => [m.id, m]));
  const roles: ModuleRoleRecord[] = [];
  const mixedFindings: FindingEnrichmentRecord[] = [];
  const themes: DiscoveredTheme[] = [];

  for (const item of asList(reply.modules)) {
    const raw = asRecord(item);
    const mod = typeof raw.id === 'string' ? byId.get(raw.id) : undefined;
    const plainRole = normalizeArchitectureText(raw.plainRole, 220);
    if (!mod || !plainRole) continue;
    const mixed = asRecord(raw.mixedFinding);
    const isBarrel = typeof mixed.file === 'string' && await isPureBarrelFile(reader, mixed.file);
    const role = moduleRole(mod.id, plainRole, raw, isBarrel);
    roles.push(role);
    for (const label of role.concerns) themes.push({ label, files: entryFiles(mod) });
    const finding = isBarrel ? null : buildMixedFindingRecord(mod, mixed, knownFiles);
    if (finding) mixedFindings.push(finding);
  }
  return { roles, mixedFindings, themes };
}

function loadSavedThemes(store: ArchifyStore, commitSha: string, scan: RawArchifyScan): DiscoveredTheme[] {
  const byId = new Map(scan.moduleGraph.modules.map((m) => [m.id, m]));
  return [...store.loadSavedModuleThemes(commitSha)].flatMap(([modId, labels]) => {
    const mod = byId.get(modId);
    return labels.map((label) => ({ label, files: mod ? entryFiles(mod) : [] }));
  });
}

function buildConcernFinding(
  seedId: string,
  state: ConcernState,
  finding: ModelReply,
  boxIds: readonly string[],
  where: readonly CleanLocation[],
): FindingEnrichmentRecord | null {
  const title = normalizeArchitectureText(finding.title, FINDING.title);
  const summary = normalizeArchitectureText(finding.summary, FINDING.summary);
  if (!title || !summary || state === 'one_owner' || !where.length) return null;
  const category = normalizeFindingCategory(finding.category);
  return {
    findingId: `AI-CONCERN-${createHash('sha1').update(seedId).digest('hex').slice(0, 12)}`,
    category: category && isActiveFindingCategory(category) ? category : 'split_concern',
    severity: validSeverity(finding.severity, state === 'inconsistent' ? 'error' : 'warning'),
    title,
    summary,
    whyItMatters: normalizeArchitectureText(finding.whyItMatters, FINDING.whyItMatters) || null,
    howToFix: normalizeArchitectureText(finding.howToFix, FINDING.howToFix) || 'Centralize this responsibility behind one module owner.',
    verify: normalizeArchitectureText(finding.verify, FINDING.verify) || null,
    provenance: 'ai',
    boxIds: boxIds.slice(0, FINDING.boxes),
    edgeIds: [],
    where: where.slice(0, FINDING.where),
    suppressedAsExpected: false,
  };
}

/** Cuts a concern reply to what the map holds, and to boxes and files the scan knows, before anything is saved. */
function prepareConcernSave(
  seed: { readonly id: string; readonly label: string },
  { reply, omissionNote }: ConcernAnalysis,
  knownBoxes: ReadonlySet<string>,
  knownFiles: ReadonlySet<string>,
): { readonly concern: ConcernRecord; readonly finding: FindingEnrichmentRecord | null } {
  const state = CONCERN_STATES.find((each) => each === reply.state) ?? 'one_owner';
  const where = cleanLocations(reply.where, knownFiles, CONCERN.where);
  const participatingBoxIds = cleanIds(reply.participatingBoxIds, knownBoxes, CONCERN.participants);
  const note = clipText(omissionNote, CONCERN.summary / 2);
  const summary = normalizeArchitectureText(reply.summary, CONCERN.summary - note.length - 1) || `Reviewed ${clipText(seed.label, 120)} across the codebase.`;
  return {
    concern: {
      concernId: boundedId(seed.id),
      label: normalizeArchitectureText(reply.label, CONCERN.label) || normalizeArchitectureText(seed.label, CONCERN.label),
      state,
      summary: note ? `${summary} ${note}` : summary,
      ownerBoxIds: cleanIds(reply.ownerBoxIds, knownBoxes, CONCERN.owners),
      participatingBoxIds,
      where,
    },
    finding: buildConcernFinding(seed.id, state, asRecord(reply.finding), participatingBoxIds, where),
  };
}

function prepareSmellUpgrades(batch: readonly ArchifyFinding[], reply: ModelReply): FindingEnrichmentRecord[] {
  const byId = new Map(batch.map((f) => [f.id, f]));
  return asList(reply.findings).flatMap((raw) => {
    const item = asRecord(raw);
    const base = typeof item.id === 'string' ? byId.get(item.id) : undefined;
    if (!base) return [];
    return [{
      findingId: base.id,
      category: base.category,
      severity: validSeverity(item.severity, base.severity),
      title: normalizeArchitectureText(item.title, FINDING.title) || base.title,
      summary: normalizeArchitectureText(item.summary, FINDING.summary) || base.summary,
      whyItMatters: normalizeArchitectureText(item.whyItMatters, FINDING.whyItMatters) || (base.whyItMatters ?? null),
      howToFix: normalizeArchitectureText(item.howToFix, FINDING.howToFix) || base.howToFix,
      verify: normalizeArchitectureText(item.verify, FINDING.verify) || null,
      provenance: 'static+ai' as const,
      boxIds: [...base.boxIds],
      edgeIds: [...base.edgeIds],
      where: base.where.map((w) => ({ file: w.file, line: w.line, ...(w.endLine ? { endLine: w.endLine } : {}) })),
      suppressedAsExpected: item.expectedFoundation === true,
    }];
  });
}

function concernCoreTokens(label: string): string[] {
  const tokens = label
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2 && !CONCERN_FILLER_WORDS.has(w))
    .map(stemToken)
    .filter((w) => w.length >= 2);
  return [...new Set(tokens)];
}

function themesOverlap(a: readonly string[], b: readonly string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const setA = new Set(a);
  const shared = b.filter((t) => setA.has(t)).length;
  if (shared === 0) return false;
  return shared === Math.min(a.length, b.length) || shared / Math.max(a.length, b.length) >= 0.5;
}

interface ConcernSeed {
  readonly id: string;
  readonly label: string;
  readonly files: Set<string>;
  readonly ownerPaths: string[];
  readonly tokens: readonly string[];
  count: number;
}

/** Deduplicates overlapping/synonym concern themes while preserving every distinct concern and all contributing files. */
export function buildConcernSeeds(
  scan: RawArchifyScan,
  owners: readonly SubsystemOwner[],
  discoveredThemes: readonly DiscoveredTheme[],
): { readonly id: string; readonly label: string; readonly files: readonly string[]; readonly ownerPaths: readonly string[] }[] {
  const seeds: ConcernSeed[] = [];
  for (const owner of owners) {
    seeds.push({ id: `owner:${owner.id}`, label: owner.job, files: new Set(), ownerPaths: [...owner.paths], tokens: concernCoreTokens(owner.job), count: 2 });
  }
  for (const dup of scan.duplicates ?? []) {
    const label = `Duplicated logic (${dup.left.file.split('/').pop()} & ${dup.right.file.split('/').pop()})`;
    seeds.push({ id: `dup:${dup.id}`, label, files: new Set([dup.left.file, dup.right.file]), ownerPaths: [], tokens: [], count: 2 });
  }
  for (const theme of discoveredThemes) {
    const tokens = concernCoreTokens(theme.label);
    if (!tokens.length) continue;
    const match = seeds.find((s) => s.tokens.length > 0 && themesOverlap(s.tokens, tokens));
    if (match) {
      match.count += 1;
      for (const file of theme.files) match.files.add(file);
      continue;
    }
    const slug = tokens.slice().sort().join('-').slice(0, 64);
    if (!slug) continue;
    seeds.push({ id: `theme:${slug}`, label: theme.label, files: new Set(theme.files), ownerPaths: [], tokens, count: 1 });
  }
  return seeds
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    .map(({ id, label, files, ownerPaths }) => ({ id, label, files: [...files], ownerPaths }));
}

type PhaseName = 'modules' | 'concerns' | 'smells';
type MutablePhaseCount = { state: 'pending' | 'running' | 'done' | 'paused'; done: number; total: number | null; durationMs: number | null };
type PhaseState = Record<PhaseName, MutablePhaseCount>;

function makeInitialPhases(modulesDone: number, modulesTotal: number, smellsDone: number, smellsTotal: number): PhaseState {
  return {
    modules: { state: modulesDone >= modulesTotal ? 'done' : 'pending', done: modulesDone, total: modulesTotal, durationMs: null },
    concerns: { state: 'pending', done: 0, total: null, durationMs: null },
    smells: { state: smellsDone >= smellsTotal ? 'done' : 'pending', done: smellsDone, total: smellsTotal, durationMs: null },
  };
}

function batchLabel(items: readonly string[]): string {
  if (items.length === 0) return '';
  return items.length === 1 ? items[0]! : `${items[0]} (+${items.length - 1})`;
}

/** One run's failure stop, shared by its workers and all three phases. */
interface FailureStop {
  inARow: number;
  /** Set by a model reply that no further unit could get past (no usable model, or out of quota). */
  fatal: string | null;
  /** Why the run stopped early; null while it goes on. */
  stopped: string | null;
  readonly abort: () => void;
}

function noteFailure(stop: FailureStop, error: string): void {
  stop.inARow += 1;
  if (stop.fatal !== null) stop.stopped = `The review stopped because the AI model cannot be used: ${stop.fatal}`;
  else if (stop.inARow >= MAX_FAILURES_IN_A_ROW) stop.stopped = `The review stopped after ${MAX_FAILURES_IN_A_ROW} failures in a row: ${error}`;
  else return;
  stop.abort();
}

/** Durable, checkpointed AI review controller. It alone holds and saves how the one current review stands. */
export class ArchifyStage2Runner {
  private current: ArchifyStage2Progress;
  private activeCommitSha: string | null = null;
  private paused = false;
  private controller: AbortController | null = null;
  private active: Promise<void> | null = null;

  constructor(private readonly options: Stage2RunnerOptions) {
    this.current = options.store.readRunProgress();
  }

  progress(): ArchifyStage2Progress {
    return this.current;
  }

  async waitForIdle(): Promise<void> {
    if (this.active) await this.active;
  }

  private save(progress: ArchifyStage2Progress): ArchifyStage2Progress {
    this.current = progress;
    this.options.store.saveRunProgress(this.activeCommitSha, progress, this.options.now());
    this.options.onUpdate?.(progress);
    return progress;
  }

  /** Settles a review that was running when the engine stopped, so the owner can resume it. */
  recover(): void {
    if (this.options.store.recoverInterruptedRun()) this.current = this.options.store.readRunProgress();
  }

  /** Puts a review on record as running before its scan starts. A resumed one keeps its counts, and its start moves
   *  forward past the time it was stopped, so `now - startedAt` is always the time it has actually run. */
  beginRun(runId: string, startedAt: number): ArchifyStage2Progress {
    if (this.current.runId === runId) {
      const anchor = this.current.state === 'running' ? this.current.startedAt ?? startedAt : this.options.now() - this.options.store.readRunActiveMs();
      return this.save({ ...this.current, state: 'running', error: null, currentItem: null, startedAt: anchor });
    }
    this.activeCommitSha = null;
    return this.save({ state: 'running', runId, phase: null, done: 0, total: 0, failed: 0, error: null, startedAt, currentItem: null });
  }

  failRun(runId: string, message: string): ArchifyStage2Progress {
    return this.save({
      ...this.current, state: 'error', runId, currentItem: null,
      error: clipText(message, 380) || 'The review stopped for an unknown reason.',
    });
  }

  /** Stops the review now, whether it is still scanning or already asking the model, and saves it as paused. */
  pause(): ArchifyStage2Progress {
    this.paused = true;
    this.controller?.abort();
    if (this.current.state !== 'running') return this.current;
    const phases = this.current.phases && this.current.phase
      ? { ...this.current.phases, [this.current.phase]: { ...this.current.phases[this.current.phase], state: 'paused' as const } }
      : this.current.phases;
    return this.save({ ...this.current, state: 'paused', currentItem: null, ...(phases ? { phases } : {}) });
  }

  async close(): Promise<void> {
    this.paused = true;
    this.controller?.abort();
    await this.waitForIdle();
  }

  /** Reviews `scan` as `runId`, skipping what an earlier start of it finished. */
  start(runId: string, scan: RawArchifyScan, owners: readonly SubsystemOwner[], openFindings: readonly ArchifyFinding[]): ArchifyStage2Progress {
    if (this.active) return this.current;
    this.activeCommitSha = scan.commitSha;
    const startedAt = (this.current.runId === runId ? this.current.startedAt : null) ?? this.options.now();
    if (!this.options.callModel) {
      return this.save({
        state: 'unavailable', runId, phase: null, done: 0, total: 0, failed: 0,
        error: 'No AI model is configured for Architecture.', startedAt, currentItem: null,
      });
    }
    this.paused = false;
    const controller = new AbortController();
    this.controller = controller;
    if (this.current.runId !== runId) this.beginRun(runId, startedAt);
    this.active = this.runAll(runId, startedAt, scan, owners, openFindings, controller)
      .catch((error: unknown) => {
        if (!this.paused) this.failRun(runId, error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        this.active = null;
        this.controller = null;
      });
    return this.current;
  }

  private publish(input: {
    readonly runId: string;
    readonly startedAt: number;
    readonly phase: PhaseName | null;
    readonly phases: PhaseState;
    readonly currentItem: string | null;
    readonly failed: number;
    readonly error: string | null;
    readonly state: ArchifyStage2Progress['state'];
  }): void {
    // A stopped review may still be winding down after the next one began. Its last words must not replace the new one's.
    if (input.runId !== this.current.runId) return;
    const done = input.phases.modules.done + input.phases.concerns.done + input.phases.smells.done;
    const total = (input.phases.modules.total ?? 0) + (input.phases.concerns.total ?? 0) + (input.phases.smells.total ?? 0);
    this.save({
      state: input.state,
      runId: input.runId,
      phase: input.phase,
      done,
      total,
      failed: input.failed,
      error: clipText(input.error, 380) || null,
      startedAt: input.startedAt,
      currentItem: clipText(input.currentItem, 150) || null,
      phases: {
        modules: { ...input.phases.modules },
        concerns: { ...input.phases.concerns },
        smells: { ...input.phases.smells },
      },
    });
  }

  private async runPhase<T>(input: {
    readonly commitSha: string;
    readonly phase: PhaseName;
    readonly runId: string;
    readonly startedAt: number;
    readonly phases: PhaseState;
    readonly failures: { count: number; firstError: string | null };
    readonly stop: FailureStop;
    readonly items: readonly T[];
    readonly keyOf: (item: T) => string;
    readonly labelOf: (item: T) => string;
    readonly completed: ReadonlySet<string>;
    readonly exec: (item: T, unitKey: string) => Promise<UnitOutcome<void>>;
  }): Promise<boolean> {
    const { commitSha, phase, runId, startedAt, phases, failures, stop, items, keyOf, labelOf, completed, exec } = input;
    if (this.paused) return false;
    const phaseStarted = this.options.now();
    const pending: { readonly item: T; readonly unitKey: string; readonly label: string }[] = [];
    let doneCount = 0;
    for (const item of items) {
      const unitKey = keyOf(item);
      if (completed.has(unitKey)) doneCount += 1;
      else pending.push({ item, unitKey, label: labelOf(item) });
    }
    phases[phase] = { state: pending.length === 0 ? 'done' : 'running', done: doneCount, total: items.length, durationMs: pending.length === 0 ? 0 : null };
    if (pending.length === 0) {
      this.publish({ runId, startedAt, phase, phases, currentItem: null, failed: failures.count, error: failures.firstError, state: 'running' });
      return true;
    }

    let cursor = 0;
    const inFlight = new Set<string>();
    const worker = async () => {
      while (!this.paused && stop.stopped === null) {
        const idx = cursor;
        if (idx >= pending.length) return;
        cursor += 1;
        const unit = pending[idx]!;
        inFlight.add(unit.label);
        this.publish({ runId, startedAt, phase, phases, currentItem: [...inFlight][0] ?? unit.label, failed: failures.count, error: failures.firstError, state: 'running' });
        const outcome = await exec(unit.item, unit.unitKey)
          .catch((error: unknown): UnitOutcome<void> => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));
        inFlight.delete(unit.label);
        if (outcome.ok) {
          doneCount += 1;
          stop.inARow = 0;
        } else if (!this.paused && stop.stopped === null) {
          // Units cut off by the failure stop are not failures of their own: they stay pending for a resume.
          failures.count += 1;
          if (!failures.firstError) failures.firstError = outcome.error;
          this.options.store.markCheckpointFailed(commitSha, unit.unitKey, phase, runId, outcome.error, this.options.now());
          noteFailure(stop, outcome.error);
        }
        phases[phase] = { state: this.paused ? 'paused' : 'running', done: doneCount, total: items.length, durationMs: this.options.now() - phaseStarted };
        this.publish({ runId, startedAt, phase, phases, currentItem: [...inFlight][0] ?? null, failed: failures.count, error: failures.firstError, state: this.paused ? 'paused' : 'running' });
      }
    };

    await Promise.all(Array.from({ length: Math.min(STAGE2_CONCURRENCY, pending.length) }, () => worker()));
    if (this.paused) {
      phases[phase] = { state: 'paused', done: doneCount, total: items.length, durationMs: this.options.now() - phaseStarted };
      this.publish({ runId, startedAt, phase, phases, currentItem: null, failed: failures.count, error: failures.firstError, state: 'paused' });
      return false;
    }
    if (stop.stopped !== null) {
      phases[phase] = { state: 'paused', done: doneCount, total: items.length, durationMs: this.options.now() - phaseStarted };
      this.publish({ runId, startedAt, phase, phases, currentItem: null, failed: failures.count, error: stop.stopped, state: 'error' });
      return false;
    }
    phases[phase] = { state: 'done', done: doneCount, total: items.length, durationMs: this.options.now() - phaseStarted };
    this.publish({ runId, startedAt, phase, phases, currentItem: null, failed: failures.count, error: failures.firstError, state: 'running' });
    return true;
  }

  private async runAll(
    runId: string,
    startedAt: number,
    scan: RawArchifyScan,
    owners: readonly SubsystemOwner[],
    openFindings: readonly ArchifyFinding[],
    controller: AbortController,
  ): Promise<void> {
    const { signal } = controller;
    const commitKey = scan.commitSha || 'working';
    const stop: FailureStop = { inARow: 0, fatal: null, stopped: null, abort: () => controller.abort() };
    const callModel: ExplainModelCall = async (prompt, callSignal) => {
      const res = await this.options.callModel!(prompt, callSignal);
      if (!res.ok && (res.reason === 'no_model' || res.reason === 'over_quota')) stop.fatal ??= res.message;
      return res;
    };
    const completed = this.options.store.readCompletedUnits(commitKey);
    const knownFiles = collectKnownFiles(scan);
    const reader = new PinnedSourceReader({
      repoDir: this.options.repoDir,
      commitSha: scan.commitSha,
      knownFiles,
      secrets: this.options.readSecrets?.() ?? [],
      signal,
    });

    const moduleBatches = chunkList(scan.moduleGraph.modules.filter((m) => !isNoisePath(m.path)), MODULE_BATCH_SIZE);
    const smellBatches = chunkList(openFindings.filter((f) => f.status === 'open'), SMELL_BATCH_SIZE);
    const modKey = (b: readonly RawArchifyScan['moduleGraph']['modules'][number][]) => hashIds('modules', b.map((m) => m.id));
    const smellKey = (b: readonly ArchifyFinding[]) => hashIds('smells', b.map((f) => f.id));
    const modulesDone = moduleBatches.filter((b) => completed.has(modKey(b))).length;
    const smellsDone = smellBatches.filter((b) => completed.has(smellKey(b))).length;
    const phases = makeInitialPhases(modulesDone, moduleBatches.length, smellsDone, smellBatches.length);
    const failures = { count: 0, firstError: null as string | null };
    this.publish({ runId, startedAt, phase: 'modules', phases, currentItem: null, failed: 0, error: null, state: 'running' });

    const discoveredThemes: DiscoveredTheme[] = loadSavedThemes(this.options.store, commitKey, scan);
    const modFiles = filesForModuleMap(scan);
    const callIndex = buildCallGraphIndex(scan.callIndex);
    const boxes = buildBoxCatalog(scan);

    const ok1 = await this.runPhase({
      commitSha: commitKey, phase: 'modules', runId, startedAt, phases, failures, stop,
      items: moduleBatches, keyOf: modKey, labelOf: (b) => batchLabel(b.map((m) => m.label || m.path)), completed,
      exec: async (batch, unitKey): Promise<UnitOutcome<void>> => {
        const res = await callModel(await buildModulePrompt(batch, reader, modFiles), signal);
        if (!res.ok) return { ok: false, error: res.message };
        const parsed = parseJsonObject<ModelReply>(res.text);
        if (!parsed || !asList(parsed.modules).length) return { ok: false, error: 'The model returned an empty or invalid module summary.' };
        const prepared = await prepareModuleSave(parsed, batch, knownFiles, reader);
        if (!prepared.roles.length) return { ok: false, error: 'No valid module summaries were found in the model reply.' };
        this.options.store.saveModuleBatch(commitKey, runId, unitKey, prepared.roles, prepared.mixedFindings, this.options.now());
        discoveredThemes.push(...prepared.themes);
        return { ok: true, data: undefined };
      },
    });
    if (!ok1) return;

    const concernSeeds = buildConcernSeeds(scan, owners, discoveredThemes);
    const ok2 = await this.runPhase({
      commitSha: commitKey, phase: 'concerns', runId, startedAt, phases, failures, stop,
      items: concernSeeds, keyOf: (s) => `concerns:${s.id}`, labelOf: (s) => s.label, completed,
      exec: async (seed, unitKey): Promise<UnitOutcome<void>> => {
        const outcome = await analyzeConcernFullFiles({ seed, reader, scan, callIndex, boxCatalog: boxes.text, callModel, signal });
        if (!outcome.ok) return outcome;
        const { concern, finding } = prepareConcernSave(seed, outcome.data, boxes.ids, knownFiles);
        this.options.store.saveConcernUnit(commitKey, runId, unitKey, concern, finding, this.options.now());
        return { ok: true, data: undefined };
      },
    });
    if (!ok2) return;

    const ok3 = await this.runPhase({
      commitSha: commitKey, phase: 'smells', runId, startedAt, phases, failures, stop,
      items: smellBatches, keyOf: smellKey, labelOf: (b) => batchLabel(b.map((f) => f.title)), completed,
      exec: async (batch, unitKey): Promise<UnitOutcome<void>> => {
        const res = await callModel(await buildSmellPrompt(batch, reader, callIndex), signal);
        if (!res.ok) return { ok: false, error: res.message };
        const parsed = parseJsonObject<ModelReply>(res.text);
        if (!parsed || !Array.isArray(parsed.findings)) return { ok: false, error: 'The model returned invalid JSON for finding review.' };
        const upgrades = prepareSmellUpgrades(batch, parsed);
        this.options.store.saveSmellBatch(commitKey, runId, unitKey, upgrades, this.options.now());
        return { ok: true, data: undefined };
      },
    });
    if (!ok3) return;

    if (failures.count > 0) {
      const errorMsg = `${failures.count} review ${failures.count === 1 ? 'unit' : 'units'} failed: ${failures.firstError ?? 'unknown error'}`;
      this.publish({ runId, startedAt, phase: null, phases, currentItem: null, failed: failures.count, error: errorMsg, state: 'error' });
      return;
    }

    this.options.store.pruneOtherCommits(scan.commitSha);
    this.publish({ runId, startedAt, phase: null, phases, currentItem: null, failed: 0, error: null, state: 'complete' });
  }
}
