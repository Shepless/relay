import type { RpcOutput } from '@relay-v3/contract';

/** One structured item of a chat, as `chat.transcript` and the `chat` stream give it. */
export type ChatItem = NonNullable<RpcOutput<'chat.transcript'>['items']>[number];
/** Text the `chat` stream adds to a message or reasoning item it already sent. */
type TextAppend = NonNullable<RpcOutput<'chat.transcript'>['appends']>[number];
/** One turn's model, effort, state and telemetry, sent once per turn beside its items. */
export type TurnMeta = NonNullable<RpcOutput<'chat.transcript'>['turnMeta']>[number];
type Of<K extends ChatItem['kind']> = Extract<ChatItem, { kind: K }>;

export type WorkItem = Of<'reasoning'> | Of<'tool_call'> | Of<'edits'>;
export type QuestionItem = Of<'question'>;
export type ActivityItem = Of<'notice'> | Of<'user_message'>;
/** A switch to another AI tool or model, or a compaction. */
export type ModelSwitchItem = Of<'model_switch'>;

/** What one exchange shows below its prompt, in the order it happened. */
export type ExchangeEntry =
  /** A run of thinking, tool calls and edits, folded into one collapsible block. */
  | { readonly type: 'work'; readonly key: number; readonly items: readonly WorkItem[] }
  | { readonly type: 'answer'; readonly key: number; readonly item: Of<'assistant_message'> }
  /** A quiet divider: a notice, or a message Relay itself sent into the chat. */
  | { readonly type: 'activity'; readonly key: number; readonly item: ActivityItem }
  /** The chat moved to another AI tool or model, or was compacted: a timeline divider in place. */
  | { readonly type: 'switch'; readonly key: number; readonly item: ModelSwitchItem }
  /** Questions asked together, answered in one wizard. */
  | { readonly type: 'questions'; readonly key: number; readonly items: readonly QuestionItem[] };

/** One turn of the conversation: what the owner asked (null before the first prompt) and everything Lead did about it. */
export interface Exchange {
  readonly key: number;
  readonly prompt: Of<'user_message'> | null;
  readonly entries: readonly ExchangeEntry[];
  /** Every item it was grouped from, in order: an exchange whose items are unchanged is kept as it was. */
  readonly items: readonly ChatItem[];
  /** Some item in it is still being written (the engine marks every item of a running turn). */
  readonly streaming: boolean;
  /** The turn Lead's reply ran on (its last answer's), whose `turnMeta` its footer shows; null before any reply. */
  readonly turnId: number | null;
}

/** What one `chat` stream delta changes of the items shown: items new or revised whole, and text streaming in. */
interface ItemsDelta {
  readonly items?: readonly ChatItem[];
  readonly appends?: readonly TextAppend[];
}

/**
 * Adds deltas' items to those shown, each delta in the order it came, so a later whole item is never overwritten by
 * an earlier append: a new item (past the last ordinal) goes on the end, one already shown (revised) is replaced where
 * it is, and text streaming in is added to its item's text from where the append says it starts. Revisions are of
 * recent items, so the search runs from the end.
 */
export function mergeItems(shown: readonly ChatItem[], deltas: readonly ItemsDelta[]): readonly ChatItem[] {
  if (deltas.every((delta) => !delta.items?.length && !delta.appends?.length)) return shown;
  const merged = [...shown];
  for (const { items = [], appends = [] } of deltas) {
    for (const item of items) replaceOrAdd(merged, item);
    for (const append of appends) applyAppend(merged, append);
  }
  return merged;
}

function replaceOrAdd(merged: ChatItem[], item: ChatItem): void {
  if (item.ordinal > (merged.at(-1)?.ordinal ?? -1)) {
    merged.push(item);
    return;
  }
  const at = merged.findLastIndex((each) => each.id === item.id);
  if (at !== -1) merged[at] = item;
}

/** Replaces the message or reasoning item `append` names with its text extended from where the append starts. */
function applyAppend(merged: ChatItem[], { id, from, append, at, streaming }: TextAppend): void {
  const index = merged.findLastIndex((each) => each.id === id);
  const item = merged[index];
  if (item?.kind === 'assistant_message' || item?.kind === 'reasoning') merged[index] = { ...item, text: item.text.slice(0, from) + append, at, streaming };
}

const isWork = (item: ChatItem): item is WorkItem => item.kind === 'reasoning' || item.kind === 'tool_call' || item.kind === 'edits';

type Entry<T extends ExchangeEntry['type']> = Extract<ExchangeEntry, { type: T }>;
/** An entry while it is built: a run's items are pushed in place, so a long run costs its length, not its square. */
type Building = Entry<'answer'> | Entry<'activity'> | Entry<'switch'> | (Entry<'work'> & { readonly items: WorkItem[] }) | (Entry<'questions'> & { readonly items: QuestionItem[] });
interface Grouping {
  readonly key: number;
  readonly prompt: Of<'user_message'> | null;
  readonly entries: Building[];
  readonly items: ChatItem[];
  streaming: boolean;
  turnId: number | null;
}

/**
 * Groups items into exchanges: each owner message opens one, and runs of work or of questions are kept together. An
 * exchange of `previous` whose items are all the same objects is kept as it was, so only an exchange that changed
 * (the one streaming, as a rule) is drawn again.
 */
export function groupExchanges(items: readonly ChatItem[], previous: readonly Exchange[] = []): readonly Exchange[] {
  const groups: Grouping[] = [];
  let current: Grouping | null = null;
  for (const item of items) {
    if (item.kind === 'user_message' && item.source === 'owner') {
      current = { key: item.id, prompt: item, entries: [], items: [item], streaming: item.streaming, turnId: null };
      groups.push(current);
      continue;
    }
    if (current === null) {
      current = { key: item.id, prompt: null, entries: [], items: [], streaming: false, turnId: null };
      groups.push(current);
    }
    current.items.push(item);
    current.streaming ||= item.streaming;
    if (item.kind === 'assistant_message') current.turnId = item.turnId ?? current.turnId;
    append(current.entries, item);
  }
  return groups.map((group, index) => {
    const before = previous[index];
    if (before !== undefined && before.key === group.key && sameItems(before.items, group.items)) return before;
    return { key: group.key, prompt: group.prompt, entries: group.entries, items: group.items, streaming: group.streaming, turnId: group.turnId };
  });
}

const sameItems = (a: readonly ChatItem[], b: readonly ChatItem[]): boolean => a.length === b.length && a.every((item, index) => item === b[index]);

function append(entries: Building[], item: Exclude<ChatItem, Of<'user_message'> & { source: 'owner' }>): void {
  const last = entries.at(-1);
  if (isWork(item)) {
    if (last?.type === 'work') last.items.push(item);
    else entries.push({ type: 'work', key: item.id, items: [item] });
  } else if (item.kind === 'question') {
    if (last?.type === 'questions') last.items.push(item);
    else entries.push({ type: 'questions', key: item.id, items: [item] });
  } else if (item.kind === 'assistant_message') {
    entries.push({ type: 'answer', key: item.id, item });
  } else if (item.kind === 'model_switch') {
    entries.push({ type: 'switch', key: item.id, item });
  } else {
    entries.push({ type: 'activity', key: item.id, item });
  }
}

/** The first line of a text, trimmed. */
const firstLine = (text: string): string => text.trim().split('\n', 1)[0]?.trim() ?? '';

const baseName = (path: string): string => path.split('/').filter(Boolean).at(-1) ?? path;

/** A command's leading words, up to its first flag, path or quote: `git status --short` reads as `git status`. */
function commandName(command: string): string {
  const words = firstLine(command).replace(/^\$\s*/, '').split(/\s+/);
  const kept: string[] = [];
  for (const word of words) {
    if (kept.length === 2 || /^[-./'"~]|[/=]/.test(word)) break;
    kept.push(word);
  }
  return kept.join(' ') || firstLine(command);
}

/** What a tool call did, in a few plain words; the raw title stays one click away. */
export function toolSummary(item: Of<'tool_call'>): string {
  const title = firstLine(item.title);
  switch (item.toolKind) {
    case 'execute':
      return `Ran ${commandName(title)}`;
    case 'read':
      return `Read ${baseName(title.replace(/^read\s+/i, ''))}`;
    case 'edit':
      return `Edited ${baseName(title.replace(/^(edit|write)\s+/i, ''))}`;
    case 'search':
      return `Searched ${title.replace(/^(search|grep|find)\s+/i, '')}`;
    case 'fetch':
      return `Fetched ${title.replace(/^fetch\s+/i, '')}`;
    default:
      return title || 'Tool call';
  }
}

/** The one-line summary a work block shows when folded: what kinds of work it holds, counted. */
export function workSummary(items: readonly WorkItem[]): string {
  const thoughts = items.filter((item) => item.kind === 'reasoning').length;
  const tools = items.filter((item) => item.kind === 'tool_call').length;
  const files = items.reduce((sum, item) => sum + (item.kind === 'edits' ? item.files.length : 0), 0);
  const parts = [
    thoughts > 0 && 'Thought',
    tools > 0 && `${tools} ${tools === 1 ? 'step' : 'steps'}`,
    files > 0 && `edited ${files} ${files === 1 ? 'file' : 'files'}`,
  ].filter((part): part is string => part !== false);
  return parts.join(' · ') || 'Worked';
}

/** An activity's one-line summary, and the rest of it when it says more than that line. */
export function activityOf(item: ActivityItem): { readonly summary: string; readonly details: string | null } {
  const summary = firstLine(item.text) || (item.kind === 'notice' ? (item.noticeKind ?? 'Notice') : 'Relay');
  const full = item.text.trim();
  return { summary, details: full !== summary ? full : null };
}
