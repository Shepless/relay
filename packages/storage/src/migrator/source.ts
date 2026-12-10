// Read-only access to a v2 home (`~/.relay/`): its JSON files, its agent files and its `relay.db` stores. Nothing here
// opens a v2 file for writing; a store is attached with SQLite's `mode=ro`, so a stray write fails instead of landing.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** The parsed JSON file at `path`, or `fallback` when there is none. */
export function readJson<T>(path: string, fallback: T): T {
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as T) : fallback;
}

/** One v2 agent file: its front-matter fields (lists parsed from `[a, b]`) and the instructions below them. */
export interface AgentFile {
  readonly meta: Record<string, string | string[]>;
  readonly instructions: string;
}

const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

const unquote = (value: string): string => value.trim().replace(/^(["'])(.*)\1$/, '$2');

function fieldValue(raw: string): string | string[] {
  const value = raw.trim();
  if (!value.startsWith('[') || !value.endsWith(']')) return unquote(value);
  return value.slice(1, -1).split(',').map(unquote).filter((item) => item !== '');
}

/** Parses an `*.agent.md` file: `key: value` front matter between `---` lines, then the instructions. */
function parseAgentFile(text: string): AgentFile {
  const match = FRONT_MATTER.exec(text);
  if (!match) return { meta: {}, instructions: text.trim() };
  const meta: Record<string, string | string[]> = {};
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon > 0) meta[line.slice(0, colon).trim()] = fieldValue(line.slice(colon + 1));
  }
  return { meta, instructions: (match[2] ?? '').trim() };
}

/** The v2 agent files under `agents/`, by file name order so a run is deterministic. */
export function readAgentFiles(v2Home: string): AgentFile[] {
  const dir = join(v2Home, 'agents');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.agent.md'))
    .sort()
    .map((name) => parseAgentFile(readFileSync(join(dir, name), 'utf8')));
}

/** Attaches the v2 store at `path` to `db` as schema `alias`, read-only. */
export function attachReadOnly(db: DatabaseSync, path: string, alias: string): void {
  db.prepare(`ATTACH DATABASE ? AS ${alias}`).run(`${pathToFileURL(path).href}?mode=ro`);
}

/** The names of the tables in the attached schema `alias`. */
export function tablesOf(db: DatabaseSync, alias: string): Set<string> {
  const rows = db.prepare(`SELECT name FROM ${alias}.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all();
  return new Set(rows.map((row) => String(row['name'])));
}
