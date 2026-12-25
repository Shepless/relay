// Code evidence for Architecture findings: the quote reader and matcher, strict multi-site verification and stable IDs
// for Structure findings, and the zero-token re-check of everything a stored finding rests on. A leaf, so review and
// scan can both use it.
import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { ArchitectureEvidenceSite, ArchitectureSemanticFinding } from './review';

/** Shorter quotes (a brace, a lone keyword) appear everywhere and prove nothing. */
export const MIN_QUOTE_CHARS = 12;
/** Room for the longest quote the prompt allows, at 150 characters a line. */
export const MAX_QUOTE_CHARS = 1_200;
const MAX_QUOTE_LINES = 8;
const MAX_SUPPORT_SITES = 2;
const MAX_FILE_BYTES = 512 * 1024;

export const trimmedLines = (code: string): string[] => code.split('\n').map((line) => line.trim());

/** The 1-based start line of every place the quote occurs, ignoring only indentation. `wholeLines` stops a one-line
 *  quote, or the first and last line of a longer one, from matching part of a line. */
export function occurrencesOf(content: readonly string[], quote: readonly string[], wholeLines = false): number[] {
  const last = quote.length - 1;
  const matchesAt = (start: number): boolean => quote.every((line, i) => {
    const actual = content[start + i] ?? '';
    if (wholeLines) return actual === line;
    if (last === 0) return actual.includes(line);
    if (i === 0) return actual.endsWith(line);
    return i === last ? actual.startsWith(line) : actual === line;
  });
  const starts: number[] = [];
  for (let start = 0; start + last < content.length; start += 1) if (matchesAt(start)) starts.push(start + 1);
  return starts;
}

const nearest = (starts: readonly number[], near: number): number | null =>
  (starts.length === 0 ? null : starts.reduce((best, at) => (Math.abs(at - near) < Math.abs(best - near) ? at : best)));

/** Where the quote now starts, taking the occurrence nearest `near`; null when the code is no longer there. */
const findQuoteLine = (content: readonly string[], quote: string, near: number, wholeLines = false): number | null =>
  nearest(occurrencesOf(content, trimmedLines(quote.trim()), wholeLines), near);

const isMissing = (error: unknown): boolean => ['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '');

/** A file's lines ready for quote matching; null when it is gone or too large to have been quoted. */
export async function readQuotableLines(path: string): Promise<string[] | null> {
  try {
    const info = await stat(path);
    return info.isFile() && info.size <= MAX_FILE_BYTES ? trimmedLines(await readFile(path, 'utf8')) : null;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** Where `path` really is, links followed; null when it leads outside the repository, through `..` or a link. Throws
 *  for a path that is not there. */
export async function realRepoPath(repoDir: string, path: string): Promise<string | null> {
  if (isAbsolute(path) || path.split(/[\\/]/).includes('..')) return null;
  const real = await realpath(join(repoDir, path));
  const inside = relative(await realpath(repoDir), real);
  return inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside) ? null : real;
}

/** As `readQuotableLines`, but null for any path that leads outside the repository. */
async function readRepoLines(repoDir: string, path: string): Promise<string[] | null> {
  try {
    const real = await realRepoPath(repoDir, path);
    return real === null ? null : await readQuotableLines(real);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** A Structure claim as the model made it: a primary location and the other locations it cannot stand without. */
export interface StructureClaim extends ArchitectureEvidenceSite {
  readonly kind: ArchitectureSemanticFinding['kind'];
  readonly support: readonly ArchitectureEvidenceSite[];
}

export interface VerifiedStructureEvidence extends ArchitectureEvidenceSite {
  readonly key: string;
  readonly support: readonly ArchitectureEvidenceSite[];
}

/** Kinds a later audit may swap for one another while describing the same problem. */
const REASON_FAMILIES: Partial<Record<StructureClaim['kind'], string>> = { built_twice: 'duplication', competing_approaches: 'duplication' };

/** An ID from the reason and the places only, so order, wording and line numbers never lose "Keep as-is". */
export function structureKey(kind: StructureClaim['kind'], sites: readonly Pick<ArchitectureEvidenceSite, 'path' | 'symbol'>[]): string {
  const anchors = [...new Set(sites.map(({ path, symbol }) => JSON.stringify([path, symbol ?? ''])))].sort();
  return `structure:v1:${createHash('sha256').update(JSON.stringify([REASON_FAMILIES[kind] ?? kind, anchors])).digest('hex')}`;
}

interface VerifiedSite { readonly site: ArchitectureEvidenceSite; readonly endLine: number; readonly text: string }

/** A symbol counts towards the ID only when the file really names it. */
const namedIn = (content: readonly string[], symbol: string): boolean => {
  if (!/^[\w$.#]{1,80}$/.test(symbol)) return false;
  const pattern = new RegExp(`(?<![\\w$])${symbol.replace(/[.$]/g, '\\$&')}(?![\\w$])`);
  return content.some((line) => pattern.test(line));
};

async function verifySite(
  repoDir: string, { path, quote, quoteLine, symbol }: ArchitectureEvidenceSite, files: ReadonlySet<string>,
): Promise<VerifiedSite | null> {
  const lines = trimmedLines(quote.trim());
  const sized = lines.length <= MAX_QUOTE_LINES && quote.length <= MAX_QUOTE_CHARS && lines.join('').length >= MIN_QUOTE_CHARS;
  if (!sized || !files.has(path)) return null;
  const content = await readRepoLines(repoDir, path);
  const start = content ? nearest(occurrencesOf(content, lines, true), quoteLine) : null;
  if (!content || start === null) return null;
  return {
    site: { path, quote: quote.replace(/^\s*\n|\s+$/g, ''), quoteLine: start, ...(symbol && namedIn(content, symbol) ? { symbol } : {}) },
    endLine: start + lines.length - 1, text: lines.join('\n'),
  };
}

/** Two sites in one file must be different code on lines that do not overlap. */
const collides = (a: VerifiedSite, b: VerifiedSite): boolean => a.site.path === b.site.path
  && (a.text === b.text || (a.site.quoteLine <= b.endLine && b.site.quoteLine <= a.endLine));

/**
 * Checks every location a Structure claim rests on and rejects the whole claim if any fails. Only
 * `mixed_responsibilities` may rest on one file; every other claim is about at least two.
 */
export async function verifyStructureEvidence(
  repoDir: string, claim: StructureClaim, inventory: { readonly files: ReadonlySet<string> },
): Promise<VerifiedStructureEvidence | null> {
  if (claim.support.length < 1 || claim.support.length > MAX_SUPPORT_SITES) return null;
  const verified: VerifiedSite[] = [];
  for (const site of [claim, ...claim.support]) {
    const found = await verifySite(repoDir, site, inventory.files);
    if (!found || verified.some((other) => collides(other, found))) return null;
    verified.push(found);
  }
  const sites = verified.map(({ site }) => site);
  if (claim.kind !== 'mixed_responsibilities' && new Set(sites.map(({ path }) => path)).size < 2) return null;
  const [primary, ...support] = sites;
  return { ...primary!, support, key: structureKey(claim.kind, sites) };
}

export interface EvidenceCheck {
  readonly status: 'open' | 'may_be_fixed';
  readonly quoteLine?: number;
  readonly support?: readonly ArchitectureEvidenceSite[];
}

/** What a check was made against, so it is never applied to a finding that has since been given other evidence. */
export const evidenceRevision = ({ path, quote, support }: ArchitectureSemanticFinding): string =>
  JSON.stringify([path, quote, support?.map((site) => [site.path, site.quote])]);

/**
 * Re-reads every location a stored finding rests on: any one that is gone or changed makes it "May be fixed". Structure
 * findings are held to the whole lines they were verified on. `files` keeps each file to one read across findings.
 */
export async function checkEvidence(
  repoDir: string, finding: ArchitectureSemanticFinding, files: Map<string, string[] | null>,
): Promise<EvidenceCheck> {
  const strict = finding.area === 'structure';
  const read = async (path: string): Promise<string[] | null> => {
    const cached = `${strict}:${path}`;
    if (!files.has(cached)) files.set(cached, await (strict ? readRepoLines(repoDir, path) : readQuotableLines(join(repoDir, path))));
    return files.get(cached) ?? null;
  };
  let holds = true;
  const locate = async (path: string, quote: string | undefined, quoteLine: number | undefined): Promise<number | undefined> => {
    const content = await read(path);
    // Findings stored before quotes were verified can only be told apart by their file still being there.
    const line = content && quote !== undefined ? findQuoteLine(content, quote, quoteLine ?? 1, strict) : null;
    if (!content || (quote !== undefined && line === null)) holds = false;
    return line ?? quoteLine;
  };
  const quoteLine = await locate(finding.path, finding.quote, finding.quoteLine);
  const support: ArchitectureEvidenceSite[] = [];
  for (const site of finding.support ?? []) {
    support.push({ ...site, quoteLine: (await locate(site.path, site.quote, site.quoteLine)) ?? site.quoteLine });
  }
  return {
    status: holds ? 'open' : 'may_be_fixed',
    ...(quoteLine === undefined ? {} : { quoteLine }), ...(finding.support ? { support } : {}),
  };
}
