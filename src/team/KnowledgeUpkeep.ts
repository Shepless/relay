import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import type { KnowledgeArea } from './Knowledge';
import { codeRefs, withVerified } from './KnowledgeHealth';
import { applyPathRenameInText } from './Librarian';
import type { ModelTiersConfig } from '../shared/settings';
import { parseRoute } from './ModelRouting';
import { homeRoute } from './ModelTiers';

/**
 * Keeping knowledge up to date (design, section 9): which topics need a look, whether a quick check
 * will do or the topic needs researching properly, and the parts that need no AI at all (a renamed
 * path rewritten, the date a topic was confirmed). Nothing here starts an agent; it decides and
 * writes files, and every folder is passed in.
 */

/** Something about a topic that may no longer be true. */
export interface Flag {
  /** What kind: a file it points to is gone or changed, it is past its review date, and so on. */
  kind: string;
  text: string;
  ref?: string;
}

export interface UpkeepPlan {
  topic: string;
  title: string;
  /**
   * quick: confirm or correct the flagged points, on a fast model.
   * deep: research and rewrite the topic properly, on a strong model.
   */
  kind: 'quick' | 'deep';
  /** Why this kind, in plain words. */
  why: string;
  /** The points to check. */
  items: string[];
}

/** A topic's own files that hold its knowledge: not its front page, its loose notes or its list of sources. */
export function topicFiles(area: KnowledgeArea): string[] {
  return area.files.filter((file) => file.path.startsWith(area.dir + nodePath.sep) && /\.(md|markdown)$/i.test(file.path) && !/^(readme|notes|sources)\.md$/i.test(nodePath.basename(file.path))).map((file) => file.path);
}

const read = (file: string) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};

/**
 * Whether a topic needs a quick check or deep research, or nothing. Deep when the topic is new or
 * nearly empty, past its review date, or more of what it points to is flagged than `deepShare`
 * (0.34: over a third). Quick when only a few points are flagged.
 */
export function planFor(area: KnowledgeArea, flags: Flag[], deepShare: number): UpkeepPlan | undefined {
  const files = topicFiles(area);
  const words = files.reduce((sum, file) => sum + read(file).split(/\s+/).filter(Boolean).length, 0);
  const points = new Set(files.flatMap((file) => codeRefs(read(file)))).size;
  const stale = new Set(flags.filter((flag) => flag.ref).map((flag) => flag.ref)).size;
  const plan = (kind: UpkeepPlan['kind'], why: string): UpkeepPlan => ({ topic: area.name, title: area.title, kind, why, items: flags.map((flag) => flag.text) });
  if (words < 60) {
    return plan('deep', 'it is new or nearly empty');
  }
  if (flags.some((flag) => flag.kind === 'age')) {
    return plan('deep', 'it is past its review date');
  }
  if (points > 0 && stale / points > deepShare) {
    return plan('deep', `${stale} of the ${points} files it points to have changed or gone`);
  }
  return flags.length ? plan('quick', `${flags.length} point${flags.length === 1 ? '' : 's'} to confirm`) : undefined;
}

/**
 * Rewrites paths that a job renamed, in every topic file that cites them. No AI: the old path is
 * replaced by the new one where it stands as a whole path. Returns the files it changed.
 */
export function fixRenames(areas: KnowledgeArea[], renames: { from: string; to: string }[]): string[] {
  const changed: string[] = [];
  for (const area of areas) {
    for (const file of area.files.filter((candidate) => candidate.path.startsWith(area.dir + nodePath.sep) && /\.(md|markdown)$/i.test(candidate.path))) {
      const before = read(file.path);
      const after = renames.reduce((text, rename) => applyPathRenameInText(text, rename.from, rename.to), before);
      if (after !== before) {
        fs.writeFileSync(file.path, after);
        changed.push(file.path);
      }
    }
  }
  return changed;
}

/** Marks a topic's files as confirmed correct on a date. Relay writes the date; an agent never does. */
export function stampVerified(area: KnowledgeArea, date: string): number {
  let stamped = 0;
  for (const file of topicFiles(area)) {
    const before = read(file);
    const after = withVerified(before, date);
    if (before && after !== before) {
      fs.writeFileSync(file, after);
      stamped++;
    }
  }
  return stamped;
}

/** What the agent is asked to do. It ends with one line Relay reads, so nothing has to be guessed from its prose. */
export function upkeepTask(plan: UpkeepPlan, dir: string, changedFiles: string[]): { title: string; spec: string } {
  const where = `${dir.replace(/\\/g, '/')}/`;
  const rules = [
    `Edit only files under ${where}. Do not change any other file: anything else you change is put back.`,
    'Do not write dates or "verified" lines: Relay records when a topic was confirmed.',
    'End your reply with exactly one of these lines:',
    '  RESULT: still true      (you checked, and nothing needed changing)',
    '  RESULT: updated         (you corrected the topic)',
    plan.kind === 'quick' ? '  RESULT: needs deep research   (this is more than a quick check can settle; say why in one line above it)' : '',
  ].filter(Boolean);
  if (plan.kind === 'quick') {
    return {
      title: `Knowledge: quick check of ${plan.title}`,
      spec: [
        `Quick check of the knowledge topic "${plan.title}" in ${where}. Confirm or correct the points below, and nothing else. Read only what you need: this should take a few minutes.`,
        `Points to check:\n${plan.items.map((item) => `- ${item}`).join('\n')}`,
        changedFiles.length ? `Files that changed:\n${changedFiles.slice(0, 40).map((file) => `- ${file}`).join('\n')}` : '',
        rules.join('\n'),
      ]
        .filter(Boolean)
        .join('\n\n'),
    };
  }
  return {
    title: `Knowledge: deep research of ${plan.title}`,
    spec: [
      `Research and bring fully up to date the knowledge topic "${plan.title}" in ${where}, because ${plan.why}.`,
      'Read the code and files the topic covers, and rewrite the topic so that an agent new to this project could rely on it: how the part works, its rules, and its pitfalls. Keep it short and exact; cite the files you describe by their paths. Remove what is no longer true.',
      plan.items.length ? `Known problems:\n${plan.items.map((item) => `- ${item}`).join('\n')}` : '',
      rules.join('\n'),
    ]
      .filter(Boolean)
      .join('\n\n'),
  };
}

/** The line an upkeep agent ends its reply with, read back. */
export function resultOf(reply: string): 'still_true' | 'updated' | 'needs_deep' | undefined {
  const line = [...reply.matchAll(/^\s*RESULT:\s*(.+?)\s*$/gim)].at(-1)?.[1].toLowerCase();
  return !line ? undefined : line.startsWith('still true') ? 'still_true' : line.startsWith('updated') ? 'updated' : line.startsWith('needs deep') ? 'needs_deep' : undefined;
}

/** What a quick check or deep research runs on: an AI tool, a model, and how hard it thinks. */
export interface UpkeepRunsOn {
  runner: string;
  model?: string;
  effort?: string;
}

/** `Tool/model@effort`, as the settings write it; `model@effort` is on the given tool. */
export function parseRunsOn(text: string, ownRunner: string, runners: string[]): UpkeepRunsOn | undefined {
  const [route, effort] = text.trim().split('@');
  if (!route) {
    return undefined;
  }
  const parsed = parseRoute(route.trim(), ownRunner, runners);
  return { runner: parsed.runner, model: parsed.model, effort: effort?.trim() || undefined };
}

/**
 * What the two kinds run on: the setting when one is given (`Tool/model@effort`), else the tiers. A quick check on
 * the Fast tier's home route at the Fast tier's effort; deep research on the Deep tier's home route at the Deep
 * tier's effort. Nothing for a kind when neither names an AI tool that is set up.
 */
export function upkeepRunsOnTiers(tiers: ModelTiersConfig | undefined, runners: string[], set: { quick: string; deep: string }): { quick?: UpkeepRunsOn; deep?: UpkeepRunsOn } {
  const on = (tier: 'fast' | 'deep', text: string): UpkeepRunsOn | undefined => {
    const home = tiers ? homeRoute(tiers, tier, runners) : undefined;
    const own = parseRunsOn(text, home?.runner ?? runners[0] ?? '', runners);
    if (own) {
      return own;
    }
    return home && tiers ? { runner: home.runner, model: home.model, effort: tiers.effort[tier] } : undefined;
  };
  return { quick: on('fast', set.quick), deep: on('deep', set.deep) };
}
