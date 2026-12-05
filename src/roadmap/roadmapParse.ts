import * as nodePath from 'node:path';
import type { MilestoneRoadmap, MilestoneStatus, ProjectMilestone, ProjectRoadmap, SliceEntry } from './roadmapTypes';
import { parseFrontMatter, posix } from './frontMatter';

/** What a roadmap may say for a milestone's status, and what it means. */
export const STATUS_WORDS: Record<string, MilestoneStatus> = {
  shipped: 'shipped', done: 'shipped', complete: 'shipped', completed: 'shipped',
  active: 'active', now: 'active', current: 'active', 'in progress': 'active', building: 'active',
  scoped: 'scoped', next: 'scoped', planned: 'scoped', 'up next': 'scoped',
  horizon: 'horizon', later: 'horizon', someday: 'horizon', future: 'horizon',
};

export const unescapeGlob = (g: string) => g.replace(/\\([*?[\]])/g, '$1');
export const slugOf = (s: string) => s.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-|-$/g, '');

// ---- Level 1 ---------------------------------------------------------------

/** `.relay/roadmap.md`: its milestones in order. */
export function parseProjectRoadmap(text: string, filePath: string): ProjectRoadmap {
  const { meta, body, errors } = parseFrontMatter(text);
  const offset = text.slice(0, text.length - body.length).split(/\r?\n/).length - 1;
  const milestones: ProjectMilestone[] = [];
  let title = meta.title ?? '';
  let current: ProjectMilestone | undefined;
  let inSummary = false;
  body.split(/\r?\n/).forEach((raw, i) => {
    const line = offset + i + 1;
    const h1 = /^#\s+(.+?)\s*$/.exec(raw);
    if (h1) { title ||= h1[1]; return; }
    const h2 = /^##\s+(.+?)\s*$/.exec(raw);
    if (h2) {
      const m = /^(\S+?):\s+(.+)$/.exec(h2[1]);
      const id = m ? m[1] : slugOf(h2[1]);
      if (!id) { errors.push(`line ${line}: a milestone heading without a name`); current = undefined; return; }
      if (milestones.some(x => x.id === id)) { errors.push(`line ${line}: milestone "${id}" appears twice`); }
      current = { id, title: (m ? m[2] : h2[1]).trim(), meta: {}, summary: [], line };
      milestones.push(current);
      inSummary = false;
      return;
    }
    if (/^#{3,}\s/.test(raw)) { return; }
    const bullet = /^\s*[-*]\s+(.*)$/.exec(raw);
    if (!bullet || !current) { return; }
    // `- key: value` metadata comes first; the first other bullet starts the summary
    // An agent may write "- **Status:** Active" or "- Purpose: ...": read as meant, wherever it sits
    const plain = bullet[1].replace(/\*\*|__/g, '').trim();
    const said = /^(status|sub-roadmap|purpose|goal|summary)\s*:\s*(.*)$/i.exec(plain);
    if (said && /^(purpose|goal|summary)$/i.test(said[1])) { if (said[2].trim()) { current.summary.push(said[2].trim()); } return; }
    const kv = said ? [said[0], said[1].toLowerCase(), said[2]] : inSummary ? undefined : /^([a-z][a-z0-9-]*):\s*(.*)$/.exec(bullet[1]);
    if (!kv) { inSummary = true; current.summary.push(bullet[1].trim()); return; }
    const key = kv[1];
    const value = kv[2].trim();
    current.meta[key] = value;
    if (key === 'status') {
      const status = STATUS_WORDS[value.toLowerCase().replace(/[.`]/g, '').trim()];
      if (status) { current.status = status; } else { errors.push(`line ${line}: unknown status "${value}" (shipped, active, scoped or horizon)`); }
    } else if (key === 'sub-roadmap') {
      current.subRoadmap = posix(value.replace(/^`|`$/g, ''));
    }
  });
  return { file: filePath, title, updated: meta.updated, milestones, errors };
}

// ---- Level 2 ---------------------------------------------------------------

export const SLICE_LINE = /^\s*[-*]\s+\[([ xX])\]\s+(.*)$/;

/** A milestone's `roadmap.md`: its slices in build order. */
export function parseMilestoneRoadmap(text: string, filePath: string): MilestoneRoadmap {
  const { meta, body, errors } = parseFrontMatter(text);
  const offset = text.slice(0, text.length - body.length).split(/\r?\n/).length - 1;
  let title = meta.title ?? '';
  const slices: SliceEntry[] = [];
  body.split(/\r?\n/).forEach((raw, i) => {
    const line = offset + i + 1;
    const h1 = /^#\s+(.+?)\s*$/.exec(raw);
    if (h1) { title ||= h1[1]; return; }
    const m = SLICE_LINE.exec(raw);
    if (!m) { return; }
    let rest = m[2].trim();
    const spec = /^`?([^\s`]+?\.md)`?(?=\s|$)/.exec(rest);
    if (!spec) { errors.push(`line ${line}: a slice line must start with its spec file (\`name.md\`)`); return; }
    rest = rest.slice(spec[0].length).trim().replace(/^(?:—|–|-{1,2})\s*/, '');
    const depends: string[] = [];
    const lanes: string[] = [];
    // "(depends: a | lanes: b)" as documented. An agent may leave the brackets off, or write each in its own
    // group ("(lanes: b) depends: a"): every such group at the end of the line is read, the last one first
    for (;;) {
      const tail = /\s*\(([^()]*)\)\s*$/.exec(rest) ?? /(?:^|\s+)(?:[—–|,;-]\s*)?((?:depends|lanes)\s*:[^()]*)$/.exec(rest);
      if (!tail || !/\b(?:depends|lanes)\s*:/.test(tail[1])) { break; }
      rest = rest.slice(0, tail.index).trim();
      for (const part of tail[1].split('|')) {
        const kv = /^\s*([a-z-]+)\s*:\s*(.*?)\s*$/.exec(part);
        if (!kv) { if (part.trim()) { errors.push(`line ${line}: "${part.trim()}" is not "key: values"`); } continue; }
        const values = kv[2].split(',').map(v => v.trim().replace(/^`|`$/g, '')).filter(v => v && v.toLowerCase() !== 'none');
        if (kv[1] === 'depends') { depends.push(...values.map(posix)); } else if (kv[1] === 'lanes') { lanes.push(...values.map(unescapeGlob)); } else { errors.push(`line ${line}: unknown key "${kv[1]}" (depends or lanes)`); }
      }
    }
    const specFile = posix(spec[1]);
    if (slices.some(s => s.specFile === specFile)) { errors.push(`line ${line}: ${specFile} is listed twice`); }
    slices.push({ specFile, title: rest || nodePath.posix.basename(specFile, '.md'), checked: m[1] !== ' ', depends, lanes, line });
  });
  let plannedSlices: number | undefined;
  if (meta['planned-slices'] !== undefined) {
    const n = Number(meta['planned-slices']);
    if (Number.isInteger(n) && n >= 0) { plannedSlices = n; } else { errors.push(`planned-slices: "${meta['planned-slices']}" is not a whole number`); }
  }
  const expandedDelta = plannedSlices ? slices.length - plannedSlices : undefined;
  return { file: filePath, title, milestone: meta.milestone, plannedSlices, slices, expandedDelta, errors };
}
