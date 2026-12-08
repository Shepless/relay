import type { RpcOutput } from '@relay-v3/contract';
import type { SqlConnection } from '../migrations/runner';
import { DEFAULT_AGENTS } from './default-agents';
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

const INSERT = `INSERT INTO agents (name, role, instructions, read_only, tools_json, knowledge_packs_json, custom, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;
const UPSERT = `${INSERT} ON CONFLICT (name) DO UPDATE SET role = excluded.role, instructions = excluded.instructions,
  read_only = excluded.read_only, tools_json = excluded.tools_json, knowledge_packs_json = excluded.knowledge_packs_json,
  custom = excluded.custom, updated_at = excluded.updated_at`;
const INSERT_MISSING = `${INSERT} ON CONFLICT (name) DO NOTHING`;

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
    this.conn.transaction(() => this.write(UPSERT, agent));
  }

  /** Adds each built-in agent the host does not have yet, in one transaction; never touches one it has. Returns how many it added. */
  seedDefaults(): number {
    return this.conn.transaction(() => Object.values(DEFAULT_AGENTS).filter((agent) => this.write(INSERT_MISSING, agent)).length);
  }

  /** The shipped definition of a built-in agent; undefined for any other name. */
  defaultFor(name: string): Agent | undefined {
    return Object.hasOwn(DEFAULT_AGENTS, name) ? DEFAULT_AGENTS[name] : undefined;
  }

  /** Runs `sql` for `agent` inside the caller's transaction, announcing the row when it changed. */
  private write(sql: string, agent: Agent): boolean {
    const { name, role, instructions, readOnly, tools, knowledgePacks, custom } = agent;
    const params = [name, role, instructions, flag(readOnly), JSON.stringify(tools), JSON.stringify(knowledgePacks), flag(custom), this.now()];
    const changed = Number(this.conn.prepare(sql).run(...params).changes) > 0;
    if (changed) this.conn.changed('agents', name);
    return changed;
  }

  remove(name: string): boolean {
    return writeOne(this.conn, 'agents', name, 'DELETE FROM agents WHERE name = ?', name);
  }
}
