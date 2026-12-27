// Who waits on a detached milestone landing, kept in `lead_background` / `lead_watch` so a restart or a moved chat
// still reports it. One attempt per running landing; finishing it mails its watchers and consumes it in one transaction.
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { keepMail } from './mail';

/** How a landing ended: the target's move, why it failed, or `interrupted` when its engine stopped before it could tell. */
export type LandingEnd = { readonly range: string | null; readonly warning?: string } | { readonly error: unknown } | 'interrupted';

const OPEN = "INSERT INTO lead_background (kind, work_key, started_at, detail) VALUES ('landing', ?, ?, ?)";
const WATCH = "INSERT OR IGNORE INTO lead_watch (kind, work_key, session_id) VALUES ('landing', ?, ?)";
const ATTEMPT = "SELECT detail FROM lead_background WHERE kind = 'landing' AND work_key = ?";
const ATTEMPTS = "SELECT work_key AS attempt FROM lead_background WHERE kind = 'landing'";
const WATCHERS = "SELECT session_id AS id FROM lead_watch WHERE kind = 'landing' AND work_key = ?";
const CONSUME = "DELETE FROM lead_background WHERE kind = 'landing' AND work_key = ?";
const MILESTONE_NAME = 'SELECT code, title FROM milestones WHERE id = ?';

function sentenceOf(name: string, end: LandingEnd): string {
  if (end === 'interrupted') {
    return `Landing milestone ${name} was interrupted by an engine restart, so its outcome is unverified. Check the target branch before landing it again.`;
  }
  if ('error' in end) return `Landing milestone ${name} failed: ${end.error instanceof Error ? end.error.message : String(end.error)}`;
  return `Milestone ${name} landed on the target branch${end.range ? ` (commits ${end.range})` : ''}.${end.warning ? ` ${end.warning}` : ''}`;
}

export class LandingWatch {
  constructor(private readonly conn: SqlConnection, private readonly now: () => number, private readonly blobs?: Pick<BlobStore, 'put'>) {}

  /** Records a landing attempt of `milestoneId` with chat `sessionId` waiting on it; answers the attempt. */
  open(milestoneId: string, sessionId: string): string {
    const attempt = randomUUID();
    this.conn.transaction(() => {
      this.conn.prepare(OPEN).run(attempt, this.now(), JSON.stringify({ milestoneId }));
      this.conn.prepare(WATCH).run(attempt, sessionId);
    });
    return attempt;
  }

  /** One more chat waiting on `attempt`; a repeat changes nothing. */
  join(attempt: string, sessionId: string): void {
    this.conn.transaction(() => this.conn.prepare(WATCH).run(attempt, sessionId));
  }

  /** Mails whoever watches `attempt` now how it ended and consumes it; answers the chats to wake, none when already consumed. */
  finish(attempt: string, end: LandingEnd): string[] {
    return this.conn.transaction(() => {
      const row = this.conn.prepare(ATTEMPT).get(attempt) as { detail: string } | undefined;
      if (!row) return [];
      const { milestoneId } = JSON.parse(row.detail) as { milestoneId: string };
      const milestone = this.conn.prepare(MILESTONE_NAME).get(milestoneId) as { code: string | null; title: string } | undefined;
      const name = milestone ? `"${milestone.code ? `${milestone.code}: ` : ''}${milestone.title}"` : milestoneId;
      const body = sentenceOf(name, end);
      const watchers = (this.conn.prepare(WATCHERS).all(attempt) as { id: string }[]).map(({ id }) => id);
      for (const to of watchers) {
        keepMail(this.conn, { runId: null, from: null, to, kind: 'report', body, at: this.now(), eventKey: `landing:${attempt}:${to}` }, this.blobs);
      }
      this.conn.prepare(CONSUME).run(attempt);
      return watchers;
    });
  }

  /** At engine start: every attempt left behind is reported interrupted, without running Git again; answers the chats to wake. */
  interrupted(): string[] {
    return (this.conn.prepare(ATTEMPTS).all() as { attempt: string }[]).flatMap(({ attempt }) => this.finish(attempt, 'interrupted'));
  }
}
