// The one way an agent's first prompt is made: its instructions, the house rules (every project's, then this project's),
// the always-included Living Docs, a one-line index of every other doc, the owner's writing rule, then its task. The long head is byte-identical
// across tasks, so a runner's prompt cache keeps hitting. Which version of each doc went in whole is kept in
// `knowledge_deliveries` against the agent's session. The rules are read through readers the engine's entrypoint gives,
// so this module reaches neither the host nor the settings procedures itself.
import { OWNER_VOICE_RULE } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { createHash } from 'node:crypto';
import type { JobInputs } from '../pipeline/job-inputs';
import type { readCompactContext } from './context';
import { loadLivingDocs, type LivingDoc } from './docs';

/** The docs' share of the prompt, in estimated tokens: inside the 6–8k the spec allows. */
const DEFAULT_DOC_BUDGET = 8_000;

/** A runner-neutral token estimate: four characters a token. Stable, so the cut never moves between runs. */
const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

const byPath = (docs: readonly LivingDoc[]): LivingDoc[] => [...docs].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

const docSection = (doc: LivingDoc): string => `## Doc: ${doc.title} (${doc.path})\n\n${doc.body.trim()}`;

type Guidance = { readonly globalRules: string; readonly projectRules: string }
  | { readonly context: Awaited<ReturnType<typeof readCompactContext>> };

interface PromptInput {
  readonly instructions: string;
  /** Every doc in the project: those marked `alwaysInclude` go in whole while they fit, the rest are only named. */
  readonly docs: readonly LivingDoc[];
  /** Where the docs' paths are relative to, so an agent can read an indexed one. */
  readonly recordsDir: string;
  readonly task: string;
  readonly docBudgetTokens?: number;
  /** For a remote job: what it calls each indexed doc (by its `path`), in place of a folder on this computer. */
  readonly stagedDocs?: ReadonlyMap<string, string> | undefined;
}

/** The assembled prompt, which docs went in whole, and which are only named. */
interface Prompt {
  readonly text: string;
  readonly included: readonly LivingDoc[];
  readonly indexed: readonly LivingDoc[];
}

/** Assembles the prompt; nothing in it depends on the clock or on the order docs were read. A doc that does not fit is skipped and later smaller ones may still go in. */
export function assemblePrompt(input: PromptInput & Guidance): Prompt {
  const budget = input.docBudgetTokens ?? DEFAULT_DOC_BUDGET;
  const included: LivingDoc[] = [];
  const indexed: LivingDoc[] = [];
  let used = 0;
  for (const doc of byPath(input.docs)) {
    const cost = doc.alwaysInclude ? estimateTokens(docSection(doc)) : Infinity;
    if (used + cost <= budget) {
      included.push(doc);
      used += cost;
    } else indexed.push(doc);
  }
  const index = indexed.map((doc) => `- ${input.stagedDocs?.get(doc.path) ?? doc.path} — ${doc.summary}`);
  const from = input.stagedDocs ? '' : `from \`${input.recordsDir}/\` `;
  const sections = [
    input.instructions.trim(),
    'context' in input ? input.context.text
      : `# Rules for every project\n\n${input.globalRules.trim()}\n\n# Rules for this project\n\n${input.projectRules.trim()}`,
    ...included.map(docSection),
    ...(index.length > 0 ? [`# Project docs (read ${from}when relevant)\n\n${index.join('\n')}`] : []),
    OWNER_VOICE_RULE,
    `# Task\n\n${input.task.trim()}`,
  ];
  return { text: sections.filter(Boolean).join('\n\n'), included, indexed };
}

/** Where an agent's prompt is made from. */
interface PromptSources {
  readonly recordsDir: string;
  /** Every project's house rules (the host's own). */
  readonly globalRules: () => Promise<string>;
  /** This project's house rules. */
  readonly projectRules: () => Promise<string>;
  readonly now?: () => number;
}

/** One agent's prompt to make: whose session it starts, its instructions and its task. */
export interface AgentPrompt {
  readonly sessionId: string;
  readonly instructions: string;
  readonly task: string;
  /** Told what the house rules and docs given whole were, once the prompt is made (a chat's hand-over records them). */
  readonly onAssembled?: (attachedDocs: readonly string[]) => void;
  /** Set for a remote job: indexed docs are staged and no path into this computer is left. Fails with `MissingInputError`. */
  readonly inputs?: JobInputs | undefined;
  /** Handed the recording of the docs given whole instead of running it, when the session does not exist yet. */
  readonly onRecord?: (record: () => void) => void;
}

/** Makes an agent's prompt and records the docs it was given whole; session `sessionId` must already exist. */
export type PromptAssembler = (input: AgentPrompt) => Promise<string>;

const DELIVERED = 'INSERT OR IGNORE INTO knowledge_deliveries (session_id, pack_name, pack_hash, delivered_at) VALUES (?, ?, ?, ?)';

const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex');

export function promptAssembler(conn: Pick<SqlConnection, 'prepare' | 'transaction'>, sources: PromptSources): PromptAssembler {
  const now = sources.now ?? Date.now;
  return async ({ sessionId, instructions, task, onAssembled, inputs, onRecord }) => {
    const [globalRules, projectRules, docs] = await Promise.all([sources.globalRules(), sources.projectRules(), loadLivingDocs(sources.recordsDir)]);
    const input = { instructions, globalRules, projectRules, docs, recordsDir: sources.recordsDir, task };
    let prompt = assemblePrompt(input);
    let { text } = prompt;
    if (inputs) {
      const stagedDocs = new Map(await Promise.all(prompt.indexed.map(async ({ path }) => [path, await inputs.add(path)] as const)));
      prompt = assemblePrompt({ ...input, stagedDocs });
      text = await inputs.rewrite(prompt.text);
    }
    onAssembled?.([...(globalRules.trim() ? ['Global rules'] : []), ...(projectRules.trim() ? ['Project rules'] : []), ...prompt.included.map((doc) => doc.path)]);
    if (prompt.included.length === 0) return text;
    const at = now();
    const delivered = conn.prepare(DELIVERED);
    const record = (): void => conn.transaction(() => {
      for (const doc of prompt.included) delivered.run(sessionId, doc.path, hashOf(doc.body), at);
    });
    if (onRecord) onRecord(record);
    else record();
    return text;
  };
}
