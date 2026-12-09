import { isId, isValidRunnerId, type MilestoneId, type RunnerKind, type SliceId } from '@relay-v3/contract';

/**
 * What one agent turn's text shows, read from its fenced blocks (a fence of three or more backticks, closed by at least
 * as many): ```` ```thinking ```` is a collapsible thinking
 * block, ```` ```tool <name> <summary> ```` a tool-call row whose body is its detail, ```` ```card ```` an inline
 * card written as JSON, ```` ```html ```` a live preview of the page it holds, ```` ```mermaid ```` a diagram,
 * ```` ```chart ```` a chart spec, any other fence a code block, and the text between them prose. A fence still open
 * (the turn is streaming) runs to the end of the text; a card whose JSON is not (yet) one of the cards, and an html
 * page, diagram or chart whose fence is not closed yet, show as code.
 */
export type ChatBlock =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'code'; readonly lang: string; readonly text: string }
  | { readonly kind: 'thinking'; readonly text: string }
  | { readonly kind: 'tool'; readonly name: string; readonly summary: string; readonly detail: string }
  | { readonly kind: 'html'; readonly text: string }
  | { readonly kind: 'mermaid'; readonly text: string }
  | { readonly kind: 'chart'; readonly text: string }
  | { readonly kind: 'card'; readonly card: ChatCard };

export interface ModelRoute {
  readonly runner: RunnerKind;
  readonly model: string;
}

export type ChatCard =
  | { readonly type: 'slice'; readonly sliceId: SliceId; readonly title: string; readonly summary: string }
  | { readonly type: 'decision'; readonly id: string; readonly question: string; readonly options: readonly DecisionOption[] }
  | { readonly type: 'replan'; readonly summary: string; readonly changes: readonly ReplanChange[] }
  | { readonly type: 'release'; readonly milestoneId: MilestoneId; readonly title: string; readonly stats: readonly ReleaseStat[] }
  | { readonly type: 'handoff'; readonly from: ModelRoute; readonly to: ModelRoute; readonly resetsAt: string | null };

/** A decision's option: written as a plain label, or as `{ label, description }`. */
export interface DecisionOption {
  readonly label: string;
  readonly description: string;
}

interface ReplanChange {
  readonly mark: '+' | '-' | '~';
  readonly name: string;
  readonly note: string;
}

interface ReleaseStat {
  readonly label: string;
  readonly value: string;
}

/**
 * An opening fence: three or more backticks, then its kind and the rest of its line. As in Markdown, that line holds no
 * other backtick, so a line starting with an inline span (```` ```foo``` ````) stays prose instead of fencing the rest.
 */
const FENCE = /^(`{3,})([^`\s]*)\s*([^`]*)$/;

export function parseTurn(text: string): ChatBlock[] {
  const blocks: ChatBlock[] = [];
  const lines = text.split('\n');
  let prose: string[] = [];
  const endProse = () => {
    const joined = prose.join('\n').trim();
    if (joined !== '') blocks.push({ kind: 'text', text: joined });
    prose = [];
  };
  for (let index = 0; index < lines.length; index++) {
    const open = FENCE.exec(lines[index] ?? '');
    if (open === null) {
      prose.push(lines[index] ?? '');
      continue;
    }
    endProse();
    const end = closingLine(lines, index + 1, open[1] ?? '```');
    blocks.push(fenced(open[2] ?? '', open[3] ?? '', lines.slice(index + 1, end).join('\n'), end < lines.length));
    index = end;
  }
  endProse();
  return blocks;
}

/**
 * The line that closes a fence opened with `ticks`: backticks only, at least as many (as in Markdown), so a body
 * holding a line of three backticks (tool output often does) is fenced with four. The end of the text if none does.
 */
function closingLine(lines: readonly string[], from: number, ticks: string): number {
  for (let at = from; at < lines.length; at++) {
    const line = (lines[at] ?? '').trim();
    if (line.length >= ticks.length && /^`+$/.test(line)) return at;
  }
  return lines.length;
}

/** A fenced block; an html page, diagram or chart still being written (its fence not closed yet) shows as code, so it is drawn once. */
function fenced(lang: string, info: string, body: string, closed: boolean): ChatBlock {
  if (lang === 'thinking') return { kind: 'thinking', text: body.trim() };
  if (lang === 'html' || lang === 'mermaid' || lang === 'chart') return closed ? { kind: lang, text: body } : { kind: 'code', lang, text: body };
  if (lang === 'tool') {
    const [name, ...summary] = info.split(/\s+/);
    return { kind: 'tool', name: name || 'tool', summary: summary.join(' '), detail: body };
  }
  const card = lang === 'card' ? cardOf(parseJson(body)) : null;
  return card === null ? { kind: 'code', lang, text: body } : { kind: 'card', card };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null; // a card still streaming, or not JSON: shown as code
  }
}

type Fields = Readonly<Record<string, unknown>>;

const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const sliceIdOf = (value: unknown): SliceId | null => (typeof value === 'string' && isId('slice', value) ? value : null);
const milestoneIdOf = (value: unknown): MilestoneId | null => (typeof value === 'string' && isId('milestone', value) ? value : null);
const listOf = <T>(value: unknown, item: (entry: unknown) => T | null): T[] | null => {
  if (!Array.isArray(value)) return null;
  const items = value.map(item);
  return items.every((entry) => entry !== null) ? (items as T[]) : null;
};
const all = <T extends object>(fields: { readonly [K in keyof T]: T[K] | null }): T | null => (Object.values(fields).includes(null) ? null : (fields as T));

function routeOf(value: unknown): ModelRoute | null {
  if (!isFields(value)) return null;
  const runner = value['runner'];
  return isValidRunnerId(runner) ? all<ModelRoute>({ runner, model: text(value['model']) }) : null;
}

const changeOf = (value: unknown): ReplanChange | null => {
  if (!isFields(value)) return null;
  const mark = (['+', '-', '~'] as const).find((known) => known === value['mark']) ?? null;
  return all<ReplanChange>({ mark, name: text(value['name']), note: text(value['note']) ?? '' });
};

const optionOf = (value: unknown): DecisionOption | null => {
  if (typeof value === 'string') return { label: value, description: '' };
  return isFields(value) ? all<DecisionOption>({ label: text(value['label']), description: text(value['description']) ?? '' }) : null;
};

const statOf = (value: unknown): ReleaseStat | null => (isFields(value) ? all<ReleaseStat>({ label: text(value['label']), value: text(value['value']) }) : null);

/** Each card's reader, by its `type`: a card with a field missing or of the wrong kind is no card. */
const CARD_READERS: Readonly<Record<ChatCard['type'], (fields: Fields) => ChatCard | null>> = {
  slice: (f) => all({ type: 'slice' as const, sliceId: sliceIdOf(f['sliceId']), title: text(f['title']), summary: text(f['summary']) ?? '' }),
  decision: (f) => all({ type: 'decision' as const, id: text(f['id']), question: text(f['question']), options: listOf(f['options'], optionOf) }),
  replan: (f) => all({ type: 'replan' as const, summary: text(f['summary']) ?? '', changes: listOf(f['changes'], changeOf) }),
  release: (f) => all({ type: 'release' as const, milestoneId: milestoneIdOf(f['milestoneId']), title: text(f['title']), stats: listOf(f['stats'] ?? [], statOf) }),
  handoff: (f) => {
    const card = all({ type: 'handoff' as const, from: routeOf(f['from']), to: routeOf(f['to']) });
    return card === null ? null : { ...card, resetsAt: text(f['resetsAt']) };
  },
};

function cardOf(value: unknown): ChatCard | null {
  if (!isFields(value)) return null;
  const type = Object.keys(CARD_READERS).find((known) => known === value['type']) as ChatCard['type'] | undefined;
  return type === undefined ? null : CARD_READERS[type](value);
}
