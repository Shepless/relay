/**
 * What a knowledge topic's file is called in a list (the owner, 2026-11-30): decided here, once, and read by the
 * topic's page. Its first markdown heading when it has one; else a readable name made from its file name. Never its
 * first line of text: many files of a topic open with the same sentence ("Read [AGENTS.md](../../AGENTS.md), …"), and
 * a sentence of markdown is not a name.
 */

/** A heading's words without their markdown: links as their words, no code marks, emphasis or trailing #s. */
export function plainHeading(heading: string): string {
  return heading
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>\s]+>/g, '')
    .replace(/[`*_~]+/g, '')
    .replace(/\s+#+\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A file's first markdown heading (`#` to `###`), in plain words; null when it has none. Its front matter is not read. */
export function titleOf(text: string): string | null {
  const body = text.replace(/^﻿?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '');
  const heading = /^#{1,3}[ \t]+(.+)$/m.exec(body)?.[1];
  const plain = heading ? plainHeading(heading) : '';
  return plain ? plain.slice(0, 120) : null;
}

/** The kinds of file a name may start with, said before a colon: "role-frontend.md" is "Role: frontend". */
const KINDS = new Set(['role', 'skill', 'agent', 'guide']);

/** A readable name from a file's name: "current-state.md" is "Current state", "role-frontend.md" is "Role: frontend". */
export function nameFromFile(rel: string): string {
  const base = (rel.split(/[\\/]/).pop() ?? rel).replace(/\.[A-Za-z0-9]+$/, '');
  const words = base.split(/[-_\s]+/).filter(Boolean);
  if (!words.length) {
    return rel;
  }
  const upper = (word: string) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`;
  if (words.length > 1 && KINDS.has(words[0].toLowerCase())) {
    return `${upper(words[0].toLowerCase())}: ${words.slice(1).join(' ')}`;
  }
  return upper(words.join(' '));
}

/**
 * The label of each file of a topic, in their order. Two files with the same label get their folder after it
 * ("Overview · billing"; one at the top of the topic stays as it is when that tells them apart), and their file's
 * name when even that is the same.
 */
export function fileLabels(files: readonly { rel: string; title?: string | null }[]): string[] {
  const base = files.map((file) => file.title?.trim() || nameFromFile(file.rel));
  const folderOf = (rel: string) => rel.split(/[\\/]/).slice(0, -1).join('/');
  const same = (labels: string[], index: number) => labels.filter((label) => label.toLowerCase() === labels[index].toLowerCase()).length > 1;
  const withFolder = base.map((label, index) => (same(base, index) && folderOf(files[index].rel) ? `${label} · ${folderOf(files[index].rel)}` : label));
  return withFolder.map((label, index) => (same(withFolder, index) ? `${base[index]} · ${files[index].rel}` : label));
}
