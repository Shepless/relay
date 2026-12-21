// Which images a release pushes. The primary image always goes; each companion goes by its own publish policy, judged
// once when the release reaches its gate and kept on the release (`$.publishPlan`) for the owner to read and toggle.
import { posix } from 'node:path';
import { matchesWatchPath, type CompanionImage, type DeploymentTarget, type RpcOutput } from '@relay-v3/contract';
import { dockerfileSources } from './dockerfile-sources';

type ReleaseView = RpcOutput<'release.list'>['releases'][number];
export type PublishPlan = NonNullable<ReleaseView['publishPlan']>;
/** An image a release pushed or left out, as kept on the release (`$.publishedImages`) once its push settles. */
export type PublishedImage = NonNullable<ReleaseView['publishedImages']>[number];
type PlanItem = PublishPlan['items'][number];
type DefaultReason = PlanItem['defaultReason'];

/** Companion id to whether the owner wants it in the release: their choice over what the policy said. */
export type ImageOverrides = Readonly<Record<string, boolean>>;

/** What the registry said of one tag; the host's `host.release.probe` answers carry more, and this is all the plan reads. */
interface ProbeAnswer {
  readonly id: string;
  readonly status: 'exists' | 'missing' | 'error';
  readonly error: string | null;
}

/** Asks the registry which of `targets` it holds (one batch, at most one tag per companion). */
export type PlanProbe = (targets: readonly { readonly id: string; readonly image: string; readonly tag: string }[]) => Promise<readonly ProbeAnswer[]>;

export interface PlanInputs {
  readonly target: DeploymentTarget;
  readonly version: string;
  readonly headCommitId: string;
  /** The commit of the newest shipped release; null when nothing has shipped yet. */
  readonly baseCommitId: string | null;
  /** Per-companion baseline commit (last shipped release where that companion was pushed, or pre-companion release). */
  readonly baseCommitByCompanion?: Readonly<Record<string, string | null>>;
  /** The paths that changed between base and head (`git diff --name-only --no-renames`), read only when a policy needs them. */
  readonly changedFiles: () => Promise<readonly string[]>;
  /** The paths that changed between a specific baseline commit and head; falls back to `changedFiles` when omitted. */
  readonly changedFilesByBase?: (baseCommitId: string) => Promise<readonly string[]>;
  /** Optional diagnostic read at headCommitId. Missing or unreadable files yield null. */
  readonly readHeadFile?: (path: string) => Promise<string | null>;
  readonly probe: PlanProbe;
  readonly overrides: ImageOverrides;
  readonly now: number;
}

/** What a host gives a gate to plan by: the release's pinned deployment, its head commit, and the reads the plan may need. */
export type GateFacts = Pick<PlanInputs, 'target' | 'headCommitId' | 'changedFiles' | 'changedFilesByBase' | 'readHeadFile' | 'probe'>;

type Verdict = { readonly included: boolean; readonly reason: DefaultReason };
type DiffResult = readonly string[] | { readonly why: string };
/** A companion's verdict: settled by its policy, or by what the registry holds of its image. */
type Judged =
  | ({ readonly kind: 'settled' } & Verdict)
  | {
    readonly kind: 'registry';
    readonly exists: Verdict;
    readonly missing: Verdict;
    readonly onError?: Verdict;
    readonly changed?: boolean;
    readonly diffError?: string;
  }
  | { readonly kind: 'unknown'; readonly why: string };

const MAX_ERROR_CHARS = 200;
const IN = (reason: DefaultReason): Verdict => ({ included: true, reason });
const OUT = (reason: DefaultReason): Verdict => ({ included: false, reason });

const errorText = (failure: unknown): string => {
  const text = failure instanceof Error ? failure.message : String(failure);
  return text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS)}…` : text;
};

/** The tags a companion pushes: its release version (and `:latest`), or its fixed tag. */
export function tagsOf(companion: CompanionImage, version: string): readonly string[] {
  if (companion.tagMode === 'fixed') return [companion.fixedTag ?? ''];
  return companion.alsoLatest === false ? [version] : [version, 'latest'];
}

function baseCommitFor(inputs: PlanInputs, companionId: string): string | null {
  if (inputs.baseCommitByCompanion && Object.hasOwn(inputs.baseCommitByCompanion, companionId)) {
    return inputs.baseCommitByCompanion[companionId] ?? null;
  }
  return inputs.baseCommitId;
}

/** Caches git diffs per unique baseline commit so companions sharing a base run one diff. */
function createDiffLoader(inputs: PlanInputs): (base: string | null) => Promise<DiffResult> {
  const cache = new Map<string, Promise<DiffResult>>();
  return (base) => {
    if (base === null) return Promise.resolve([]);
    let pending = cache.get(base);
    if (!pending) {
      const read = inputs.changedFilesByBase ? inputs.changedFilesByBase(base) : inputs.changedFiles();
      pending = read.catch((failure: unknown) => ({ why: `Could not list what changed since the last release: ${errorText(failure)}` }));
      cache.set(base, pending);
    }
    return pending;
  };
}

// Bound synchronous parsing of repository content. Oversized files are treated as unreadable.
const MAX_DOCKERFILE_CHARS = 256 * 1024;
type SourceReader = (dockerfile: string) => Promise<string[] | null>;

function createSourceReader(read: PlanInputs['readHeadFile']): SourceReader {
  const cache = new Map<string, Promise<string[] | null>>();
  return (rawPath) => {
    if (!read) return Promise.resolve(null);
    const path = posix.normalize(rawPath);
    let pending = cache.get(path);
    if (!pending) {
      pending = read(path).then((text) => (text === null || text.length > MAX_DOCKERFILE_CHARS ? null : dockerfileSources(text)));
      cache.set(path, pending);
    }
    return pending;
  };
}

function resolveSourcePattern(context: string, source: string): string {
  if (context === '.' && source === '.') return '**';
  const joined = posix.join(context, source).replace(/\/$/, '');
  return source === '.' || source.endsWith('/') ? `${joined}/` : joined;
}

/** Effective source patterns for drift detection: explicit `watchPaths`, else Dockerfile + resolved COPY/ADD sources, falling back to `context`. */
async function effectiveWatchPaths(companion: CompanionImage, readSources: SourceReader): Promise<readonly string[]> {
  if (companion.watchPaths?.length) return companion.watchPaths;
  if (companion.publishPolicy !== 'if_missing') return [];
  const dockerfile = posix.normalize(companion.dockerfile ?? 'Dockerfile');
  const context = posix.normalize(companion.context ?? '.').replace(/\/$/, '') || '.';
  const sources = await readSources(dockerfile);
  if (sources !== null && sources.length > 0) return [dockerfile, ...sources.map((source) => resolveSourcePattern(context, source))];
  return context !== '.' ? [dockerfile, `${context}/`] : [dockerfile];
}

function unwatchedSources(dockerfile: string, context: string, sources: readonly string[], watchPaths: readonly string[]): string[] {
  const paths = new Set([dockerfile]);
  const folderWatches = watchPaths.filter((pattern) => pattern.endsWith('/'));
  for (const source of sources) {
    const file = posix.join(context, source).replace(/\/$/, '');
    // Only folder watches need the slash. Keep the canonical path for globs and warnings.
    if ((source === '.' || source.endsWith('/')) && matchesWatchPath(`${file}/`, folderWatches)) continue;
    paths.add(file);
  }
  return [...paths].filter((file) => !matchesWatchPath(file, watchPaths));
}

async function watchWarnings(companions: readonly CompanionImage[], readSources: SourceReader): Promise<Map<string, string[]>> {
  const warnings = new Map<string, string[]>();
  await Promise.all(companions.map(async ({ id, publishPolicy, watchPaths, dockerfile = 'Dockerfile', context = '.' }) => {
    if (publishPolicy !== 'on_change' || !watchPaths?.length) return;
    const sources = await readSources(dockerfile);
    if (!sources) return;
    const missed = unwatchedSources(posix.normalize(dockerfile), context, sources, watchPaths);
    if (missed.length) warnings.set(id, missed);
  }));
  return warnings;
}

function judge(companion: CompanionImage, baseCommitId: string | null, changed: DiffResult, watchPaths: readonly string[]): Judged {
  switch (companion.publishPolicy) {
    case 'always': return { kind: 'settled', ...IN('always') };
    case 'manual': return { kind: 'settled', ...OUT('manual') };
    case 'if_missing': return judgeIfMissing(baseCommitId, changed, watchPaths);
    case 'on_change': return judgeOnChange(baseCommitId, changed, watchPaths);
  }
}

const CHANGED_VERDICT: Extract<Judged, { kind: 'registry' }> = {
  kind: 'registry', changed: true, exists: IN('watch_paths_changed'), missing: IN('watch_paths_changed'), onError: IN('watch_paths_changed'),
};

function judgeIfMissing(baseCommitId: string | null, changed: DiffResult, watchPaths: readonly string[]): Judged {
  const unchanged: Judged = { kind: 'registry', exists: OUT('already_published'), missing: IN('missing_on_registry') };
  if (baseCommitId === null) return unchanged;
  if ('why' in changed) return { kind: 'registry', exists: OUT('probe_failed'), missing: IN('missing_on_registry'), diffError: changed.why };
  return changed.some((path) => matchesWatchPath(path, watchPaths)) ? CHANGED_VERDICT : unchanged;
}

function judgeOnChange(baseCommitId: string | null, changed: DiffResult, watchPaths: readonly string[]): Judged {
  if (baseCommitId === null) return { kind: 'settled', ...IN('no_prior_release') };
  if ('why' in changed) return { kind: 'unknown', why: changed.why };
  if (changed.some((path) => matchesWatchPath(path, watchPaths))) return CHANGED_VERDICT;
  return { kind: 'registry', exists: OUT('unchanged'), missing: IN('missing_on_registry') };
}

/** For changed companions probe the tag being written (version or fixed tag); otherwise probe the tag that outlives a release. */
const probeTagOf = (tags: readonly string[], changed: boolean): string => (changed ? tags[0] : tags.at(-1)) ?? '';

/** The registry's answers by companion id; when the batch itself fails, every companion asked about is an error. */
async function askRegistry(probe: PlanProbe, targets: readonly { id: string; image: string; tag: string }[]): Promise<ReadonlyMap<string, ProbeAnswer>> {
  if (targets.length === 0) return new Map();
  try {
    return new Map((await probe(targets)).map((answer) => [answer.id, answer]));
  } catch (failure) {
    const error = errorText(failure);
    return new Map(targets.map(({ id }) => [id, { id, status: 'error' as const, error }]));
  }
}

type Settled = {
  readonly verdict: Verdict;
  readonly probe: Pick<PlanItem, 'probeStatus' | 'probeError'>;
  readonly overwritesExistingTag?: boolean;
};

function itemOf(companion: CompanionImage, tags: readonly string[], settled: Settled, baseCommitId: string | null): PlanItem {
  const { verdict, probe, overwritesExistingTag } = settled;
  return {
    id: companion.id, label: companion.label, image: companion.image, tags, included: verdict.included, defaultIncluded: verdict.included,
    reason: verdict.reason, defaultReason: verdict.reason, locked: false, hasVerify: companion.verifyCommand !== undefined,
    baseCommitId,
    ...(overwritesExistingTag ? { overwritesExistingTag: true } : {}),
    ...(companion.verifyCommand === undefined ? {} : { verifyCommand: companion.verifyCommand }), ...probe,
  };
}

/** A companion whose registry or diff could not be read stays out until the owner says otherwise. */
const failed = (error: string): Settled => ({ verdict: OUT('probe_failed'), probe: { probeStatus: 'error', probeError: error } });
const probeFailure = (judged: Extract<Judged, { kind: 'registry' }>, error: string): Settled =>
  judged.onError ? { verdict: judged.onError, probe: { probeStatus: 'error', probeError: error } } : failed(error);

function settle(judged: Judged, answer: ProbeAnswer | undefined): Settled {
  if (judged.kind === 'settled') return { verdict: judged, probe: { probeStatus: 'skipped', probeError: null } };
  if (judged.kind === 'unknown') return failed(judged.why);
  if (answer === undefined) return probeFailure(judged, 'The registry gave no answer for this image');
  if (answer.status === 'error') return probeFailure(judged, answer.error ?? 'The registry could not be asked');
  if (answer.status === 'exists' && judged.diffError !== undefined) return failed(judged.diffError);
  const overwrites = answer.status === 'exists' && judged.changed === true;
  return {
    verdict: answer.status === 'exists' ? judged.exists : judged.missing,
    probe: { probeStatus: answer.status, probeError: null },
    ...(overwrites ? { overwritesExistingTag: true } : {}),
  };
}

/** `item` with the owner's choice laid over the policy's: toggling back to the policy's own verdict restores its reason. */
function withChoice(item: PlanItem, include: boolean): PlanItem {
  if (item.locked) return item;
  return include === item.defaultIncluded ? { ...item, included: include, reason: item.defaultReason } : { ...item, included: include, reason: 'owner_override' };
}

/** Refuses unknown image ids and any attempt to leave the primary image out. */
export function validateImageOverrides(knownIds: Iterable<string>, overrides: ImageOverrides): void {
  const known = new Set(knownIds);
  for (const [id, include] of Object.entries(overrides)) {
    if (!known.has(id)) throw new Error(`The release has no companion image ${JSON.stringify(id)}`);
    if (id === 'primary' && !include) throw new Error('The primary image is always published');
  }
}

/**
 * `plan` with the owner's `overrides` applied over each companion's policy verdict. The primary image cannot be left
 * out and an id the plan does not hold is refused, so a mistaken toggle never goes unnoticed.
 */
export function applyImageOverrides(plan: PublishPlan, overrides: ImageOverrides): PublishPlan {
  validateImageOverrides(plan.items.map((item) => item.id), overrides);
  return { ...plan, items: plan.items.map((item) => (Object.hasOwn(overrides, item.id) ? withChoice(item, overrides[item.id] === true) : item)) };
}

/** Whether the registry (or the diff) could not be read for some image: a release that goes by itself waits for the owner instead. */
export const hasProbeErrors = (plan: PublishPlan | null | undefined): boolean => plan?.items.some((item) => item.probeStatus === 'error') ?? false;

/** Whether any changed image in the plan would overwrite an existing tag on the registry: an auto-release waits for the owner instead. */
export const hasOverwriteWarnings = (plan: PublishPlan | null | undefined): boolean => plan?.items.some((item) => item.overwritesExistingTag === true) ?? false;

/**
 * The publish plan of a release with companion images, or null for one without (a single-image release publishes as
 * ever). A companion whose registry could not be asked is left out as `probe_failed`, never crashing the gate.
 */
export async function computePublishPlan(inputs: PlanInputs): Promise<PublishPlan | null> {
  const { target, version, baseCommitId } = inputs;
  const companions = 'registry' in target ? target.companions ?? [] : [];
  if (!('registry' in target) || companions.length === 0) return null;
  const readSources = createSourceReader(inputs.readHeadFile);
  const loadDiff = createDiffLoader(inputs);
  const [judged, warnings] = await Promise.all([
    Promise.all(companions.map(async (companion) => {
      const companionBase = baseCommitFor(inputs, companion.id);
      const needsDiff = companionBase !== null && (companion.publishPolicy === 'on_change' || companion.publishPolicy === 'if_missing');
      const [changed, paths] = needsDiff
        ? await Promise.all([loadDiff(companionBase), effectiveWatchPaths(companion, readSources)])
        : [[] as readonly string[], [] as readonly string[]];
      return { companion, tags: tagsOf(companion, version), baseCommitId: companionBase, judged: judge(companion, companionBase, changed, paths) };
    })),
    watchWarnings(companions, readSources),
  ]);
  const answers = await askRegistry(inputs.probe, judged.flatMap(({ companion, tags, judged: verdict }) =>
    verdict.kind === 'registry' ? [{ id: companion.id, image: companion.image, tag: probeTagOf(tags, verdict.changed === true) }] : []));
  const primary: PlanItem = {
    id: 'primary', label: 'Primary image', image: target.image, tags: [version, 'latest'], included: true, defaultIncluded: true, reason: 'primary',
    defaultReason: 'primary', locked: true, hasVerify: false, probeStatus: 'skipped', probeError: null,
  };
  const items = judged.map(({ companion, tags, baseCommitId: companionBase, judged: verdict }) => {
    const item = itemOf(companion, tags, settle(verdict, answers.get(companion.id)), companionBase);
    const unwatchedSources = warnings.get(companion.id);
    return unwatchedSources ? { ...item, unwatchedSources } : item;
  });
  const ids = new Set(companions.map(({ id }) => id));
  const kept = Object.fromEntries(Object.entries(inputs.overrides).filter(([id]) => ids.has(id)));
  return applyImageOverrides({ computedAt: inputs.now, baseCommitId, headCommitId: inputs.headCommitId, items: [primary, ...items] }, kept);
}
