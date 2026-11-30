import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { areaSlug, refreshContents, type KnowledgeArea } from './Knowledge';
import { yamlValue } from '../utils/FrontMatter';
import { fileLabels } from '../shared/knowledgeLabels';

/**
 * A knowledge topic's settings as the editor page shows them, read from and written back to the
 * front of its README. The topic's knowledge itself is its files, which are written in the editor
 * like any other file; this page is for what the topic is, when agents get it and how it is kept up.
 */
export interface TopicSettings {
  title: string;
  description: string;
  /** The paths of the project it covers. A task that names a file under one starts with this topic. */
  covers: string[];
  everyone: boolean;
  /** How often it should be confirmed: '', or a number and d, w or m ("90d"). */
  reviewEvery: string;
  /** The least effort an agent should use on work that touches it: '', low, medium, high. */
  minEffort: string;
  /** Agents that must review changes to what it covers. */
  reviewers: string[];
}

export interface TopicFileRow {
  rel: string;
  path: string;
  heading: string;
  /** What it is called in the topic's list of files: the one rule, `fileLabels`. */
  label: string;
  tokens: number;
}

const README = 'README.md';
const FRONT = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const KEYS = ['title', 'description', 'include', 'everyone', 'review-every', 'min-effort', 'require-review'];

export function topicSettings(area: KnowledgeArea): TopicSettings {
  return { title: area.title, description: area.description ?? '', covers: area.include, everyone: area.everyone === true, reviewEvery: area.reviewEvery ?? '', minEffort: area.minEffort ?? '', reviewers: area.requireReview ?? [] };
}

/** The topic's own files (not its front page), as rows to open. */
export function topicFileRows(area: KnowledgeArea): TopicFileRow[] {
  const own = area.files.filter((file) => file.path.startsWith(area.dir + nodePath.sep));
  const labels = fileLabels(own);
  return own.map((file, index) => ({ rel: file.rel, path: file.path, heading: file.heading, label: labels[index], tokens: file.tokens }));
}

/**
 * Writes a topic's settings to the front of its README. Lines Relay does not know, and everything
 * below the front matter, are kept as they were. Returns what is wrong with the settings, if anything.
 */
export function saveTopicSettings(area: KnowledgeArea, settings: TopicSettings): string | undefined {
  const title = settings.title.replace(/\s+/g, ' ').trim();
  if (!title) {
    return 'Give the topic a name.';
  }
  const covers = settings.covers.map((entry) => entry.trim().replace(/\\/g, '/')).filter(Boolean);
  const bad = covers.find((entry) => nodePath.isAbsolute(entry) || entry.split('/').includes('..'));
  if (bad) {
    return `"${bad}" is not a path inside the project. Give paths from the project's top folder, like src/payments.`;
  }
  if (settings.reviewEvery && !/^[1-9]\d{0,3}[dwm]$/.test(settings.reviewEvery)) {
    return 'How often to confirm it is a number and d, w or m: 30d, 12w, 6m.';
  }
  const file = nodePath.join(area.dir, README);
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    // (no front page yet: one is made)
  }
  const match = FRONT.exec(text);
  const kept = (match?.[1] ?? '').split(/\r?\n/).filter((line) => line.trim() && !KEYS.some((key) => new RegExp(`^${key}\\s*:`, 'i').test(line)));
  const list = (items: string[]) => `[${items.map((item) => (/[,\[\]:#]|^\s|\s$/.test(item) ? JSON.stringify(item) : item)).join(', ')}]`;
  const lines = [
    `title: ${yamlValue(title)}`,
    `description: ${yamlValue(settings.description.replace(/\s+/g, ' ').trim())}`,
    `include: ${list(covers)}`,
    ...(settings.everyone ? ['everyone: true'] : []),
    ...(settings.reviewEvery ? [`review-every: ${settings.reviewEvery}`] : []),
    ...(settings.minEffort ? [`min-effort: ${settings.minEffort}`] : []),
    ...(settings.reviewers.length ? [`require-review: ${list(settings.reviewers)}`] : []),
    ...kept,
  ];
  const body = match ? text.slice(match[0].length) : text || `# ${title}\n`;
  fs.mkdirSync(area.dir, { recursive: true });
  fs.writeFileSync(file, `---\n${lines.join('\n')}\n---\n${body}`);
  refreshContents(area.dir, area.scope, area.root);
  return undefined;
}

/** A new file in a topic, named from what it is about, with its heading. Returns its path, or what went wrong. */
export function addTopicFile(area: KnowledgeArea, name: string): { path: string } | string {
  const title = name.replace(/\s+/g, ' ').trim();
  if (!title) {
    return 'Say what the file is about.';
  }
  const file = nodePath.join(area.dir, `${areaSlug(title.replace(/\.md$/i, ''))}.md`);
  if (fs.existsSync(file)) {
    return `There is already a file called ${nodePath.basename(file)} in this topic.`;
  }
  fs.writeFileSync(file, `# ${title.replace(/\.md$/i, '')}\n\n`);
  refreshContents(area.dir, area.scope, area.root);
  return { path: file };
}
