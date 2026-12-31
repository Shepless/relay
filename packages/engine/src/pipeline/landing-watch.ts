import type { SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';

type LandingEnd = { readonly range: string | null; readonly warning?: string } | { readonly error: unknown } | 'interrupted';

const OPEN = "INSERT INTO lead_background (kind, work_key, started_at, detail) VALUES ('landing', ?, ?, ?)";
const ATTEMPTS = "SELECT work_key AS attempt FROM lead_background WHERE kind = 'landing'";
const CONSUME = `DELETE FROM lead_background WHERE kind = 'landing' AND work_key = ?
  RETURNING json_extract(detail, '$.milestoneId') AS milestoneId`;
const RECORD = `UPDATE milestones SET landing_status = ?, landing_message = substr(?, 1, 2048), landing_finished_at = ? WHERE id = ?`;

function resultOf(end: LandingEnd) {
  if (end === 'interrupted') {
    return { status: 'interrupted', message: 'Landing was interrupted by an engine restart, so its outcome is unverified. Check the target branch before landing again.' };
  }
  if ('error' in end) return { status: 'failed', message: `Landing failed: ${end.error instanceof Error ? end.error.message : String(end.error)}` };
  return { status: 'succeeded', message: `Landed on the target branch${end.range ? ` (commits ${end.range})` : ''}.${end.warning ? ` ${end.warning}` : ''}` };
}

export class LandingWatch {
  constructor(private readonly conn: SqlConnection, private readonly now: () => number) {}

  open(milestoneId: string): string {
    const attempt = randomUUID();
    this.conn.transaction(() => this.conn.prepare(OPEN).run(attempt, this.now(), JSON.stringify({ milestoneId })));
    return attempt;
  }

  /** Consume the attempt and save its result together so recovery cannot overwrite a finished landing. */
  finish(attempt: string, end: LandingEnd): void {
    this.conn.transaction(() => {
      const row = this.conn.prepare(CONSUME).get(attempt) as { milestoneId: string } | undefined;
      if (!row?.milestoneId) return;
      const { status, message } = resultOf(end);
      const { changes } = this.conn.prepare(RECORD).run(status, message, this.now(), row.milestoneId);
      if (changes > 0) this.conn.changed('milestones', row.milestoneId);
    });
  }

  interrupted(): void {
    const attempts = this.conn.prepare(ATTEMPTS).all() as { attempt: string }[];
    for (const { attempt } of attempts) this.finish(attempt, 'interrupted');
  }
}
