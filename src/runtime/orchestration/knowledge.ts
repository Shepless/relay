/**
 * Knowledge given to a worker with its task (design, section 8): what is certain is pushed, what is
 * likely is offered, and nothing is sent twice. This file decides what goes into the task's message
 * from what the host's resolver found; it knows nothing about where knowledge is kept.
 */

/** One pack the resolver found for a task, with why, and how strongly. */
export interface TaskKnowledge {
  name: string;
  /** One line: what it covers. */
  summary: string;
  /** Changes when the pack's content changes. */
  hash: string;
  /** Why this task gets it, in plain words: "the task names a file it covers". */
  reason: string;
  /**
   * full: certain (named, a path it covers, the agent's own): its text is sent.
   * contents: likely (linked code, files that change together): a contents page is sent.
   * line: a loose match on words: one line, never text.
   */
  tier: 'full' | 'contents' | 'line';
  /** The pack's text for this agent's role. */
  text: string;
  /** Its contents page: what is in it, by heading, so the agent can ask for it. */
  contents: string;
}

export interface KnowledgeGiven {
  name: string;
  hash: string;
  reason: string;
  /** What was actually sent, after the budget: text, a contents page, or one line. */
  sent: 'full' | 'contents' | 'line';
  characters: number;
}

/** A session is pushed at most this much pack text in all; the rest is by request (about 8,000 tokens). */
export const KNOWLEDGE_BUDGET_CHARS = 32_000;

/** The name a contents page is recorded under, so that reading the pack in full later is still its first full delivery. */
export const contentsKey = (name: string) => `${name}#contents`;

/**
 * What to add to a task's message. `had`: what this session was already given, by name, at which
 * hash. `used`: how many characters of pack text it has been pushed so far.
 */
export function packKnowledge(offered: TaskKnowledge[], had: Map<string, string>, used: number, budget = KNOWLEDGE_BUDGET_CHARS): { text: string; given: KnowledgeGiven[]; alreadyHad: string[] } {
  const given: KnowledgeGiven[] = [];
  const alreadyHad: string[] = [];
  const sections: string[] = [];
  const lines: string[] = [];
  let room = Math.max(0, budget - used);
  // What is certain first: it gets the room before what is only likely
  const order = { full: 0, contents: 1, line: 2 } as const;
  for (const pack of [...offered].sort((a, b) => order[a.tier] - order[b.tier])) {
    if (had.get(pack.name) === pack.hash) {
      alreadyHad.push(pack.name);
      continue;
    }
    // Over the budget, a pack steps down: its contents page, then its one line
    let sent: KnowledgeGiven['sent'] = pack.tier;
    if (sent === 'full' && pack.text.length > room) {
      sent = 'contents';
    }
    if (sent === 'contents') {
      if (had.get(contentsKey(pack.name)) === pack.hash) {
        alreadyHad.push(pack.name);
        continue;
      }
      if (pack.contents.length > room) {
        sent = 'line';
      }
    }
    if (sent === 'line') {
      lines.push(`- ${pack.name}: ${pack.summary} (${pack.reason})`);
      given.push({ name: pack.name, hash: pack.hash, reason: pack.reason, sent, characters: 0 });
      continue;
    }
    const body = sent === 'full' ? pack.text : `${pack.contents}\nRead what you need of it with knowledge_get (pack: ${pack.name}).`;
    sections.push(`## ${pack.name} (${pack.reason})\n\n${body.trim()}`);
    room -= body.length;
    given.push({ name: pack.name, hash: pack.hash, reason: pack.reason, sent, characters: body.length });
  }
  if (!sections.length && !lines.length) {
    return { text: '', given, alreadyHad };
  }
  const text = [
    '<knowledge>',
    'Relay picked this project knowledge for your task. Prefer it to what you remember.',
    ...sections.flatMap((section) => ['', section]),
    ...(lines.length ? ['', 'May also be relevant. Read one with knowledge_get only if you need it:', ...lines] : []),
    '</knowledge>',
  ].join('\n');
  return { text, given, alreadyHad };
}
