// A slice plan's Markdown read into its parts. Pure: the roadmap view and the Slice Drawer read plans through it alone.

interface CheckItem {
  readonly id: string;
  readonly text: string;
  /** How the check is proved, e.g. `tests`, `in the product`, `by hand`. */
  readonly proof: string;
}

type PlanValidation =
  | { readonly ok: true; readonly checks: number; readonly tasks: number }
  | { readonly ok: false; readonly errors: readonly string[] };

interface ReadPlan {
  /** `## Outcome` prose, else whatever precedes the first `##` heading, less the plan's leading `#` title. */
  readonly outcome: string;
  /** The outcome's first sentence on one line, cut at a word to at most `OUTCOME_LINE_MAX` characters. */
  readonly outcomeLine: string;
  /** Each `## Acceptance` item's text by its `id:`. */
  readonly checks: ReadonlyMap<string, string>;
  /** Every `## Acceptance` item carrying `(proof: ... | id: ...)`, in order, duplicates of an id included. */
  readonly checkItems: readonly CheckItem[];
  /** True when the plan has a `## Outcome` heading. */
  readonly hasOutcomeSection: boolean;
  /** Each `## Tasks` item's text, in order. */
  readonly tasks: readonly string[];
  /** Every other `##` section, in order. */
  readonly extraSections: readonly { readonly heading: string; readonly body: string }[];
}

const OUTCOME_LINE_MAX = 140;
const CHECK = /^(.*?)\s*\(proof: ([^|]*)\| id: ([^)]+)\)$/;
const SIMPLER = /^[ \t]*Simpler because:[ \t]*\S/m;

const HEADING = /^##[ \t]+(.*\S)[ \t]*$/gm;
/** The plan's leading `# ...` title line(s) and the blank lines around them. */
const TITLE = /^(?:\s*#[ \t][^\n]*(?:\n|$))+/;
/** The sections whose items must be checkboxes. */
const CHECKBOX_SECTIONS = ['Acceptance', 'Tasks'] as const;
const ITEM = /^[ \t]*- \[[ xX]\] (.+)$/gm;
/** A top-level list line; indented sub-bullets under a checkbox are detail, not items. */
const LIST_LINE = /^(?:[-*+]|\d+[.)])[ \t]+\S/;
const CHECKBOX_LINE = /^- \[[ xX]\] /;
/** A top-level line written as a checkbox, well formed or not: `-[ ] x` and `[ ] x` included. */
const CHECKBOX_ATTEMPT = /^(?:[-*+][ \t]*)?\[[ xX]?\]/;

/** Each `- [ ]` / `- [x]` list item's text in `body`, in order. */
const itemsOf = (body: string): string[] => Array.from(body.matchAll(ITEM), (match) => match[1] ?? '');

/** Whether `body` contains a top-level plain bullet or numbered list item that is not a `- [ ]` / `- [x]` checkbox. */
const hasNonCheckboxList = (body: string): boolean => body.split('\n').some((line) => LIST_LINE.test(line) && !CHECKBOX_LINE.test(line));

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

const normalized = (plan: string): string => (plan.includes('\r') ? plan.replace(/\r\n?/g, '\n') : plan);

export function readPlan(plan: string): ReadPlan {
  const { preamble, sections } = sectionsOf(normalized(plan));
  return readSections(preamble, sections);
}

function readSections(preamble: string, sections: readonly { readonly heading: string; readonly body: string }[]): ReadPlan {
  let outcome: string | null = null;
  const checkItems: CheckItem[] = [];
  let tasks: string[] = [];
  const extraSections: { heading: string; body: string }[] = [];
  for (const section of sections) {
    const name = section.heading.toLowerCase();
    if (name === 'outcome') outcome ??= section.body;
    else if (name === 'tasks') tasks = itemsOf(section.body);
    else if (name === 'acceptance') for (const text of itemsOf(section.body)) addCheck(checkItems, text);
    else extraSections.push(section);
  }
  const text = outcome ?? preamble;
  const checks = new Map(checkItems.map((item) => [item.id, item.text]));
  return { outcome: text, outcomeLine: oneLine(text), checks, checkItems, hasOutcomeSection: outcome !== null, tasks, extraSections };
}

/** An acceptance item as a check, or null without a non-blank text and `(proof: ... | id: ...)`. */
function checkOf(item: string): CheckItem | null {
  const [, text = '', proof = '', id = ''] = CHECK.exec(item.trimEnd()) ?? [];
  return text && proof.trim() && id.trim() ? { id: id.trim(), text, proof: proof.trim() } : null;
}

/** Adds an acceptance item to `checkItems` when it is a check; `validatePlan` reports the ones that are not. */
function addCheck(checkItems: CheckItem[], item: string): void {
  const check = checkOf(item);
  if (check) checkItems.push(check);
}

/** Lines of an acceptance section meant as a check that would not be read as one; indented detail counts only if it claims a proof. */
const malformedChecks = (body: string): string[] =>
  body.split('\n').filter((line) => {
    const claimed = CHECKBOX_ATTEMPT.test(line) || (/^[ \t]+- \[[ xX]\] /.test(line) && line.includes('(proof:'));
    const item = /^[ \t]*- \[[ xX]\] (.+)$/.exec(line)?.[1];
    return claimed && (item === undefined || checkOf(item) === null);
  });

/** Whether `plan` has the canonical structure: a non-empty `## Outcome`, at least one proved `## Acceptance` check, unique check ids and a `Simpler because:` line. */
export function validatePlan(plan: string): PlanValidation {
  const text = normalized(plan);
  const { preamble, sections } = sectionsOf(text);
  const read = readSections(preamble, sections);
  const errors: string[] = [];
  if (!read.hasOutcomeSection || read.outcome === '') errors.push('The plan needs a non-empty "## Outcome" section.');
  if (read.checkItems.length === 0) {
    errors.push('The plan needs at least one "## Acceptance" checkbox item, e.g. `- [ ] <check> (proof: <how shown> | id: <id>)`.');
  }
  for (const heading of CHECKBOX_SECTIONS) {
    if (sections.some((section) => section.heading.toLowerCase() === heading.toLowerCase() && hasNonCheckboxList(section.body))) {
      errors.push(`Items under "## ${heading}" must use "- [ ] " / "- [x] " checkboxes (not plain bullets or numbered lists).`);
    }
  }
  const malformed = sections.filter((section) => section.heading.toLowerCase() === 'acceptance').flatMap((section) => malformedChecks(section.body));
  if (malformed.length > 0) {
    errors.push(`Every "## Acceptance" checkbox must read \`- [ ] <check> (proof: <how shown> | id: <id>)\`; fix: ${malformed.map((line) => JSON.stringify(line.trim())).join(', ')}.`);
  }
  const duplicates = read.checkItems.length === read.checks.size ? [] : repeatedIds(read.checkItems);
  if (duplicates.length > 0) errors.push(`Check ids must be unique; repeated: ${duplicates.join(', ')}.`);
  if (!SIMPLER.test(text)) errors.push('The plan needs a non-empty "Simpler because:" line.');
  return errors.length > 0 ? { ok: false, errors } : { ok: true, checks: read.checkItems.length, tasks: read.tasks.length };
}

/** Each id that appears on more than one check, once. */
function repeatedIds(checkItems: readonly CheckItem[]): string[] {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const { id } of checkItems) (seen.has(id) ? repeated : seen).add(id);
  return [...repeated];
}
