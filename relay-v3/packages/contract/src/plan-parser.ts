// A slice plan's Markdown read into its parts. Pure: the roadmap view and the Slice Drawer read plans through it alone.

interface ReadPlan {
  /** `## Outcome` prose, else whatever precedes the first `##` heading, less the plan's leading `#` title. */
  readonly outcome: string;
  /** The outcome's first sentence on one line, cut at a word to at most `OUTCOME_LINE_MAX` characters. */
  readonly outcomeLine: string;
  /** Each `## Acceptance` item's text by its `id:`. */
  readonly checks: ReadonlyMap<string, string>;
  /** Each `## Tasks` item's text, in order. */
  readonly tasks: readonly string[];
  /** Every other `##` section, in order. */
  readonly extraSections: readonly { readonly heading: string; readonly body: string }[];
}

const OUTCOME_LINE_MAX = 140;
const CHECK = /^(.*?)\s*\(proof: [^|]*\| id: ([^)]+)\)$/;

const HEADING = /^##[ \t]+(.*\S)[ \t]*$/gm;
/** The plan's leading `# ...` title line(s) and the blank lines around them. */
const TITLE = /^(?:\s*#[ \t][^\n]*(?:\n|$))+/;
const ITEM = /^[ \t]*- \[[ xX]\] (.+)$/gm;

/** Each `- [ ]` / `- [x]` list item's text in `body`, in order. */
const itemsOf = (body: string): string[] => Array.from(body.matchAll(ITEM), (match) => match[1] ?? '');

/** `text`'s first sentence on one line, cut at a word boundary with an ellipsis when it is still too long. */
function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ');
  const end = flat.search(/[.!?](?: |$)/);
  const sentence = end === -1 ? flat : flat.slice(0, end + 1);
  if (sentence.length <= OUTCOME_LINE_MAX) return sentence;
  const cut = sentence.slice(0, OUTCOME_LINE_MAX);
  const space = cut.lastIndexOf(' ');
  return `${(space > 0 ? cut.slice(0, space) : cut.slice(0, OUTCOME_LINE_MAX - 1)).replace(/[\s,;:]+$/, '')}…`;
}

/** The text under each `##` heading, found in one scan of the whole plan; what precedes the first heading, past the title, is the preamble. */
function sectionsOf(plan: string): { preamble: string; sections: { heading: string; body: string }[] } {
  const headings = [...plan.matchAll(HEADING)];
  const sections = headings.map((match, i) => {
    const start = match.index + match[0].length;
    return { heading: match[1] ?? '', body: plan.slice(start, headings[i + 1]?.index ?? plan.length).trim() };
  });
  return { preamble: plan.slice(0, headings[0]?.index ?? plan.length).replace(TITLE, '').trim(), sections };
}

export function readPlan(plan: string): ReadPlan {
  const { preamble, sections } = sectionsOf(plan.includes('\r') ? plan.replace(/\r\n?/g, '\n') : plan);
  let outcome: string | null = null;
  const checks = new Map<string, string>();
  let tasks: string[] = [];
  const extraSections: { heading: string; body: string }[] = [];
  for (const section of sections) {
    const name = section.heading.toLowerCase();
    if (name === 'outcome') outcome ??= section.body;
    else if (name === 'tasks') tasks = itemsOf(section.body);
    else if (name === 'acceptance') for (const text of itemsOf(section.body)) addCheck(checks, text);
    else extraSections.push(section);
  }
  const text = outcome ?? preamble;
  return { outcome: text, outcomeLine: oneLine(text), checks, tasks, extraSections };
}

/** Adds an acceptance item to `checks` by its `id:`; an item without one is not a check. */
function addCheck(checks: Map<string, string>, text: string): void {
  const [, check, key] = CHECK.exec(text) ?? [];
  if (check !== undefined && key !== undefined) checks.set(key.trim(), check);
}
