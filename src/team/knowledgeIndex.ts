import * as fs from 'node:fs';
import * as nodePath from 'node:path';

import { areaSlug, type KnowledgeArea } from './Knowledge';

export function read(path: string): string {
  try { return fs.readFileSync(path, 'utf8'); } catch { return ''; }
}

// ---- Layer 4: word and identifier index --------------------------------------

const STOP = new Set(('the and for with that this from into when then than have will would should could there their them they what which while where your about after before other these those only also just more most some such each every over under used uses using make made does done like need needs file files code read write see note notes area areas knowledge contents page tokens title description include true false null none todo test tests work works line lines here more first last same both very much many').split(' '));
const IDENT = /\b(?:[a-z]+(?:[A-Z][a-z0-9]*)+|[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+|[A-Za-z][a-z0-9]*(?:_[A-Za-z0-9]+)+|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|[a-z][a-z0-9]*(?:-[a-z0-9]+)+)\b/g;

interface FileIndex { mtimeMs: number; terms: Set<string>; idents: Set<string> }
const indexCache = new Map<string, FileIndex>();

/** Identifiers (camelCase, PascalCase, snake_case, kebab-case, SCREAMING_CASE) in a text. */
function identsIn(text: string): string[] {
  return [...text.matchAll(IDENT)].map(m => m[0]).filter(w => w.length >= 3);
}

function wordsIn(text: string): string[] {
  return (text.toLowerCase().match(/[a-z][a-z0-9]{3,}/g) ?? []).filter(w => !STOP.has(w));
}

function indexFile(path: string): FileIndex {
  let mtimeMs = -1;
  try { mtimeMs = fs.statSync(path).mtimeMs; } catch { /* gone */ }
  const hit = indexCache.get(path);
  if (hit && hit.mtimeMs === mtimeMs) { return hit; }
  const text = read(path).replace(/^---\r?\n[\s\S]*?\r?\n---/, '');
  const headings = [...text.matchAll(/^#{1,6}\s+(.+)$/gm)].map(m => m[1]).join(' ');
  const ticked = [...text.matchAll(/`([^`\n]+)`/g)].map(m => m[1]);
  const idents = new Set([...ticked.flatMap(t => t.match(/[A-Za-z_][\w-]*[A-Za-z0-9]/g) ?? []).filter(w => w.length >= 3), ...identsIn(text)]);
  const entry = { mtimeMs, terms: new Set([...wordsIn(headings), ...[...idents].map(i => i.toLowerCase())]), idents };
  indexCache.set(path, entry);
  return entry;
}

/** A pack's index: its title, description and files. */
export function packIndex(area: KnowledgeArea): { terms: Set<string>; idents: Set<string> } {
  const terms = new Set(wordsIn(`${area.title} ${area.description ?? ''}`));
  const idents = new Set<string>();
  const readme = nodePath.join(area.dir, 'README.md');
  for (const p of [readme, ...area.files.map(f => f.path)]) {
    if (!/\.(md|markdown)$/i.test(p)) { continue; }
    const f = indexFile(p);
    f.terms.forEach(t => terms.add(t));
    f.idents.forEach(i => idents.add(i));
  }
  return { terms, idents };
}

/** Why a text matches a pack's index, or undefined. */
export function indexHits(area: KnowledgeArea, text: string, idx: { terms: Set<string>; idents: Set<string> }): string[] | undefined {
  const words = new Set(text.toLowerCase().split(/[^a-z0-9_-]+/).filter(Boolean));
  const names = [area.name.toLowerCase(), areaSlug(area.title)];
  const named = names.find(n => n.length >= 3 && (words.has(n) || new RegExp(`(?:^|[^a-z0-9])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9])`).test(text.toLowerCase())));
  if (named) { return [`name:${named}`]; }
  const exact = identsIn(text).concat(text.match(/[A-Za-z_]\w{4,}/g) ?? []).find(w => w.length >= 5 && idx.idents.has(w) && /[A-Z_]|[a-z][A-Z]/.test(w));
  if (exact) { return [`ident:${exact}`]; }
  const hits = [...new Set(wordsIn(text).concat(identsIn(text).map(i => i.toLowerCase())))].filter(w => idx.terms.has(w));
  return hits.length >= 2 ? hits.slice(0, 5).map(h => `term:${h}`) : undefined;
}
