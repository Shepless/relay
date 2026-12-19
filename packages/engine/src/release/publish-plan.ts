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
  /** The paths that changed between base and head (`git diff --name-only --no-renames`), read only when a policy needs them. */
  readonly changedFiles: () => Promise<readonly string[]>;
  /** Optional diagnostic read at headCommitId. Missing or unreadable files yield null. */
  readonly readHeadFile?: (path: string) => Promise<string | null>;
  readonly probe: PlanProbe;
  readonly overrides: ImageOverrides;
  readonly now: number;
}

/** What a host gives a gate to plan by: the release's pinned deployment, its head commit, and the reads the plan may need. */
export type GateFacts = Pick<PlanInputs, 'target' | 'headCommitId' | 'changedFiles' | 'readHeadFile' | 'probe'>;

type Verdict = { readonly included: boolean; readonly reason: DefaultReason };
/** A companion's verdict: settled by its policy, or by what the registry holds of its image. */
type Judged = ({ readonly kind: 'settled' } & Verdict) | { readonly kind: 'registry'; readonly exists: Verdict; readonly missing: Verdict }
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

/** The paths changed since the last release, or why they cannot be told; read once, and only when some companion is `on_change`. */
async function changedSince(inputs: PlanInputs, companions: readonly CompanionImage[]): Promise<readonly string[] | { readonly why: string }> {
  if (inputs.baseCommitId === null || !companions.some((companion) => companion.publishPolicy === 'on_change')) return [];
  try {
    return await inputs.changedFiles();
  } catch (failure) {
    return { why: `Could not list what changed since the last release: ${errorText(failure)}` };
  }
}

// Bound synchronous parsing of repository content. Oversized files are treated as unreadable.
const MAX_DOCKERFILE_CHARS = 256 * 1024;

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

async function watchWarnings(companions: readonly CompanionImage[], read: PlanInputs['readHeadFile']): Promise<Map<string, string[]>> {
  const warnings = new Map<string, string[]>();
  if (!read) return warnings;
  const files = new Map<string, Promise<string[] | null>>();
  await Promise.all(companions.map(async ({ id, publishPolicy, watchPaths, dockerfile = 'Dockerfile', context = '.' }) => {
    if (publishPolicy !== 'on_change' || !watchPaths?.length) return;
    const path = posix.normalize(dockerfile);
    let pending = files.get(path);
    if (!pending) {
      pending = read(path).then((text) => text === null || text.length > MAX_DOCKERFILE_CHARS ? null : dockerfileSources(text));
      files.set(path, pending);
    }
    const sources = await pending;
    if (!sources) return;
    const missed = unwatchedSources(path, context, sources, watchPaths);
    if (missed.length) warnings.set(id, missed);
  }));
  return warnings;
}

function judge(companion: CompanionImage, baseCommitId: string | null, changed: readonly string[] | { readonly why: string }): Judged {
  switch (companion.publishPolicy) {
    case 'always': return { kind: 'settled', ...IN('always') };
    case 'manual': return { kind: 'settled', ...OUT('manual') };
    case 'if_missing': return { kind: 'registry', exists: OUT('already_published'), missing: IN('missing_on_registry') };
    case 'on_change': {
      if (baseCommitId === null) return { kind: 'settled', ...IN('no_prior_release') };
      if ('why' in changed) return { kind: 'unknown', why: changed.why };
      if (changed.some((path) => matchesWatchPath(path, companion.watchPaths ?? []))) return { kind: 'settled', ...IN('watch_paths_changed') };
      return { kind: 'registry', exists: OUT('unchanged'), missing: IN('missing_on_registry') };
    }
  }
}

/** The tag whose presence says the image is out: the floating or fixed one, the release's own version when it has no other. */
const probeTagOf = (tags: readonly string[]): string => tags.at(-1) ?? '';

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

function itemOf(companion: CompanionImage, tags: readonly string[], verdict: Verdict, probe: Pick<PlanItem, 'probeStatus' | 'probeError'>): PlanItem {
  return {
    id: companion.id, label: companion.label, image: companion.image, tags, included: verdict.included, defaultIncluded: verdict.included,
    reason: verdict.reason, defaultReason: verdict.reason, locked: false, hasVerify: companion.verifyCommand !== undefined,
    ...(companion.verifyCommand === undefined ? {} : { verifyCommand: companion.verifyCommand }), ...probe,
  };
}

/** A companion whose registry or diff could not be read stays out until the owner says otherwise. */
const failed = (error: string): { verdict: Verdict; probe: Pick<PlanItem, 'probeStatus' | 'probeError'> } => ({ verdict: OUT('probe_failed'), probe: { probeStatus: 'error', probeError: error } });

function settle(judged: Judged, answer: ProbeAnswer | undefined): { verdict: Verdict; probe: Pick<PlanItem, 'probeStatus' | 'probeError'> } {
  if (judged.kind === 'settled') return { verdict: judged, probe: { probeStatus: 'skipped', probeError: null } };
  if (judged.kind === 'unknown') return failed(judged.why);
  if (answer === undefined) return failed('The registry gave no answer for this image');
  if (answer.status === 'error') return failed(answer.error ?? 'The registry could not be asked');
  return { verdict: answer.status === 'exists' ? judged.exists : judged.missing, probe: { probeStatus: answer.status, probeError: null } };
}

/** `item` with the owner's choice laid over the policy's: toggling back to the policy's own verdict restores its reason. */
function withChoice(item: PlanItem, include: boolean): PlanItem {
  if (item.locked) return item;
  return include === item.defaultIncluded ? { ...item, included: include, reason: item.defaultReason } : { ...item, included: include, reason: 'owner_override' };
}

/**
 * `plan` with the owner's `overrides` applied over each companion's policy verdict. The primary image cannot be left
 * out and an id the plan does not hold is refused, so a mistaken toggle never goes unnoticed.
 */
export function applyImageOverrides(plan: PublishPlan, overrides: ImageOverrides): PublishPlan {
  const known = new Set(plan.items.map((item) => item.id));
  for (const [id, include] of Object.entries(overrides)) {
    if (!known.has(id)) throw new Error(`The release has no companion image ${JSON.stringify(id)}`);
    if (id === 'primary' && !include) throw new Error('The primary image is always published');
  }
  return { ...plan, items: plan.items.map((item) => (Object.hasOwn(overrides, item.id) ? withChoice(item, overrides[item.id] === true) : item)) };
}

/** Whether the registry (or the diff) could not be read for some image: a release that goes by itself waits for the owner instead. */
export const hasProbeErrors = (plan: PublishPlan | null | undefined): boolean => plan?.items.some((item) => item.probeStatus === 'error') ?? false;

/**
 * The publish plan of a release with companion images, or null for one without (a single-image release publishes as
 * ever). A companion whose registry could not be asked is left out as `probe_failed`, never crashing the gate.
 */
export async function computePublishPlan(inputs: PlanInputs): Promise<PublishPlan | null> {
  const { target, version, baseCommitId } = inputs;
  const companions = 'registry' in target ? target.companions ?? [] : [];
  if (!('registry' in target) || companions.length === 0) return null;
  const [changed, warnings] = await Promise.all([changedSince(inputs, companions), watchWarnings(companions, inputs.readHeadFile)]);
  const judged = companions.map((companion) => ({ companion, tags: tagsOf(companion, version), judged: judge(companion, baseCommitId, changed) }));
  const answers = await askRegistry(inputs.probe, judged.filter(({ judged: verdict }) => verdict.kind === 'registry')
    .map(({ companion, tags }) => ({ id: companion.id, image: companion.image, tag: probeTagOf(tags) })));
  const primary: PlanItem = {
    id: 'primary', label: 'Primary image', image: target.image, tags: [version, 'latest'], included: true, defaultIncluded: true, reason: 'primary',
    defaultReason: 'primary', locked: true, hasVerify: false, probeStatus: 'skipped', probeError: null,
  };
  const items = judged.map(({ companion, tags, judged: verdict }) => {
    const { verdict: settled, probe } = settle(verdict, answers.get(companion.id));
    const item = itemOf(companion, tags, settled, probe);
    const unwatchedSources = warnings.get(companion.id);
    return unwatchedSources ? { ...item, unwatchedSources } : item;
  });
  const ids = new Set(companions.map(({ id }) => id));
  const kept = Object.fromEntries(Object.entries(inputs.overrides).filter(([id]) => ids.has(id)));
  return applyImageOverrides({ computedAt: inputs.now, baseCommitId, headCommitId: inputs.headCommitId, items: [primary, ...items] }, kept);
}
