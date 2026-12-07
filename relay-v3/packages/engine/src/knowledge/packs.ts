// Knowledge packs on disk: one folder per pack under the project's knowledge folder. The pack's `pack.md` opens with
// frontmatter saying which code paths and roles it is for and the commit it was last checked against; its text is every
// `.md` file in the folder, `pack.md` first, then the rest alphabetically. Reading is synchronous and done once per
// prompt assembly or upkeep call, never per file change.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const PACK_FILE = 'pack.md';

/** What a pack's frontmatter says about it. */
interface PackMeta {
  readonly title: string;
  /** Globs (`**`, `*`, `?`) of the code paths the pack describes, relative to the repository. */
  readonly paths: readonly string[];
  /** Agent roles that always get the pack, whatever they touch. */
  readonly roles: readonly string[];
  /** Given to every agent. */
  readonly everyone: boolean;
  /** The commit the pack was last checked or refreshed against; null when it never was. */
  readonly verified: string | null;
}

/** One pack, read whole. */
export interface KnowledgePack extends PackMeta {
  readonly name: string;
  readonly text: string;
}

/** A pack whose frontmatter is wrong, and why: it is left out rather than guessed at. */
export interface InvalidPack {
  readonly name: string;
  readonly problems: readonly string[];
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const KEYS = new Set(['title', 'paths', 'roles', 'everyone', 'verified']);
const LIST_KEYS = new Set(['paths', 'roles']);

/** A scalar without its surrounding `'...'` or `"..."` (YAML needs them around a glob that starts with `*`). */
const unquote = (value: string): string => value.trim().replace(/^(["'])(.*)\1$/, '$2');

/** `[a, b]` or a bare word, as a list. */
function inlineList(value: string): string[] {
  const inner = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
  return inner.split(',').map(unquote).filter((item) => item !== '');
}

/** One `key:` line's value: an empty list key opens a `- item` list; a list key with a value is an inline list. */
function fieldValue(key: string, value: string): string | string[] {
  if (!LIST_KEYS.has(key)) return unquote(value);
  return value === '' ? [] : inlineList(value);
}

/** The `key: value` and `key:` + `- item` lines of a frontmatter block, keyed; unknown keys are reported. */
function parseFields(block: string, problems: string[]): Map<string, string | string[]> {
  const fields = new Map<string, string | string[]>();
  let list: string[] | null = null;
  for (const line of block.split(/\r?\n/)) {
    const item = /^\s*-\s+(.+)$/.exec(line)?.[1];
    const [, key = '', value = ''] = /^([a-z]+):\s*(.*)$/.exec(line) ?? [];
    if (item !== undefined && list) list.push(unquote(item));
    else if (KEYS.has(key)) {
      const parsed = fieldValue(key, value);
      list = Array.isArray(parsed) && value === '' ? parsed : null;
      fields.set(key, parsed);
    } else if (line.trim() !== '') problems.push(`unreadable frontmatter line "${line.trim()}"`);
  }
  return fields;
}

/** What is wrong with a parsed head: a title is required; a pack must be for some paths, some roles, or everyone. */
function metaProblems(meta: PackMeta, everyone: string): string[] {
  const problems: string[] = [];
  if (meta.title === '') problems.push('title is missing');
  if (everyone !== '' && everyone !== 'true' && everyone !== 'false') problems.push('everyone must be true or false');
  if (!meta.everyone && meta.paths.length === 0 && meta.roles.length === 0) problems.push('pack is for no paths, roles or everyone');
  if (meta.verified !== null && !/^[0-9a-f]{7,40}$/.test(meta.verified)) problems.push('verified must be a commit id');
  return problems;
}

/** Reads and validates a `pack.md` head; a pack with any problem is reported, never guessed at. */
function parseFrontmatter(source: string): { meta: PackMeta; body: string } | { problems: string[] } {
  const head = FRONTMATTER.exec(source);
  if (!head) return { problems: ['pack.md has no frontmatter'] };
  const problems: string[] = [];
  const fields = parseFields(head[1] ?? '', problems);
  const text = (key: string): string => {
    const value = fields.get(key);
    return typeof value === 'string' ? value : '';
  };
  const list = (key: string): string[] => {
    const value = fields.get(key);
    return Array.isArray(value) ? value : [];
  };
  const everyone = text('everyone');
  const meta: PackMeta = {
    title: text('title'), paths: list('paths'), roles: list('roles'), everyone: everyone === 'true', verified: text('verified') || null,
  };
  problems.push(...metaProblems(meta, everyone));
  return problems.length > 0 ? { problems } : { meta, body: source.slice(head[0].length) };
}

function readPack(dir: string, name: string): KnowledgePack | InvalidPack {
  const folder = join(dir, name);
  if (!existsSync(join(folder, PACK_FILE))) return { name, problems: [`${PACK_FILE} is missing`] };
  const parsed = parseFrontmatter(readFileSync(join(folder, PACK_FILE), 'utf8'));
  if ('problems' in parsed) return { name, problems: parsed.problems };
  const others = readdirSync(folder).filter((file) => file.endsWith('.md') && file !== PACK_FILE).sort();
  const text = [parsed.body, ...others.map((file) => readFileSync(join(folder, file), 'utf8'))].map((part) => part.trim()).join('\n\n');
  return { name, ...parsed.meta, text };
}

/** Every pack folder under `dir`, by name; a missing `dir` holds none. */
export function loadPacks(dir: string): { packs: KnowledgePack[]; invalid: InvalidPack[] } {
  const packs: KnowledgePack[] = [];
  const invalid: InvalidPack[] = [];
  if (!existsSync(dir)) return { packs, invalid };
  const names = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  for (const name of names) {
    const pack = readPack(dir, name);
    if ('problems' in pack) invalid.push(pack);
    else packs.push(pack);
  }
  return { packs, invalid };
}
