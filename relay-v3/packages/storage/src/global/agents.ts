import type { RpcOutput } from '@relay-v3/contract';
import type { SqlConnection } from '../migrations/runner';
import { flag, writeOne } from './write';

/** An agent's role behaviour, exactly as `global.agents.read` answers it: no model, tier or effort. */
type Agent = RpcOutput<'global.agents.read'>;

type AgentSummary = RpcOutput<'global.agents.list'>['agents'][number];

interface AgentRow {
  name: string;
  role: string;
  instructions: string;
  read_only: number;
  tools_json: string;
  knowledge_packs_json: string;
  custom: number;
}

/** The `agents` table: global agent definitions, keyed by name. */
export class Agents {
  constructor(
    private readonly conn: SqlConnection,
    private readonly now: () => number,
  ) {}

  /** Every agent by name, without the instructions, tools and packs a list does not show. */
  list(): AgentSummary[] {
    const rows = this.conn.prepare('SELECT name, role, read_only, custom FROM agents ORDER BY name').all() as unknown as Pick<
      AgentRow,
      'name' | 'role' | 'read_only' | 'custom'
    >[];
    return rows.map((row) => ({ name: row.name, role: row.role, readOnly: row.read_only === 1, custom: row.custom === 1 }));
  }

  read(name: string): Agent | undefined {
    const row = this.conn
      .prepare('SELECT name, role, instructions, read_only, tools_json, knowledge_packs_json, custom FROM agents WHERE name = ?')
      .get(name) as AgentRow | undefined;
    return (
      row && {
        name: row.name,
        role: row.role,
        instructions: row.instructions,
        readOnly: row.read_only === 1,
        tools: JSON.parse(row.tools_json) as string[],
        knowledgePacks: JSON.parse(row.knowledge_packs_json) as string[],
        custom: row.custom === 1,
      }
    );
  }

  /** Creates the agent or replaces its definition. */
  save(agent: Agent): void {
    writeOne(
      this.conn,
      'agents',
      agent.name,
      `INSERT INTO agents (name, role, instructions, read_only, tools_json, knowledge_packs_json, custom, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (name) DO UPDATE SET role = excluded.role, instructions = excluded.instructions,
          read_only = excluded.read_only, tools_json = excluded.tools_json, knowledge_packs_json = excluded.knowledge_packs_json,
          custom = excluded.custom, updated_at = excluded.updated_at`,
      agent.name,
      agent.role,
      agent.instructions,
      flag(agent.readOnly),
      JSON.stringify(agent.tools),
      JSON.stringify(agent.knowledgePacks),
      flag(agent.custom),
      this.now(),
    );
  }

  remove(name: string): boolean {
    return writeOne(this.conn, 'agents', name, 'DELETE FROM agents WHERE name = ?', name);
  }
}
