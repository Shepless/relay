import * as fs from 'node:fs';
import * as nodePath from 'node:path';

import { storedPlanOf, type PlanFiles } from './PlanFiles';
import { posix } from './frontMatter';
import { KINDS_FORMAT } from '../shared/sliceKinds';
import { slugOf } from './roadmapParse';
import { read } from './roadmapRead';

// Small edits to the roadmap's text, and how a slice's plan is written. Re-exported from `Roadmap.ts`.

/**
 * Tick (or untick) a slice's line in its milestone roadmap. Only ever called from the user's
 * click (`relay.roadmap.tickSlice`): a run never ticks a slice by itself. Returns whether the
 * file changed, or an error.
 */
export function tickSliceChecklistItem(roadmapFilePath: string, specFile: string, checked: boolean, files?: PlanFiles): { ok: boolean; changed: boolean; error?: string } {
  // (`files`: where the project's plan pages are, when that is Relay's store; without it, the file itself)
  const text = files ? ((): string | undefined => { try { return files.exists(roadmapFilePath) ? files.read(roadmapFilePath) : undefined; } catch { return undefined; } })() : read(roadmapFilePath);
  if (text === undefined) { return { ok: false, changed: false, error: `${roadmapFilePath} not found` }; }
  const want = posix(specFile);
  let found = false;
  let changed = false;
  const lines = text.split(/(\r?\n)/);
  for (let i = 0; i < lines.length; i += 2) {
    const m = /^(\s*[-*]\s+\[)([ xX])(\]\s+`?)([^\s`]+?\.md)(?=[`\s]|$)/.exec(lines[i]);
    if (!m || posix(m[4]) !== want) { continue; }
    found = true;
    const mark = checked ? 'x' : ' ';
    if ((m[2] !== ' ') !== checked) {
      lines[i] = `${m[1]}${mark}${lines[i].slice(m[1].length + 1)}`;
      changed = true;
    }
  }
  if (!found) { return { ok: false, changed: false, error: `${specFile} is not a slice in ${nodePath.basename(roadmapFilePath)}` }; }
  if (changed) {
    try { if (files) { files.write(roadmapFilePath, lines.join('')); } else { fs.writeFileSync(roadmapFilePath, lines.join('')); } } catch (e) { return { ok: false, changed: false, error: e instanceof Error ? e.message : String(e) }; }
  }
  return { ok: true, changed };
}

/** How a slice's plan is written, said to every agent that reads the roadmap, so a plan reads the same whoever wrote it and however it was asked for. */
export const SLICE_PLAN_FORMAT = [
  '## How to write a slice\'s plan',
  '',
  'A slice\'s plan (its spec file) says what to build and where, and has these three sections, which the user reads:',
  '',
  '- `## Outcome`: one sentence, in the user\'s words, on what they will be able to do or see when it is done. Not how it is built.',
  '- `## Acceptance`: the checks that say what done means, written before any code, one per line: `- [ ] A sentence that can be checked (proof: tests | id: short-name)`. "proof" is `tests` (a test covers it), `in the product` (it is seen in the running product) or `by hand`; "id" is a short name that stays the same when the sentence is reworded.',
  '- `## Tasks`: the work in order, three to seven `- [ ] ...` lines; its builder ticks them as it goes.',
  `\n${KINDS_FORMAT}\n`,
  'What you write under .relay/ appears on the user\'s Roadmap by itself. Do not ask them whether to go ahead with a plan: one with its checks written is ready to build. A choice they must make about a slice belongs in that slice\'s plan.',
].join('\n');

/** The same, for a project whose plan is in Relay's store: its pages are written by Relay, and the plan is changed only through the tools. */
export const SLICE_PLAN_FORMAT_IN_STORE = [
  ...SLICE_PLAN_FORMAT.split('\n').slice(0, -1),
  'This project\'s plan is kept in Relay\'s own store. Change it only with the tools: milestone_save for a milestone, slice_save for a slice and its plan, slice_remove and milestone_remove to take one away. The pages under .relay/ (roadmap.md, a milestone\'s roadmap.md, a slice\'s plan) are written by Relay from its store so they can be read: a change made in one of those files is not read, and is written over. What you save appears on the user\'s Roadmap by itself. Do not ask them whether to go ahead with a plan. A choice they must make about a slice belongs in that slice\'s plan.',
].join('\n');

/** How a slice's plan is written, as an agent in this project is told it. */
export function slicePlanFormat(wsRoot: string): string {
  return storedPlanOf(wsRoot) ? SLICE_PLAN_FORMAT_IN_STORE : SLICE_PLAN_FORMAT;
}

/** A milestone's roadmap without the line that lists one slice; undefined when it lists no such slice. */
export function withoutSliceLine(text: string, specFile: string): string | undefined {
  const want = posix(specFile);
  const lines = text.split(/(\r?\n)/);
  let found = false;
  for (let i = lines.length - (lines.length % 2 ? 1 : 2); i >= 0; i -= 2) {
    const m = /^\s*[-*]\s+\[[ xX]\]\s+`?([^\s`]+?\.md)(?=[`\s]|$)/.exec(lines[i]);
    if (m && posix(m[1]) === want) {
      lines.splice(i, 2);
      found = true;
    }
  }
  return found ? lines.join('') : undefined;
}

/** The project's roadmap without one milestone: its heading and everything under it, up to the next milestone. Undefined when it has no such milestone. */
export function withoutMilestone(text: string, id: string): string | undefined {
  const lines = text.split(/\r?\n/);
  const idOf = (line: string) => {
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    return h2 ? (/^(\S+?):\s+(.+)$/.exec(h2[1])?.[1] ?? slugOf(h2[1])) : undefined;
  };
  const start = lines.findIndex((line) => idOf(line) === id);
  if (start < 0) {
    return undefined;
  }
  const next = lines.findIndex((line, index) => index > start && /^##\s/.test(line));
  const kept = [...lines.slice(0, start), ...(next < 0 ? [] : lines.slice(next))];
  return `${kept.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '')}\n`;
}
