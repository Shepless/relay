// Which packs an agent gets: decided only from the slice's lanes, the agent's role and the packs assigned to the agent
// against each pack's frontmatter, so the same inputs always get the same packs, in the same (alphabetical) order.
import type { KnowledgePack } from './packs';

const WILDCARD = /[*?]/;
const GLOB_TOKENS: ReadonlyMap<string, string> = new Map([['**/', '(?:.*/)?'], ['**', '.*'], ['*', '[^/]*'], ['?', '[^/]']]);

/** `glob` as an anchored regular expression: `**` crosses folders, `*` and `?` stay within one. */
function globToRegExp(glob: string): RegExp {
  const source = glob
    .split(/(\*\*\/|\*\*|\*|\?)/)
    .map((part) => GLOB_TOKENS.get(part) ?? part.replace(/[.+^${}()|[\]\\]/g, '\\$&'))
    .join('');
  return new RegExp(`^${source}$`);
}

/** The literal head of a glob, up to its first wildcard. */
const literalHead = (glob: string): string => glob.split(WILDCARD)[0] ?? '';

/** A plain path read as a folder: everything under it. */
const asFolder = (path: string): string => (path.endsWith('/') ? path : `${path}/`);

/** Whether a file path is one `glob` covers; a glob with no wildcard is that file or a folder holding it. */
export function pathMatches(glob: string, path: string): boolean {
  if (!WILDCARD.test(glob)) return path === glob || path.startsWith(asFolder(glob));
  return globToRegExp(glob).test(path);
}

/**
 * Whether plain path `plain` (a file or a folder) and `glob` can name a common file: the glob covers it, the glob lies
 * inside it, or a recursive glob's literal head holds it (`src/**\/*.ts` and `src/a`).
 */
const plainMeets = (plain: string, glob: string): boolean => {
  const head = literalHead(glob);
  return pathMatches(glob, plain) || head.startsWith(asFolder(plain))
    || (glob.includes('**') && asFolder(plain).startsWith(head));
};

/**
 * Whether two globs can name a common file. A plain path is a file the other names or a folder holding it; two
 * wildcard globs overlap when one's literal head lies inside the other's (`src/**` and `src/a/*.ts`), which may
 * over-match by a file-name pattern but never misses a pack.
 */
function globsOverlap(a: string, b: string): boolean {
  const [plainA, plainB] = [!WILDCARD.test(a), !WILDCARD.test(b)];
  if (plainA && plainB) return plainMeets(a, b) || plainMeets(b, a);
  if (plainA) return plainMeets(a, b);
  if (plainB) return plainMeets(b, a);
  const [headA, headB] = [literalHead(a), literalHead(b)];
  return headA.startsWith(headB) || headB.startsWith(headA);
}

/** What an agent is doing: the lanes (globs) its slice may change, the role it plays and the packs assigned to it. */
export interface MatchInput {
  readonly lanes: readonly string[];
  readonly role: string;
  /** Pack names given to the agent itself; a name with no pack is skipped. */
  readonly knowledgePacks?: readonly string[];
}

/**
 * The packs for `input`, alphabetical by name and each at most once: every-agent packs, the role's packs (role compared
 * ignoring case), the agent's assigned packs and packs whose paths meet a lane.
 */
export function matchPacks(packs: readonly KnowledgePack[], input: MatchInput): KnowledgePack[] {
  const role = input.role.trim().toLowerCase();
  const assigned = new Set(input.knowledgePacks ?? []);
  return packs
    .filter((pack) => pack.everyone || pack.roles.some((r) => r.toLowerCase() === role) || assigned.has(pack.name)
      || pack.paths.some((path) => input.lanes.some((lane) => globsOverlap(path, lane))))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
