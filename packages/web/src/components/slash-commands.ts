// The message box's `/` commands as plain text: which command is being typed, what picking one writes, and what a
// message starting with one asks for. Pure, so the menu, the hint under the box and the send read commands one way.

interface SlashCommandSpec {
  readonly name: string;
  readonly description: string;
  /** What follows the command, in order; the last takes the rest of the message. */
  readonly args: readonly string[];
  /** Why it cannot run while Lead replies; absent when it can. */
  readonly busy?: string;
}

/** Every command, in the menu's order. */
export const SLASH_COMMANDS = [
  { name: 'workflow', description: 'Run a playbook or thinking workflow from chat', args: ['playbook', 'brief'] },
  { name: 'abtest', description: 'Replay a challenger model on finished slices; @slice mentions pre-pick them', args: [] },
  { name: 'btw', description: 'Ask a side question without derailing this thread', args: ['question'] },
  { name: 'status', description: 'Project and pipeline snapshot', args: [] },
  { name: 'usage', description: 'Subscription quota and usage snapshot', args: [] },
  { name: 'compact', description: 'Compact this chat’s context', args: [], busy: 'Lead is replying — compact once it finishes' },
  { name: 'preview', description: 'Open or check the project preview', args: [] },
  { name: 'new', description: 'Start a fresh Lead chat', args: [] },
] as const satisfies readonly SlashCommandSpec[];

type Spec = (typeof SLASH_COMMANDS)[number];
export type SlashCommandName = Spec['name'];

/** A command read from a message, ready to run. */
export type SlashCommand =
  | { readonly name: 'workflow'; readonly slug: string; readonly objective: string }
  | { readonly name: 'btw'; readonly question: string }
  | { readonly name: 'status' | 'usage' | 'compact' | 'preview' | 'new' | 'abtest' };

/**
 * What the caret is in: a command name being typed at the very start (`/sta`), or a playbook's slug after `/workflow `,
 * which sits at `from` with the caret at `to`. A slug is word characters only, so an `@` there is a mention's.
 */
export type SlashTrigger =
  | { readonly kind: 'command'; readonly query: string }
  | { readonly kind: 'playbook'; readonly query: string; readonly from: number; readonly to: number };

export function slashTrigger(text: string, caret: number): SlashTrigger | null {
  const before = text.slice(0, caret);
  const command = /^\/([a-z]*)$/i.exec(before);
  if (command !== null) return { kind: 'command', query: (command[1] ?? '').toLowerCase() };
  const playbook = /^\/workflow\s+([\w-]*)$/.exec(before);
  if (playbook === null) return null;
  const query = playbook[1] ?? '';
  return { kind: 'playbook', query, from: caret - query.length, to: caret };
}

const specOf = (name: string): Spec | undefined => SLASH_COMMANDS.find((spec) => spec.name === name);

/** The commands whose name starts with `query`, in the menu's order. */
export const commandsMatching = (query: string): readonly Spec[] => SLASH_COMMANDS.filter((spec) => spec.name.startsWith(query));

type Edit = { readonly text: string; readonly caret: number };

/**
 * The text with its first word replaced by `/name`, kept apart by a space from what follows; the caret goes past that
 * space when the command takes arguments, else right after its name.
 */
export function insertCommand(text: string, name: SlashCommandName): Edit {
  const takesArgs = specOf(name)!.args.length > 0;
  const rest = text.replace(/^\S*\s*/, '');
  const word = `/${name}`;
  return { text: `${word}${takesArgs || rest !== '' ? ' ' : ''}${rest}`, caret: word.length + (takesArgs ? 1 : 0) };
}

/** The text with the slug being typed (and the rest of its word) replaced by `slug` and one space, the caret after it. */
export function insertPlaybook(text: string, trigger: { readonly from: number; readonly to: number }, slug: string): Edit {
  const word = `${slug} `;
  return { text: `${text.slice(0, trigger.from)}${word}${text.slice(trigger.to).replace(/^\S*\s?/, '')}`, caret: trigger.from + word.length };
}

/** A message read as a command: `null` when it is not one (no leading `/`, or a path like `/home/me`). */
type SlashRead = { readonly ok: true; readonly command: SlashCommand } | { readonly ok: false; readonly error: string } | null;

/** What a message asks for, with why it cannot run when it cannot: unknown, missing what it needs, or busy while Lead replies. */
export function readSlash(text: string, running: boolean): SlashRead {
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (match === null) return null;
  const word = match[1] ?? '';
  // a second slash makes it a path, sent as typed
  if (word.includes('/')) return null;
  const spec = specOf(word);
  if (spec === undefined) return { ok: false, error: `No command /${word}. Type / to see the commands.` };
  if (running && 'busy' in spec) return { ok: false, error: spec.busy };
  return withArgs(spec.name, (match[2] ?? '').trim());
}

/** A known command with what follows it, or why that is not what it takes. */
function withArgs(name: SlashCommandName, rest: string): NonNullable<SlashRead> {
  switch (name) {
    case 'workflow': {
      const slug = /^\S*/.exec(rest)?.[0] ?? '';
      const objective = rest.slice(slug.length).trim();
      if (slug === '') return { ok: false, error: 'Pick a playbook after /workflow.' };
      if (objective === '') return { ok: false, error: `Add a brief for ${slug}: what should it work on?` };
      return { ok: true, command: { name: 'workflow', slug, objective } };
    }
    case 'btw':
      return rest === '' ? { ok: false, error: 'Ask your question after /btw.' } : { ok: true, command: { name: 'btw', question: rest } };
    // what follows is the slices @-mentioned, read from the mentions picked rather than from the text
    case 'abtest':
      return { ok: true, command: { name } };
    default:
      return rest === '' ? { ok: true, command: { name } } : { ok: false, error: `/${name} takes nothing after it.` };
  }
}

type ArgState = 'done' | 'current' | 'todo';

/** A command that takes arguments, as typed so far: each argument and how far it is filled. */
export interface SlashHint {
  readonly name: SlashCommandName;
  readonly args: readonly { readonly name: string; readonly state: ArgState }[];
}

/**
 * The live hint for a known command that takes arguments: each one, done once a word and a space follow it, the one
 * being typed current. The last argument takes the rest, so it is never done.
 */
export function slashHint(text: string): SlashHint | null {
  const match = /^\/([a-z]+)(?:\s([\s\S]*))?$/.exec(text);
  const spec = match === null ? undefined : specOf(match[1] ?? '');
  if (match === null || spec === undefined || spec.args.length === 0) return null;
  const typed = match[2] === undefined ? 0 : (match[2].trimStart().match(/\S+\s+/g) ?? []).length;
  const current = Math.min(spec.args.length - 1, typed);
  return { name: spec.name, args: spec.args.map((name, at) => ({ name, state: at < current ? 'done' : at === current ? 'current' : 'todo' })) };
}
