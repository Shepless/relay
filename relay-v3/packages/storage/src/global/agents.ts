import type { SqlConnection } from '../migrations/runner';
import { flag, writeOne } from './write';

interface Agent {
  readonly name: string;
  readonly role: string;
  readonly instructions: string;
  /** The owner's own agent, not a built-in one. */
  readonly custom: boolean;
}

/** The `agents` table: global agent definitions, keyed by name. */
export class Agents {
  constructor(
    private readonly conn: SqlConnection,
    private readonly now: () => number,
  ) {}

  /** Every agent by name, without the instructions a list does not show. */
  list(): Omit<Agent, 'instructions'>[] {
    const rows = this.conn.prepare('SELECT name, role, custom FROM agents ORDER BY name').all() as { name: string; role: string; custom: number }[];
    return rows.map((row) => ({ ...row, custom: row.custom === 1 }));
  }

  read(name: string): Agent | undefined {
    const row = this.conn.prepare('SELECT name, role, instructions, custom FROM agents WHERE name = ?').get(name) as
      | (Omit<Agent, 'custom'> & { custom: number })
      | undefined;
    return row && { ...row, custom: row.custom === 1 };
  }

  /** Creates the agent or replaces its definition. */
  save(agent: Agent): void {
    writeOne(
      this.conn,
      'agents',
      agent.name,
      `INSERT INTO agents (name, role, instructions, custom, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (name) DO UPDATE SET role = excluded.role, instructions = excluded.instructions,
          custom = excluded.custom, updated_at = excluded.updated_at`,
      agent.name,
      agent.role,
      agent.instructions,
      flag(agent.custom),
      this.now(),
    );
  }

  remove(name: string): boolean {
    return writeOne(this.conn, 'agents', name, 'DELETE FROM agents WHERE name = ?', name);
  }
}
