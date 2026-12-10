// What workers propose for a knowledge pack, kept in `project.db` until the owner takes or leaves it. The proposed text
// sits in `payload_json`: `proposals` has no blob column and the orphan-blob sweep does not know it, so a blob here
// would be swept away (a storage gap reported to Lead, not worked around).
import type { RpcOutput } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';

type PendingProposal = RpcOutput<'knowledge.proposals'>['proposals'][number];

/** A worker's proposal: `content` for file `file` of pack `pack`. */
interface NewProposal {
  readonly id: string;
  readonly agent: string;
  readonly sessionId: string | null;
  readonly pack: string;
  readonly file: string;
  readonly summary: string;
  readonly content: string;
}

/** An accepted proposal: what to write where. */
interface AcceptedChange {
  readonly pack: string;
  readonly file: string;
  readonly content: string;
}

interface Payload extends AcceptedChange {
  readonly summary: string;
}

const KIND = 'knowledge';
/** A pack folder or file name: no separators, and not `.` or `..`. */
const PLAIN_NAME = /^(?!\.{1,2}$)[^/\\]+$/;

const SELECT_PENDING = `SELECT id, payload_json, created_at FROM proposals
  WHERE resolved_at IS NULL AND kind = '${KIND}' ORDER BY created_at, id`;

export class KnowledgeProposals {
  constructor(
    private readonly conn: SqlConnection,
    private readonly now: () => number = Date.now,
  ) {}

  /** Records a worker's proposal as pending; a pack or file that is not a plain name throws, so it never names a path. */
  propose(proposal: NewProposal): void {
    for (const [what, name] of [['pack', proposal.pack], ['file', proposal.file]] as const) {
      if (!PLAIN_NAME.test(name)) throw new Error(`Knowledge proposal ${what} "${name}" must be a plain name`);
    }
    const payload: Payload = { pack: proposal.pack, file: proposal.file, summary: proposal.summary, content: proposal.content };
    this.conn.transaction(() => {
      this.conn.prepare(`INSERT INTO proposals (id, kind, agent, session_id, payload_json, state, created_at)
        VALUES (?, '${KIND}', ?, ?, ?, 'pending', ?)`)
        .run(proposal.id, proposal.agent, proposal.sessionId, JSON.stringify(payload), this.now());
      this.conn.changed('proposals', proposal.id);
    });
  }

  /** Proposals still waiting, oldest first, from the pending-only index. */
  pending(): PendingProposal[] {
    const rows = this.conn.prepare(SELECT_PENDING).all() as unknown as { id: string; payload_json: string; created_at: number }[];
    return rows.map((row) => {
      const payload = JSON.parse(row.payload_json) as Payload;
      return { id: row.id, pack: payload.pack, summary: payload.summary, at: row.created_at };
    });
  }

  /**
   * Takes or leaves pending proposal `id`, returning the change to write when it is taken. Unknown or already
   * answered throws, so an answer is never applied twice.
   */
  resolve(id: string, accept: boolean): AcceptedChange | null {
    const row = this.conn.transaction(() => {
      const updated = this.conn.prepare(`UPDATE proposals SET state = ?, resolved_at = ?
        WHERE id = ? AND kind = '${KIND}' AND resolved_at IS NULL RETURNING payload_json`)
        .get(accept ? 'accepted' : 'rejected', this.now(), id) as { payload_json: string } | undefined;
      if (updated) this.conn.changed('proposals', id);
      return updated;
    });
    if (!row) throw new Error(`No pending knowledge proposal "${id}"`);
    if (!accept) return null;
    const payload = JSON.parse(row.payload_json) as Payload;
    return { pack: payload.pack, file: payload.file, content: payload.content };
  }
}
