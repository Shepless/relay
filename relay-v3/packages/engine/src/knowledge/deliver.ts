// The one way an agent's first prompt is made: its role's instructions, the house rules (every project's, then this
// project's), the knowledge packs matched for its role and lanes, then its task (`assemblePrompt`). Which version of
// each pack went in is kept in `knowledge_deliveries` against the agent's session. The rules are read through readers
// the engine's entrypoint gives, so this module reaches neither the host nor the settings procedures itself.
import type { SqlConnection } from '@relay-v3/storage';
import { createHash } from 'node:crypto';
import { matchPacks } from './match';
import { loadPacks } from './packs';
import { assemblePrompt } from './prompt';

/** Where an agent's prompt is made from. */
interface PromptSources {
  readonly knowledgeDir: string;
  /** Every project's house rules (the host's own). */
  readonly globalRules: () => Promise<string>;
  /** This project's house rules. */
  readonly projectRules: () => Promise<string>;
  readonly now?: () => number;
}

/** One agent's prompt to make: whose session it starts, its role, that role's instructions, its lanes, packs and task. */
export interface AgentPrompt {
  readonly sessionId: string;
  readonly role: string;
  readonly instructions: string;
  readonly lanes: readonly string[];
  /** Packs assigned to the agent itself, given alongside the matched ones. */
  readonly knowledgePacks?: readonly string[];
  readonly task: string;
}

/** Makes an agent's prompt and records the packs it was given; session `sessionId` must already exist. */
export type PromptAssembler = (input: AgentPrompt) => Promise<string>;

const DELIVERED = 'INSERT OR IGNORE INTO knowledge_deliveries (session_id, pack_name, pack_hash, delivered_at) VALUES (?, ?, ?, ?)';

const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex');

export function promptAssembler(conn: Pick<SqlConnection, 'prepare' | 'transaction'>, sources: PromptSources): PromptAssembler {
  const now = sources.now ?? Date.now;
  return async ({ sessionId, role, instructions, lanes, knowledgePacks, task }) => {
    const [globalRules, projectRules] = await Promise.all([sources.globalRules(), sources.projectRules()]);
    const { packs } = loadPacks(sources.knowledgeDir);
    const prompt = assemblePrompt({ role: instructions, globalRules, projectRules, packs, task,
      matched: matchPacks(packs, { lanes, role, ...(knowledgePacks === undefined ? {} : { knowledgePacks }) }) });
    const given = new Set(prompt.included);
    if (given.size === 0) return prompt.text;
    const at = now();
    const delivered = conn.prepare(DELIVERED);
    conn.transaction(() => {
      for (const pack of packs) if (given.has(pack.name)) delivered.run(sessionId, pack.name, hashOf(pack.text), at);
    });
    return prompt.text;
  };
}
