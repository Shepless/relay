import { renderEngineeringStandards, type EngineeringStandard } from '@relay-v3/contract';
import { EngineeringStandardsStore, OwnersStore, type SqlConnection } from '@relay-v3/storage';
import { createHash } from 'node:crypto';
import { GUIDE_INDEX } from '../guardrails/guides';
import { readLivingDocsSnapshot } from './docs';

const FORMAT = 1;
const PACK = 'chat:engineering';
export type ContextRevisions = { format: number; host: number; project: number; owners: number };
type HostStandards = { rev: number; rows: readonly EngineeringStandard[]; onSnapshot?: (revisions: ContextRevisions) => void };

// Keep repository names literal even when they contain Markdown delimiters.
function literal(value: string): string {
  const fence = '`'.repeat(1 + Math.max(0, ...Array.from(value.matchAll(/`+/g), match => match[0].length)));
  return fence === '`' ? fence + value + fence : `${fence} ${value} ${fence}`;
}

export async function readCompactContext(conn: SqlConnection, readHost: () => Promise<HostStandards>) {
  const host = await readHost();
  return compactContext(conn, host);
}

function readLocalContext(conn: SqlConnection) {
  // Local edits can land during the host call. Take one snapshot after it resolves.
  return conn.transaction(() => ({
    project: new EngineeringStandardsStore(conn, 'project').read(),
    owners: new OwnersStore(conn).read(),
  }));
}

/** Audits read the saved baseline without reconciling owners or acknowledging chat delivery. */
export async function readProjectContext(
  conn: SqlConnection,
  readHost: () => Promise<HostStandards>,
  recordsDir: string,
  visit?: Parameters<typeof readLivingDocsSnapshot>[1],
): Promise<ReturnType<typeof readLocalContext> & {
  host: Pick<HostStandards, 'rev' | 'rows'>;
  docs: Awaited<ReturnType<typeof readLivingDocsSnapshot>>;
}> {
  const { rev, rows } = await readHost();
  const local = readLocalContext(conn);
  const docs = await readLivingDocsSnapshot(recordsDir, visit);
  return { host: { rev, rows }, ...local, docs };
}

function compactContext(conn: SqlConnection, host: HostStandards) {
  const { project, owners } = readLocalContext(conn);
  const { markdown } = renderEngineeringStandards(host.rows, project.rows);
  const jobs = owners.rows.map(({ job, paths }) => `- ${literal(job)} — ${paths.map(literal).join(', ')}`);
  const text = [
    markdown && `# Engineering standards\n\n${markdown}`,
    `# Practice guides (read when relevant)\n\n${GUIDE_INDEX}`,
    jobs.length > 0 && `# Subsystem Owner List\n\n${jobs.join('\n')}`,
  ].filter(Boolean).join('\n\n');
  const revisions = { format: FORMAT, host: host.rev, project: project.rev, owners: owners.rev };
  host.onSnapshot?.(revisions);
  return { text, revisions };
}

type Stamp = { revisions: ContextRevisions; compactions: number };

function receipt(thread: string, { revisions, compactions }: Stamp): string {
  return createHash('sha256').update(JSON.stringify([thread, revisions.format, revisions.host, revisions.project, revisions.owners, compactions])).digest('hex');
}

export function forgetContext(conn: SqlConnection, sessionId: string): void {
  conn.prepare('DELETE FROM knowledge_deliveries WHERE session_id = ? AND pack_name = ?').run(sessionId, PACK);
}

/** Called inside the transaction settling the durable turn. Fresh threads have just been saved by ACP. */
export function acknowledgeContext(conn: SqlConnection, sessionId: string, turnId: number, expected: string | null, stamp: Stamp, at: number): void {
  const thread = conn.prepare(`SELECT external_thread_id FROM sessions JOIN turns ON turns.session_id = sessions.id
    WHERE sessions.id = ? AND turns.id = ? AND turns.state = 'done' AND turns.stop_reason IS NOT 'cancelled'`)
    .get(sessionId, turnId)?.['external_thread_id'];
  if (typeof thread !== 'string' || (expected !== null && expected !== thread)) return;
  forgetContext(conn, sessionId);
  conn.prepare('INSERT INTO knowledge_deliveries (session_id, pack_name, pack_hash, delivered_at) VALUES (?, ?, ?, ?)')
    .run(sessionId, PACK, receipt(thread, stamp), at);
}

/** An unchanged warm turn reads only the two singleton revisions and its own receipt. */
export async function warmContext(conn: SqlConnection, sessionId: string, thread: string, readHost: () => Promise<HostStandards>) {
  const host = await readHost();
  const row = conn.prepare(`SELECT standards_rev, owners_rev, auto_compactions
    FROM project_settings p JOIN sessions s ON s.id = ? WHERE p.id = 1`).get(sessionId);
  if (!row) throw new Error('Missing chat context');
  const compactions = row['auto_compactions'] as number;
  const revisions = { format: FORMAT, host: host.rev, project: row['standards_rev'] as number, owners: row['owners_rev'] as number };
  const hash = receipt(thread, { revisions, compactions });
  if (conn.prepare('SELECT 1 FROM knowledge_deliveries WHERE session_id = ? AND pack_name = ? AND pack_hash = ?').get(sessionId, PACK, hash)) return null;
  return { ...compactContext(conn, host), compactions };
}
