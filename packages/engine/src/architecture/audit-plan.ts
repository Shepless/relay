// The Deep audit's plan: every eligible file is given to exactly one Code Reader, in folder-aligned groups, within
// spending limits. Pure and independent of input order.
import { posix } from 'node:path';
import { oversizedFileProblem, type InputEnvelope } from './audit-capacity';
import { eligiblePaths } from './read-coverage';

const MAX_GROUP_FILES = 40;
/** Up to this many groups start without being asked. */
export const AUTO_MAX_CHUNKS = 8;
export const HARD_MAX_CHUNKS = 32;
/** Readers plus the map, seams, structure and synthesis sessions. */
export const HARD_MAX_SESSIONS = HARD_MAX_CHUNKS + 4;
/** With fewer parts, the Readers already see across what few seams there are. */
export const MIN_SEAM_PARTS = 3;

interface PlanFile { readonly path: string; readonly partId?: string | null; readonly bytes: number }

interface PlanInput {
  readonly files: readonly PlanFile[];
  readonly parts: readonly { readonly id: string; readonly path: string }[];
  /** The Code Reader route's limits. */
  readonly envelope: InputEnvelope;
  /** Whether the Architect has to draw the map first. */
  readonly mapDue: boolean;
}

/** Only a Reader owns source; every other kind runs on the Architect. */
type AuditPass =
  | { readonly kind: 'reader'; readonly label: string; readonly partId: string | null; readonly files: readonly string[] }
  | { readonly kind: 'map' | 'seams' | 'structure' | 'synthesis' };

export type PassKind = AuditPass['kind'];

/** `chunks` is the Reader count, or for a plan refused early the least it could be. Only `ready` and `confirm` launch. */
type AuditPlan =
  | { readonly state: 'ready' | 'confirm'; readonly chunks: number; readonly passes: readonly AuditPass[] }
  | { readonly state: 'blocked'; readonly chunks: number; readonly passes: readonly []; readonly reason: string }
  | { readonly state: 'empty'; readonly chunks: 0; readonly passes: readonly [] };

/** Ordinal, never locale. */
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** With its trailing slash; empty at the repo root. */
const parentOf = (path: string): string => path.slice(0, path.lastIndexOf('/') + 1);

const blocked = (reason: string, chunks = 0): AuditPlan => ({ state: 'blocked', chunks, passes: [], reason });
const overLimit = (chunks: number, atLeast: string): AuditPlan => blocked(
  `A Deep audit of this project needs ${atLeast}${chunks} reading groups; the limit is ${HARD_MAX_CHUNKS}. Use a Fast review.`, chunks,
);

/** The eligible files of each part in folder order; partless ones share the root partition, keyed ''. */
function partitions(files: readonly PlanFile[]): [string, PlanFile[]][] {
  const byPart = new Map<string, PlanFile[]>();
  for (const file of files) {
    const id = file.partId ?? '';
    const own = byPart.get(id);
    if (own) own.push(file);
    else byPart.set(id, [file]);
  }
  for (const own of byPart.values()) own.sort((a, b) => compare(parentOf(a.path), parentOf(b.path)) || compare(a.path, b.path));
  return [...byPart].sort(([a], [b]) => compare(a, b));
}

const fewestGroups = (files: readonly PlanFile[], sourceBytes: number): number => Math.max(
  Math.ceil(files.length / MAX_GROUP_FILES),
  Math.ceil(files.reduce((sum, file) => sum + file.bytes, 0) / sourceBytes),
);

/** Fewest groups, then fewest cuts inside a folder, then the most even sizes; `from` is where the last group starts. */
interface Cost { readonly groups: number; readonly cuts: number; readonly squares: number; readonly from: number }

const cheaper = (a: Cost, b: Cost): boolean => (a.groups - b.groups || a.cuts - b.cuts || a.squares - b.squares) < 0;

/** The best way to group the first `end` files, given the best for every shorter prefix; ties keep the latest cut. */
function bestEndingAt(files: readonly PlanFile[], end: number, best: readonly Cost[], sourceBytes: number): Cost {
  let chosen: Cost | undefined;
  let bytes = 0;
  for (let from = end - 1; from >= Math.max(0, end - MAX_GROUP_FILES); from -= 1) {
    bytes += files[from]!.bytes;
    if (bytes > sourceBytes) break;
    const before = best[from]!;
    const cut = from > 0 && parentOf(files[from - 1]!.path) === parentOf(files[from]!.path) ? 1 : 0;
    const cost = { groups: before.groups + 1, cuts: before.cuts + cut, squares: before.squares + (end - from) ** 2, from };
    if (!chosen || cheaper(cost, chosen)) chosen = cost;
  }
  return chosen!;
}

/** Contiguous groups of a folder-ordered list. Every file must fit `sourceBytes` on its own. */
function groupsOf(files: readonly PlanFile[], sourceBytes: number): PlanFile[][] {
  const best: Cost[] = [{ groups: 0, cuts: 0, squares: 0, from: 0 }];
  for (let end = 1; end <= files.length; end += 1) best.push(bestEndingAt(files, end, best, sourceBytes));
  const groups: PlanFile[][] = [];
  for (let end = files.length; end > 0; end = best[end]!.from) groups.push(files.slice(best[end]!.from, end));
  return groups.reverse();
}

/** The deepest folder holding every file of a group, with its trailing slash. */
function commonFolder(files: readonly PlanFile[]): string {
  let folder = parentOf(files[0]!.path);
  while (!files.every((file) => file.path.startsWith(folder))) folder = parentOf(folder.slice(0, -1));
  return folder;
}

/** Such as `web/screens`: the part's folder name, then the group's folder inside it without a leading `src/`. */
function labelOf(files: readonly PlanFile[], partPath: string | undefined): string {
  const root = partPath === undefined || partPath === '.' ? '' : `${partPath}/`;
  const folder = commonFolder(files);
  const inside = (folder.startsWith(root) ? folder.slice(root.length) : folder).replace(/^src\//, '').slice(0, -1);
  const label = [posix.basename(root), inside].filter(Boolean).join('/') || 'root';
  // Leaves room for a split's number within the 120 characters a label may have.
  return label.slice(-110);
}

/** Numbers the labels several groups share, in plan order. */
function numbered(labels: readonly string[]): string[] {
  const total = new Map<string, number>();
  for (const label of labels) total.set(label, (total.get(label) ?? 0) + 1);
  const seen = new Map<string, number>();
  return labels.map((label) => {
    if (total.get(label) === 1) return label;
    const at = (seen.get(label) ?? 0) + 1;
    seen.set(label, at);
    return `${label} (${at})`;
  });
}

function assertEveryFileOwnedOnce(readers: readonly { readonly files: readonly string[] }[], eligible: ReadonlySet<string>): void {
  const owned = readers.flatMap((reader) => reader.files);
  if (owned.length !== eligible.size || new Set(owned).size !== eligible.size || !owned.every((path) => eligible.has(path))) {
    throw new Error('The Deep audit plan does not give every eligible file to exactly one Reader.');
  }
}

function passesOf(split: readonly [string, PlanFile[][]][], { parts, mapDue }: PlanInput): AuditPass[] {
  const pathOf = new Map(parts.map((part) => [part.id, part.path]));
  const groups = split.flatMap(([partId, own]) => own.map((files) => ({ partId, files })));
  const labels = numbered(groups.map(({ partId, files }) => labelOf(files, pathOf.get(partId))));
  const readers = groups.map(({ partId, files }, at) => ({
    kind: 'reader' as const, label: labels[at]!, partId: partId || null, files: files.map((file) => file.path),
  }));
  const partCount = split.filter(([partId]) => partId !== '').length;
  return [
    ...(mapDue ? [{ kind: 'map' as const }] : []),
    ...readers,
    ...(partCount >= MIN_SEAM_PARTS ? [{ kind: 'seams' as const }] : []),
    { kind: 'structure' }, { kind: 'synthesis' },
  ];
}

export function planDeepAudit(input: PlanInput): AuditPlan {
  const paths = new Set(input.files.map((file) => posix.normalize(file.path)));
  if (paths.size !== input.files.length) throw new Error('The same file is listed twice in the Deep audit inventory.');
  const eligible = eligiblePaths(input.files);
  if (eligible.size === 0) return { state: 'empty', chunks: 0, passes: [] };
  if (!input.envelope.ok) return blocked(input.envelope.reason);
  const { sourceBytes } = input.envelope;
  const files = input.files.filter((file) => eligible.has(file.path));
  const oversized = oversizedFileProblem(files, sourceBytes);
  if (oversized) return blocked(oversized);
  const byPart = partitions(files);
  const least = byPart.reduce((sum, [, own]) => sum + fewestGroups(own, sourceBytes), 0);
  if (least > HARD_MAX_CHUNKS) return overLimit(least, 'at least ');
  const split = byPart.map(([partId, own]): [string, PlanFile[][]] => [partId, groupsOf(own, sourceBytes)]);
  const chunks = split.reduce((sum, [, own]) => sum + own.length, 0);
  if (chunks > HARD_MAX_CHUNKS) return overLimit(chunks, '');
  const passes = passesOf(split, input);
  assertEveryFileOwnedOnce(passes.flatMap((pass) => (pass.kind === 'reader' ? [pass] : [])), eligible);
  return { state: chunks > AUTO_MAX_CHUNKS ? 'confirm' : 'ready', chunks, passes };
}
