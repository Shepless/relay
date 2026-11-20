import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import type { KnowledgeArea, KnowledgeFile } from './Knowledge';
import type { KnowledgeResolution, MatchReason } from './KnowledgeResolver';

/**
 * Turns what the resolver found for a task into what a worker is given (design, section 8): what
 * is certain is pushed in full, what is likely as a contents page, a loose match as one line, and
 * each with its reason in plain words. Pure apart from reading the pack files.
 */
export interface FittedPack {
  name: string;
  summary: string;
  hash: string;
  reason: string;
  tier: 'full' | 'contents' | 'line';
  text: string;
  contents: string;
}

/** A pack under this many tokens is sent whole when it is certain; a larger one as its contents page. */
const WHOLE_UP_TO_TOKENS = 2_500;
/** What every agent is given of an "everyone" pack: its first file up to this size, else its contents page. */
const ESSENTIALS_TOKENS = 700;
/** What a reviewer needs from a pack: what to watch for, not the tour. */
const REVIEWER_FILES = /^(known-issues|issues|notes|conventions|security|gotchas|pitfalls)\.md$/i;

const WHY: Record<MatchReason, string> = {
  everyone: 'given to every agent',
  pinned: 'named in the task',
  menu: 'chosen for the task',
  'code-ref': 'the task names a file it covers',
  diff: 'the change touches files it covers',
  lsp: 'its code is linked to the task\'s files',
  'co-change': 'its files usually change together with these',
  index: 'its words match the task',
};
const CERTAIN: MatchReason[] = ['pinned', 'menu', 'code-ref', 'diff'];
const LIKELY: MatchReason[] = ['lsp', 'co-change'];

const read = (file: string) => {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
};
const base = (file: string) => file.replace(/\\/g, '/').split('/').pop() ?? file;

function filesFor(area: KnowledgeArea, role: string): KnowledgeFile[] {
  const files = area.files.filter((file) => base(file.path).toLowerCase() !== 'sources.md');
  const watch = role === 'review' ? files.filter((file) => REVIEWER_FILES.test(base(file.path))) : [];
  return watch.length ? watch : files;
}

function fitted(area: KnowledgeArea, role: string, tier: FittedPack['tier'], reason: string): FittedPack {
  const files = filesFor(area, role);
  const text = files.map((file) => `### ${file.rel}\n\n${read(file.path)}`).join('\n\n');
  return {
    name: area.name,
    summary: area.description ?? area.title,
    // (by what this role would be sent: a reviewer's part of a pack and a builder's are different content)
    hash: createHash('sha256').update(text).digest('hex').slice(0, 16),
    reason,
    tier,
    text,
    contents: [`${area.title}${area.description ? `: ${area.description}` : ''}`, ...files.map((file) => `- ${file.rel}: ${file.heading || '(no heading)'} (about ${file.tokens} tokens)`)].join('\n'),
  };
}

/**
 * The packs a worker is given for a task. `owned`: the agent's own packs, which it always starts
 * with. A git or housekeeping chore resolves to nothing, and so is given nothing but the essentials.
 */
export function fitKnowledge(resolution: KnowledgeResolution, owned: KnowledgeArea[], role: string): FittedPack[] {
  const out: FittedPack[] = [];
  const seen = new Set<string>();
  const add = (pack: FittedPack) => {
    if (!seen.has(pack.name)) {
      seen.add(pack.name);
      out.push(pack);
    }
  };
  // Every agent: the essentials of the packs marked for everyone, never the whole pack
  for (const area of resolution.everyone) {
    const first = filesFor(area, role)[0];
    const pack = fitted(area, role, 'full', WHY.everyone);
    add(first && first.tokens <= ESSENTIALS_TOKENS ? { ...pack, text: `### ${first.rel}\n\n${read(first.path)}` } : { ...pack, tier: 'contents' });
  }
  for (const found of [...resolution.packs].sort((a, b) => b.score - a.score)) {
    const certain = found.reasons.find((reason) => CERTAIN.includes(reason));
    const likely = found.reasons.find((reason) => LIKELY.includes(reason));
    const size = filesFor(found.area, role).reduce((sum, file) => sum + file.tokens, 0);
    if (certain) {
      add(fitted(found.area, role, size <= WHOLE_UP_TO_TOKENS ? 'full' : 'contents', WHY[certain]));
    } else if (likely) {
      add(fitted(found.area, role, 'contents', WHY[likely]));
    } else {
      add(fitted(found.area, role, 'line', WHY.index));
    }
  }
  // The agent's own topics, when the task did not already bring them
  for (const area of owned.filter((candidate) => !candidate.everyone)) {
    const size = filesFor(area, role).reduce((sum, file) => sum + file.tokens, 0);
    add(fitted(area, role, size <= WHOLE_UP_TO_TOKENS ? 'full' : 'contents', 'one of this agent\'s own topics'));
  }
  return out;
}
