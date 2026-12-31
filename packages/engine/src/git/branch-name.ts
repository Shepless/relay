import type { SqlConnection } from '@relay-v3/storage';
import { runGit } from './git';

export type TicketProvider = 'github' | 'jira' | (string & {});

/** Characters Git forbids in a ref, plus anything that is not a plain word character. */
const UNSAFE_REF = /[^A-Za-z0-9._-]+/g;

function safeRefPart(text: string): string {
  return text
    .replace(UNSAFE_REF, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/\.lock$/i, '')
    .replace(/^[-.]+|[-.]+$/g, '');
}

/** `ENG-142` stays as written (upper-cased); GitHub `#142`, `142` or `owner/repo#142` becomes `gh-142`. */
export function normalizeTicketKey(provider: TicketProvider, externalKey: string): string {
  const key = externalKey.trim();
  if (provider === 'github') {
    // Only a bare or `#`/`/`/`gh-`-led number is an issue number; an opaque node ID that merely ends in digits is not.
    const number = /(?:^|#|\/|gh-)(\d+)$/i.exec(key)?.[1];
    return number === undefined ? safeRefPart(key).toLowerCase() : `gh-${Number(number)}`;
  }
  return safeRefPart(provider === 'jira' ? key.toUpperCase() : key);
}

/** Lowercase ASCII kebab-case, at most `maxLen` characters, never empty. */
export function slugifyBranchText(text: string, maxLen = 40): string {
  const slug = text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .replace(/\.lock$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '');
  if (slug.length <= maxLen) return slug || 'work';
  const boundary = slug.lastIndexOf('-', maxLen);
  return slug.slice(0, boundary < 0 ? maxLen : boundary) || 'work';
}

/** A title often starts with its own ticket or milestone key; drop it so the branch does not say it twice. */
function titleSlug(title: string, ...keys: (string | null | undefined)[]): string {
  let slug = slugifyBranchText(title, 200);
  for (const key of keys) {
    if (key === null || key === undefined || key === '') continue;
    const prefix = `${slugifyBranchText(key, 200)}-`;
    if (slug.startsWith(prefix) && slug.length > prefix.length) slug = slug.slice(prefix.length);
  }
  return slugifyBranchText(slug);
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

interface Names {
  milestoneCode?: string | null;
  epicKey?: string | null;
  title: string;
}

/** The label a milestone's branches live under: its linked epic wins over its own code. */
function scope(names: Pick<Names, 'milestoneCode' | 'epicKey'>): string | null {
  const raw = names.epicKey || names.milestoneCode;
  return raw ? safeRefPart(raw) || null : null;
}

export function formatMilestoneBranch(input: Names & { fallbackId: string }): string {
  const head = scope(input) ?? `milestone-${slugifyBranchText(input.fallbackId, 8)}`;
  return `${head}/${titleSlug(input.title, head)}`;
}

export interface SliceNames extends Names {
  slicePosition?: number | null;
  ticketKey?: string | null;
}

/** Ticket key unless it only repeats the milestone's own epic. */
function distinctTicket(input: SliceNames, head: string | null): string | null {
  const ticket = input.ticketKey ? safeRefPart(input.ticketKey) : '';
  return ticket === '' || ticket === head ? null : ticket;
}

export function formatSliceBranch(input: SliceNames): string {
  const head = scope(input);
  const ticket = distinctTicket(input, head);
  const slug = titleSlug(input.title, head, ticket);
  if (head !== null) {
    if (ticket !== null) return `${head}/${ticket}/${slug}`;
    return `${head}/${input.slicePosition ? `${pad2(input.slicePosition)}-` : ''}${slug}`;
  }
  return ticket !== null ? `${ticket}/${slug}` : `quick/${slug}`;
}

export function formatPairBranch(input: SliceNames & { sessionId: string }): string {
  const head = scope(input);
  const ticket = distinctTicket(input, head);
  if (head === null && ticket === null) return `pair/${input.title.trim() === '' ? input.sessionId.slice(0, 8) : slugifyBranchText(input.title)}`;
  return formatSliceBranch(input);
}

export interface BranchContext extends SliceNames {
  milestoneId: string | null;
  milestoneTitle: string | null;
}

interface KeyRow { provider: string; key: string }

/**
 * The ticket key one owner is linked to; GitHub/Jira only (a Local backlog item has no ticket), `pr_fix` links never name work.
 * An `external_links` row carries the human key (`#142`), so it always wins over a `work_links` row, whose `remote_id` is the
 * provider's own ID (a GitHub node ID). A work link (the only link a pairing chat has) is read through the external link it was
 * started with, matched on its item key; a GitHub work link with no such row has no human key and names nothing.
 */
function keyOf(conn: SqlConnection, column: 'slice_id' | 'milestone_id' | 'session_id', id: string): string | null {
  const rows = conn.prepare(
    `SELECT provider, key FROM (
       SELECT 0 AS rank, provider, external_key AS key, updated_at AS at FROM external_links
        WHERE ${column === 'session_id' ? '0' : `${column} = ?1`} AND kind <> 'pr_fix' AND provider IN ('github', 'jira')
       UNION ALL
       SELECT 1, w.source, coalesce(e.external_key, w.remote_id), w.created_at FROM work_links w
         LEFT JOIN external_links e ON e.provider = w.source AND e.scope_id = w.namespace AND e.remote_id = w.remote_id
        WHERE w.${column} = ?1 AND w.ended_at IS NULL AND w.source IN ('github', 'jira')
          AND coalesce(e.kind, '') <> 'pr_fix' AND (w.source <> 'github' OR e.id IS NOT NULL)
     ) ORDER BY rank, at, key LIMIT 1`,
  ).all(id) as unknown as KeyRow[];
  const row = rows[0];
  return row === undefined ? null : normalizeTicketKey(row.provider, row.key) || null;
}

interface Anchor { title: string; sliceId: string | null; milestoneId: string | null }

function anchorOf(conn: SqlConnection, ids: { sliceId?: string; milestoneId?: string; sessionId?: string }): Anchor & { slicePosition: number | null } {
  let anchor: Anchor = { title: '', sliceId: ids.sliceId ?? null, milestoneId: ids.milestoneId ?? null };
  if (ids.sessionId !== undefined) {
    const session = conn.prepare(
      `SELECT s.title AS title, w.slice_id AS sliceId, w.milestone_id AS milestoneId
         FROM sessions s LEFT JOIN worktree_sessions w ON w.session_id = s.id WHERE s.id = ?`,
    ).get(ids.sessionId) as unknown as Anchor | undefined;
    if (session !== undefined) anchor = { title: session.title, sliceId: anchor.sliceId ?? session.sliceId, milestoneId: anchor.milestoneId ?? session.milestoneId };
  }
  const slice = anchor.sliceId === null ? undefined : conn.prepare('SELECT title, position, milestone_id AS milestoneId FROM slices WHERE id = ?')
    .get(anchor.sliceId) as { title: string; position: number; milestoneId: string } | undefined;
  if (slice === undefined) return { ...anchor, slicePosition: null };
  return { title: slice.title, sliceId: anchor.sliceId, milestoneId: anchor.milestoneId ?? slice.milestoneId, slicePosition: slice.position };
}

function ticketKeyOf(conn: SqlConnection, sliceId: string | null, sessionId: string | undefined): string | null {
  if (sliceId !== null) return keyOf(conn, 'slice_id', sliceId);
  return sessionId === undefined ? null : keyOf(conn, 'session_id', sessionId);
}

export function resolveBranchContext(conn: SqlConnection, ids: { sliceId?: string; milestoneId?: string; sessionId?: string }): BranchContext {
  const anchor = anchorOf(conn, ids);
  const milestone = anchor.milestoneId === null ? undefined : conn.prepare('SELECT code, title FROM milestones WHERE id = ?')
    .get(anchor.milestoneId) as { code: string | null; title: string } | undefined;
  const milestoneId = milestone === undefined ? null : anchor.milestoneId;
  return {
    milestoneId,
    milestoneTitle: milestone?.title ?? null,
    milestoneCode: milestone?.code ?? null,
    epicKey: milestoneId === null ? null : keyOf(conn, 'milestone_id', milestoneId),
    slicePosition: anchor.slicePosition,
    ticketKey: ticketKeyOf(conn, anchor.sliceId, ids.sessionId),
    title: anchor.title === '' ? (milestone?.title ?? '') : anchor.title,
  };
}

/** Whether two branch names cannot both exist: equal, or one is a directory of the other (`a/b` vs `a/b/c`). */
const clashes = (a: string, b: string): boolean => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/** `candidate` with `-2`, `-3`, ... added until it clashes with no local branch and nothing in `extraTaken`. When an existing branch is a parent of the candidate (`a/b` vs `a/b/c`) the suffix goes on that parent (`a/b-2/c`), since suffixing the tail could never clear it. */
export async function pickAvailableBranch(repoDir: string, candidate: string, extraTaken: Iterable<string> = []): Promise<string> {
  const listed = await runGit(repoDir, ['for-each-ref', '--format=%(refname)', 'refs/heads']);
  const taken = [...listed.split('\n').filter((ref) => ref !== '').map((ref) => ref.slice('refs/heads/'.length)), ...extraTaken];
  const parent = taken.filter((other) => candidate.startsWith(`${other}/`)).sort((a, b) => a.length - b.length)[0] ?? candidate;
  const tail = candidate.slice(parent.length);
  for (let n = 1; ; n++) {
    const name = n === 1 ? candidate : `${parent}-${n}${tail}`;
    if (!taken.some((other) => clashes(name, other))) return name;
  }
}
