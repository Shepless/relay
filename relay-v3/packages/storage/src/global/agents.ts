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
  tools_json: string;
  knowledge_packs_json: string;
  custom: number;
}

const INSERT = `INSERT INTO agents (name, role, instructions, tools_json, knowledge_packs_json, custom, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)`;
const UPSERT = `${INSERT} ON CONFLICT (name) DO UPDATE SET role = excluded.role, instructions = excluded.instructions,
  tools_json = excluded.tools_json, knowledge_packs_json = excluded.knowledge_packs_json,
  custom = excluded.custom, updated_at = excluded.updated_at`;
const INSERT_MISSING = `${INSERT} ON CONFLICT (name) DO NOTHING`;
const COLUMNS = 'name, role, instructions, tools_json, knowledge_packs_json, custom';
// The agent named the same ignoring case (by the `lower(name)` index), the exactly named one first.
const SAME_NAME_ANY_CASE = 'SELECT name FROM agents WHERE lower(name) = lower(?) ORDER BY name = ? DESC LIMIT 1';

const agentOf = (row: AgentRow): Agent => ({
  name: row.name,
  role: row.role,
  instructions: row.instructions,
  tools: JSON.parse(row.tools_json) as string[],
  knowledgePacks: JSON.parse(row.knowledge_packs_json) as string[],
  custom: row.custom === 1,
});

/** `value` without its surrounding spaces; refused when nothing is left. */
function trimmed(field: 'name' | 'role', value: string): string {
  const kept = value.trim();
  if (kept === '') throw new Error(`An agent's ${field} cannot be blank`);
  return kept;
}

/** The `agents` table: global agent definitions, keyed by name. */
export class Agents {
  constructor(
    private readonly conn: SqlConnection,
    private readonly now: () => number,
  ) {}

  /** Every agent by name, without the instructions, tools and packs a list does not show. */
  list(): AgentSummary[] {
    const rows = this.conn.prepare('SELECT name, role, custom FROM agents ORDER BY name').all() as unknown as Pick<
      AgentRow,
      'name' | 'role' | 'custom'
    >[];
    return rows.map((row) => ({ name: row.name, role: row.role, custom: row.custom === 1 }));
  }

  read(name: string): Agent | undefined {
    const row = this.conn.prepare(`SELECT ${COLUMNS} FROM agents WHERE name = ?`).get(name) as AgentRow | undefined;
    return row && agentOf(row);
  }

  /** Every agent in full by name, in one query: what engines are pushed. */
  all(): Agent[] {
    return (this.conn.prepare(`SELECT ${COLUMNS} FROM agents ORDER BY name`).all() as unknown as AgentRow[]).map(agentOf);
  }

  /**
   * Creates the agent or replaces its definition, with its name and role trimmed. Refuses a blank name or role, and a
   * new agent whose name differs from one already there only in case.
   */
  save(agent: Agent): void {
    const saved = { ...agent, name: trimmed('name', agent.name), role: trimmed('role', agent.role) };
    this.conn.transaction(() => {
      const found = this.conn.prepare(SAME_NAME_ANY_CASE).get(saved.name, saved.name) as { name: string } | undefined;
      if (found && found.name !== saved.name) throw new Error(`There is already an agent ${found.name}`);
      this.write(UPSERT, saved);
    });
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
    const { name, role, instructions, tools, knowledgePacks, custom } = agent;
    const params = [name, role, instructions, JSON.stringify(tools), JSON.stringify(knowledgePacks), flag(custom), this.now()];
    const changed = Number(this.conn.prepare(sql).run(...params).changes) > 0;
    if (changed) this.conn.changed('agents', name);
    return changed;
  }

  remove(name: string): boolean {
    return writeOne(this.conn, 'agents', name, 'DELETE FROM agents WHERE name = ?', name);
  }
}
