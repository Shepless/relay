import { createHash } from 'node:crypto';
import type { StoreCore } from './StoreCore';

export interface StandingAnswer {
  key: string;
  /** What was asked, for the settings list. */
  label: string;
  value: string;
  createdAt: number;
}

/**
 * Answers the user gave once to stand for later, per workspace (brief, sections 8.5 and 10.2): for
 * example "always allow this check command here". Consent to run a command is one of these or a
 * question card, never a dialog.
 */
export class Consents {
  constructor(
    private readonly core: StoreCore,
    /** When true, a project's own commands (its check, its worktree setup) run without asking. */
    private readonly automatic: () => boolean = () => false,
  ) {}

  /** The key under which consent to run `command` in `folder` for a purpose is kept. */
  static commandKey(purpose: 'setup' | 'check', folder: string, command: string): string {
    return `${purpose}:${createHash('sha256').update(`${folder}\0${command}`).digest('hex').slice(0, 24)}`;
  }

  get(key: string): string | undefined {
    return this.core.get<{ value: string }>('SELECT value FROM standing_answers WHERE key = ?', key)?.value;
  }

  allowed(key: string): boolean {
    return this.automatic() || this.get(key) === 'allow';
  }

  set(key: string, label: string, value: string): void {
    this.core.transaction(() => {
      this.core.run(
        'INSERT INTO standing_answers (key, label, value, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, label = excluded.label, created_at = excluded.created_at',
        key,
        label,
        value,
        this.core.clock.now(),
      );
      this.core.emit({ table: 'standing_answers', op: 'update', id: key });
    });
  }

  remove(key: string): void {
    this.core.transaction(() => {
      if (this.core.run('DELETE FROM standing_answers WHERE key = ?', key).changes) {
        this.core.emit({ table: 'standing_answers', op: 'update', id: key });
      }
    });
  }

  list(): StandingAnswer[] {
    return this.core.all<StandingAnswer>('SELECT key, label, value, created_at AS createdAt FROM standing_answers ORDER BY created_at, key');
  }
}
