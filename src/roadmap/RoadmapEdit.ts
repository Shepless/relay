import * as path from 'node:path';
import { planFiles } from './PlanFiles';
import { outsideRelayReason, parseMilestoneRoadmap, parseSliceSpec, slicePlanFormat, type WorkspaceRoadmap } from './Roadmap';
import { recordPath, recordsRoot } from '../runtime/records';
import { SIDE_REQUESTS } from '../shared/contracts/slices';
import { kindGaps, type SliceKind } from '../shared/sliceKinds';

/**
 * Changes to the roadmap's own files, made as text: a milestone added to or changed in `.relay/roadmap.md`,
 * a slice's line added to, changed in or moved within its milestone's list, and a slice's plan written.
 * Each takes the file's text and gives the new text, or says why not; the two at the end write the files.
 * Every caller (a screen, an agent's tool) changes the roadmap through these, so it is changed one way.
 */

export type MilestoneStatusWord = 'active' | 'scoped' | 'horizon' | 'shipped';
export interface MilestoneEdit {
  title?: string;
  purpose?: string;
  status?: MilestoneStatusWord;
  /** The milestone it comes after, by id; 'first' to lead the roadmap. Left out: where it is (a new one goes last). */
  after?: string;
}
export interface SliceEdit {
  title?: string;
  depends?: string[];
  lanes?: string[];
  /** The slice it comes after, by its file; 'first' to lead the list. Left out: where it is (a new one goes last). */
  after?: string;
}
export type Edited<T = object> = ({ text: string } & T) | { problem: string };

const posix = (file: string) => file.replace(/\\/g, '/').replace(/^\.\//, '');
// (the same rule the roadmap is read by: a heading without "id:" is known by this)
const slugOf = (text: string) => text.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-|-$/g, '');
const fileSlug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50).replace(/-$/, '');
const tidy = (lines: string[]) => `${lines.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '')}\n`;
const idOfHeading = (line: string): string | undefined => {
  const h2 = /^##\s+(.+?)\s*$/.exec(line);
  return h2 ? (/^(\S+?):\s+(.+)$/.exec(h2[1])?.[1] ?? slugOf(h2[1])) : undefined;
};
const STATUS_LINE = /^\s*[-*]\s+(?:\*\*|__)?status(?:\*\*|__)?\s*:/i;
const PURPOSE_LINE = /^\s*[-*]\s+(?:\*\*|__)?(?:purpose|goal|summary)(?:\*\*|__)?\s*:/i;
const SLICE_LINE = /^\s*[-*]\s+\[([ xX])\]\s+`?([^\s`]+?\.md)(?=[`\s]|$)/;

/**
 * The project's roadmap with one milestone added (no `id`) or changed. A new one is named after the others
 * ("M5" after "M4"), or from its title.
 */
export function withMilestone(text: string | undefined, id: string | undefined, edit: MilestoneEdit, projectTitle = 'Project'): Edited<{ id: string; added: boolean }> {
  const lines = (text ?? `# ${projectTitle} roadmap\n`).replace(/\r\n/g, '\n').split('\n');
  const first = lines.findIndex((line) => /^##\s/.test(line));
  const head = first < 0 ? lines : lines.slice(0, first);
  const sections: { id: string; lines: string[] }[] = [];
  for (const line of first < 0 ? [] : lines.slice(first)) {
    const heading = /^##\s/.test(line) ? idOfHeading(line) : undefined;
    if (heading !== undefined) {
      sections.push({ id: heading, lines: [line] });
    } else {
      sections.at(-1)?.lines.push(line);
    }
  }
  const title = edit.title?.trim().replace(/\s+/g, ' ');
  const purpose = edit.purpose?.trim().replace(/\s+/g, ' ');
  let section = id === undefined ? undefined : sections.find((candidate) => candidate.id === id);
  if (id !== undefined && !section) {
    return { problem: `there is no milestone "${id}". Milestones: ${sections.map((candidate) => candidate.id).join(', ') || 'none'}` };
  }
  const added = !section;
  if (!section) {
    if (!title) {
      return { problem: 'a new milestone needs a title' };
    }
    const numbered = sections.map((candidate) => /^M(\d+)$/i.exec(candidate.id)).filter((match): match is RegExpExecArray => !!match);
    let made = numbered.length ? `M${Math.max(...numbered.map((match) => Number(match[1]))) + 1}` : sections.length ? slugOf(title) : 'M1';
    for (let n = 2; sections.some((candidate) => candidate.id === made); n++) {
      made = `${slugOf(title)}-${n}`;
    }
    section = { id: made, lines: [`## ${made}: ${title}`, '', `- Status: ${edit.status ?? 'scoped'}`, ...(purpose ? [`- Purpose: ${purpose}`] : []), ''] };
    sections.push(section);
  } else {
    if (title) {
      section.lines[0] = `## ${section.id}: ${title}`;
    }
    if (edit.status) {
      const at = section.lines.findIndex((line) => STATUS_LINE.test(line));
      if (at >= 0) {
        section.lines[at] = `- Status: ${edit.status}`;
      } else {
        section.lines.splice(1, 0, '', `- Status: ${edit.status}`);
      }
    }
    if (purpose) {
      const at = section.lines.findIndex((line) => PURPOSE_LINE.test(line));
      const status = section.lines.findIndex((line) => STATUS_LINE.test(line));
      if (at >= 0) {
        section.lines[at] = `- Purpose: ${purpose}`;
      } else if (status >= 0) {
        section.lines.splice(status + 1, 0, `- Purpose: ${purpose}`);
      } else {
        section.lines.splice(1, 0, '', `- Purpose: ${purpose}`);
      }
    }
  }
  if (edit.after !== undefined) {
    const moved = section;
    const rest = sections.filter((candidate) => candidate !== moved);
    const at = edit.after === 'first' ? 0 : rest.findIndex((candidate) => candidate.id === edit.after) + 1;
    if (edit.after !== 'first' && at === 0) {
      return { problem: edit.after === moved.id ? 'a milestone cannot come after itself' : `there is no milestone "${edit.after}" to put it after` };
    }
    rest.splice(at, 0, moved);
    sections.splice(0, sections.length, ...rest);
  }
  return { text: tidy([...head, '', ...sections.flatMap((candidate) => [...candidate.lines, ''])]), id: section.id, added };
}

/** A milestone's own list, as it starts: no slices yet. */
export function newMilestoneList(id: string, title: string): string {
  return `# ${id}: ${title}\n\n## Slices\n\n`;
}

/** The file a new slice's plan is written to: numbered after the others when they are numbered ("12-dark-theme.md"). */
export function newSliceFile(listText: string, title: string): string {
  const files = parseMilestoneRoadmap(listText, 'roadmap.md').slices.map((slice) => slice.specFile);
  const numbered = files.map((file) => /^(\d+)-/.exec(file)).filter((match): match is RegExpExecArray => !!match);
  const slug = fileSlug(title) || 'slice';
  const base = numbered.length || !files.length ? `${String((numbered.length ? Math.max(...numbered.map((match) => Number(match[1]))) : 0) + 1).padStart(Math.max(2, ...numbered.map((match) => match[1].length)), '0')}-${slug}` : slug;
  let made = `${base}.md`;
  for (let n = 2; files.includes(made); n++) {
    made = `${base}-${n}.md`;
  }
  return made;
}

/**
 * A milestone's list with one slice's line added (a file it does not list yet) or changed: its title, what it
 * needs first, the files it changes, and its place. Whether it is ticked is kept.
 */
export function withSliceLine(text: string, specFile: string, edit: SliceEdit): Edited<{ added: boolean }> {
  const file = posix(specFile);
  const parsed = parseMilestoneRoadmap(text, 'roadmap.md');
  const existing = parsed.slices.find((slice) => slice.specFile === file);
  const title = (edit.title ?? existing?.title)?.trim().replace(/\s+/g, ' ');
  if (!title) {
    return { problem: 'a new slice needs a title' };
  }
  const known = (name: string) => parsed.slices.find((slice) => slice.specFile !== file && (slice.specFile === posix(name) || slice.specFile.split('/').pop() === posix(name).split('/').pop()));
  const depends = (edit.depends ?? existing?.depends ?? []).map(posix);
  const unknown = depends.filter((name) => !known(name));
  if (unknown.length) {
    return { problem: `it cannot need ${unknown.join(', ')}: ${unknown.length === 1 ? 'that is' : 'those are'} not in this milestone's list. Slices here: ${parsed.slices.map((slice) => slice.specFile).join(', ') || 'none'}` };
  }
  const lanes = edit.lanes ?? existing?.lanes ?? [];
  const parts = [...(depends.length ? [`depends: ${depends.map((name) => known(name)?.specFile ?? name).join(', ')}`] : []), ...(lanes.length ? [`lanes: ${lanes.join(', ')}`] : [])];
  const made = `- [${existing?.checked ? 'x' : ' '}] \`${file}\` ${title}${parts.length ? ` (${parts.join(' | ')})` : ''}`;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const fileAt = (line: string) => ((match) => (match ? posix(match[2]) : undefined))(SLICE_LINE.exec(line));
  const own = lines.findIndex((line) => fileAt(line) === file);
  if (own >= 0 && edit.after === undefined) {
    lines[own] = made;
    return { text: tidy(lines), added: false };
  }
  if (own >= 0) {
    lines.splice(own, 1);
  }
  const sliceLines = lines.map((line, index) => (fileAt(line) ? index : -1)).filter((index) => index >= 0);
  let at: number;
  if (edit.after === 'first' && sliceLines.length) {
    at = sliceLines[0];
  } else if (edit.after !== undefined && edit.after !== 'first') {
    const target = known(edit.after)?.specFile;
    const found = target ? lines.findIndex((line) => fileAt(line) === target) : -1;
    if (found < 0) {
      return { problem: posix(edit.after) === file ? 'a slice cannot come after itself' : `there is no slice ${edit.after} in this milestone's list to put it after` };
    }
    at = found + 1;
  } else if (sliceLines.length) {
    at = (sliceLines.at(-1) as number) + 1;
  } else {
    // (no slices yet: under "Slices" when the list has that heading, else at its end)
    const heading = lines.findIndex((line) => /^#{2,}\s+slices\b/i.test(line));
    if (heading >= 0) {
      lines.splice(heading + 1, 0, '', made);
      return { text: tidy(lines), added: own < 0 };
    }
    lines.push('', made);
    return { text: tidy(lines), added: own < 0 };
  }
  lines.splice(at, 0, made);
  return { text: tidy(lines), added: own < 0 };
}

const FRONT = /^﻿?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;

/** A plan's text with these front-matter keys set (a key already there is replaced); front matter is made when there is none. */
export function withFront(text: string, keys: Record<string, string>): string {
  const entries = Object.entries(keys);
  if (!entries.length) {
    return text;
  }
  const lines = (FRONT.exec(text)?.[0] ?? '---\n---\n').replace(/\r\n/g, '\n').split('\n');
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
  const kept = lines.slice(1, end).filter((line) => !entries.some(([key]) => new RegExp(`^${key}\\s*:`).test(line)));
  return `---\n${[...kept, ...entries.map(([key, value]) => `${key}: ${value}`)].join('\n')}\n---\n${text.replace(FRONT, '')}`;
}

/**
 * A slice's plan file with its plan replaced by `plan` (markdown). What Relay keeps at its top, such as that
 * it was agreed, stays: a plan changed after it was agreed then reads as changed, and is agreed again.
 * Refused when the plan does not say what it is for, what done means and the work in order.
 */
export function withPlan(existing: string | undefined, title: string, plan: string, meta?: Record<string, string>, kind?: SliceKind, keys: Record<string, string> = {}): Edited {
  // (a new plan may carry front matter Relay writes: what it follows or reverts, stage 5)
  const given = Object.entries(meta ?? {}).filter(([, value]) => value);
  const front = existing ? (FRONT.exec(existing)?.[0] ?? '') : given.length ? `---\n${given.map(([key, value]) => `${key}: ${value}`).join('\n')}\n---\n` : '';
  const body = plan.replace(/\r\n/g, '\n').replace(FRONT, '').trim();
  const text = withFront(`${front}${/^#\s+\S/m.test(body) ? '' : `# ${title}\n\n`}${body}\n`, { ...(kind ? { kind } : {}), ...keys });
  const spec = parseSliceSpec(text, 'plan.md');
  const missing = [...(spec.outcome ? [] : ['"## Outcome" with one sentence on what the user will be able to do or see']), ...(spec.acceptance.length ? [] : ['"## Acceptance" with at least one "- [ ] ..." check']), ...(spec.tasks.length ? [] : ['"## Tasks" with the work as "- [ ] ..." lines'])];
  if (missing.length) {
    return { problem: `the plan needs ${missing.join(', and ')}` };
  }
  const gaps = kindGaps(spec.kind, spec);
  if (gaps.length) {
    return { problem: `a ${spec.kind} needs ${gaps.join(', and ')}` };
  }
  if (spec.errors.length) {
    return { problem: `the plan cannot be read: ${spec.errors.join('; ')}` };
  }
  return { text };
}

type Saved<T> = ({ touched: string[] } & T) | { problem: string };

/**
 * Writes a milestone added to the project's roadmap, or changed in it. A new one gets its own empty list, so
 * slices can be added to it. `touched` is what was written, as paths from the project's top folder.
 */
/**
 * Side Requests, made if the project has none yet: first on the roadmap, so it stays at the top whatever is planned
 * after it. A request in a chat that belongs to no planned milestone goes there.
 */
export function ensureSideRequests(root: string): Saved<{ added: boolean }> {
  const file = path.join(recordsRoot(root), 'roadmap.md');
  // (the project's plan pages: its files, or Relay's store when its plan was moved there)
  const files = planFiles(root);
  try {
    const text = files.exists(file) ? files.read(file).replace(/\r\n/g, '\n') : `# ${path.basename(root)} roadmap\n`;
    if (text.split('\n').some((line) => idOfHeading(line) === SIDE_REQUESTS.id)) {
      return { touched: [], added: false };
    }
    const lines = text.split('\n');
    const first = lines.findIndex((line) => /^##\s/.test(line));
    const section = [`## ${SIDE_REQUESTS.id}: ${SIDE_REQUESTS.title}`, '', '- Status: active', '- Purpose: Changes asked for in a chat that belong to no planned milestone.', ''];
    lines.splice(first < 0 ? lines.length : first, 0, ...(first < 0 ? ['', ...section] : section));
    files.write(file, tidy(lines));
    const list = `.relay/milestones/${SIDE_REQUESTS.id}/roadmap.md`;
    if (!files.exists(recordPath(root, list))) {
      files.write(recordPath(root, list), newMilestoneList(SIDE_REQUESTS.id, SIDE_REQUESTS.title));
    }
    return { touched: ['.relay/roadmap.md', list], added: true };
  } catch {
    return { problem: 'Side Requests could not be added to the roadmap' };
  }
}

export function saveMilestoneFiles(root: string, input: MilestoneEdit & { id?: string }): Saved<{ id: string; added: boolean }> {
  const file = path.join(recordsRoot(root), 'roadmap.md');
  const files = planFiles(root);
  let made: ReturnType<typeof withMilestone>;
  try {
    made = withMilestone(files.exists(file) ? files.read(file) : undefined, input.id, input, path.basename(root));
  } catch {
    return { problem: 'the roadmap could not be read' };
  }
  if ('problem' in made) {
    return made;
  }
  const touched = ['.relay/roadmap.md'];
  try {
    files.write(file, made.text);
    const list = `.relay/milestones/${made.id}/roadmap.md`;
    // (a list that is already there, in the records, is never written over by an empty one)
    if (made.added && /^[\w.-]+$/.test(made.id) && !files.exists(recordPath(root, list))) {
      files.write(recordPath(root, list), newMilestoneList(made.id, input.title ?? made.id));
      touched.push(list);
    }
  } catch {
    return { problem: 'the roadmap\'s files could not be changed' };
  }
  return { touched, id: made.id, added: made.added };
}

export interface SliceSave extends SliceEdit {
  milestone: string;
  /** The slice to change, by its plan's path or its file's name. Left out: a new one. */
  slice?: string;
  plan?: string;
  /** What it is; kept in the plan's front matter. Needed by the tool for a new slice, left out it stays as it was. */
  kind?: SliceKind;
  /** Front matter for a new slice's plan, written by Relay (`follows`, `reverts`, `restore-data`): never an agent's. */
  meta?: Record<string, string>;
  /** The decision and the investigation it came from ("M13/d2", "M13/i1"), kept in its front matter; settable while it is built. */
  from_decision?: string;
  from_investigation?: string;
}

/**
 * Writes a slice added to a milestone, or changed in it: its line in the milestone's list, and its plan when
 * one is given. `stateOf` says where a slice that was started is: a plan is not changed under one that is being
 * worked on, nor on one that is done.
 */
export function saveSliceFiles(root: string, roadmap: WorkspaceRoadmap, input: SliceSave, stateOf: (specPath: string) => string | undefined): Saved<{ specPath: string; added: boolean; title: string }> {
  const milestone = roadmap.milestones.find((candidate) => candidate.id === input.milestone);
  if (!milestone) {
    return { problem: `there is no milestone "${input.milestone}". Milestones: ${roadmap.milestones.map((candidate) => candidate.id).join(', ') || 'none'}` };
  }
  const listPath = milestone.roadmapPath ?? `.relay/milestones/${milestone.id}/roadmap.md`;
  const wanted = input.slice === undefined ? undefined : posix(input.slice);
  const existing = wanted ? milestone.slices.find((slice) => slice.specPath === wanted || slice.specFile === wanted || path.posix.basename(slice.specFile) === path.posix.basename(wanted)) : undefined;
  if (wanted && !existing) {
    return { problem: `there is no slice ${wanted} in ${milestone.id}. Its slices: ${milestone.slices.map((slice) => slice.specFile).join(', ') || 'none'}. To add a new one, leave "slice" out.` };
  }
  if (!existing && (!input.title || !input.plan)) {
    return { problem: 'a new slice needs a title and its plan' };
  }
  const files = planFiles(root);
  let listText: string;
  try {
    listText = files.exists(recordPath(root, listPath)) ? files.read(recordPath(root, listPath)) : newMilestoneList(milestone.id, milestone.title);
  } catch {
    return { problem: 'the milestone\'s list could not be read' };
  }
  const specFile = existing?.specFile ?? newSliceFile(listText, input.title as string);
  const specPath = existing?.specPath ?? path.posix.join(path.posix.dirname(listPath), specFile);
  const specAbs = recordPath(root, specPath);
  const outside = outsideRelayReason(root, specAbs);
  if (outside) {
    return { problem: `${specPath} ${outside}` };
  }
  const state = stateOf(specPath);
  if ((input.plan || input.kind) && state && state !== 'failed') {
    return { problem: state === 'done' ? 'this slice is done, so its plan stays as what was built. Add a new slice for more work.' : 'this slice is being worked on, so its plan cannot be changed under its builder. Its title, its place and what it needs can be.' };
  }
  const title = input.title ?? existing?.title ?? specFile;
  const links: Record<string, string> = { ...(input.from_decision ? { 'from-decision': input.from_decision } : {}), ...(input.from_investigation ? { 'from-investigation': input.from_investigation } : {}) };
  const line = withSliceLine(listText, specFile, { title: input.title, depends: input.depends, lanes: input.lanes, after: input.after });
  if ('problem' in line) {
    return line;
  }
  let planText: string | undefined;
  if (input.plan) {
    let before: string | undefined;
    try {
      before = files.exists(specAbs) ? files.read(specAbs) : undefined;
    } catch {
      return { problem: 'its plan could not be read' };
    }
    const plan = withPlan(before, title, input.plan, before ? undefined : input.meta, input.kind, links);
    if ('problem' in plan) {
      return { problem: `${plan.problem}.\n\n${slicePlanFormat(root)}` };
    }
    planText = plan.text;
  }
  // (its kind, or what it came from, without a new plan: written into the plan as it is)
  let kindText: string | undefined;
  if ((input.kind || Object.keys(links).length) && planText === undefined && existing) {
    let before: string;
    try {
      before = files.read(specAbs);
    } catch {
      return { problem: 'its plan could not be read' };
    }
    const gaps = input.kind ? kindGaps(input.kind, parseSliceSpec(before, 'plan.md')) : [];
    if (gaps.length) {
      return { problem: `a ${input.kind} needs ${gaps.join(', and ')}: change its plan with its kind` };
    }
    kindText = withFront(before, { ...(input.kind ? { kind: input.kind } : {}), ...links });
  }
  try {
    files.write(recordPath(root, listPath), line.text);
    if (kindText !== undefined) {
      files.write(specAbs, kindText);
    }
    if (planText !== undefined) {
      files.write(specAbs, planText);
    }
  } catch {
    return { problem: 'the slice\'s files could not be changed' };
  }
  return { touched: [listPath, ...(planText !== undefined || kindText !== undefined ? [specPath] : [])], specPath, added: line.added, title };
}
