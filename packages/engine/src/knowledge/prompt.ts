// The prompt an agent starts with, assembled so its long head is byte-identical across tasks of the same role and
// lanes, and a runner's prompt cache keeps hitting: static role, then rules, then matched packs alphabetically within
// a token cap, then the catalog of every other pack, and only last the task itself.
import type { KnowledgePack } from './packs';

/** The packs' share of the prompt, in estimated tokens: inside the 6–8k the spec allows. */
const DEFAULT_PACK_BUDGET = 8_000;

/** A runner-neutral token estimate: four characters a token. Stable, so the cut never moves between runs. */
const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

interface PromptInput {
  /** The role's own instructions. */
  readonly role: string;
  readonly globalRules: string;
  readonly projectRules: string;
  /** Every valid pack in the project, so those not given in full are named in the catalog. */
  readonly packs: readonly KnowledgePack[];
  /** The packs matched for this agent, in any order: they are given alphabetically by name. */
  readonly matched: readonly KnowledgePack[];
  readonly task: string;
  readonly packBudgetTokens?: number;
}

/** The assembled prompt, and which matched packs went in whole and which only by name for want of room. */
interface Prompt {
  readonly text: string;
  readonly included: readonly string[];
  readonly overBudget: readonly string[];
}

const packSection = (pack: KnowledgePack): string => `## Knowledge: ${pack.name} (${pack.title})\n\n${pack.text}`;

/** Matched packs, in order, while they fit: a pack that does not fit is skipped and later smaller ones may still go in. */
function fitPacks(matched: readonly KnowledgePack[], budget: number): { included: KnowledgePack[]; overBudget: string[] } {
  const included: KnowledgePack[] = [];
  const overBudget: string[] = [];
  let used = 0;
  for (const pack of matched) {
    const cost = estimateTokens(packSection(pack));
    if (used + cost > budget) overBudget.push(pack.name);
    else {
      included.push(pack);
      used += cost;
    }
  }
  return { included, overBudget };
}

const byName = (packs: readonly KnowledgePack[]): KnowledgePack[] =>
  [...packs].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

/** Assembles the prompt; nothing in it depends on the clock or on the order packs were read or matched. */
export function assemblePrompt(input: PromptInput): Prompt {
  const { included, overBudget } = fitPacks(byName(input.matched), input.packBudgetTokens ?? DEFAULT_PACK_BUDGET);
  const given = new Set(included.map((pack) => pack.name));
  const catalog = byName(input.packs)
    .filter((pack) => !given.has(pack.name))
    .map((pack) => `- ${pack.name}: ${pack.title}`);
  const sections = [
    input.role.trim(),
    `# Rules for every project\n\n${input.globalRules.trim()}`,
    `# Rules for this project\n\n${input.projectRules.trim()}`,
    ...included.map(packSection),
    ...(catalog.length > 0 ? [`# Other knowledge packs (read with knowledge_read "pack")\n\n${catalog.join('\n')}`] : []),
    `# Task\n\n${input.task.trim()}`,
  ];
  return { text: sections.join('\n\n'), included: included.map((pack) => pack.name), overBudget };
}
