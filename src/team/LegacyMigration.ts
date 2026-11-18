import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';

import type { ReviewInbox, ReviewItem } from './ReviewInbox';
import { agentFileText, parseList, readRaw, unquote } from './AgentDefinitions';
import { areaSlug, createArea, refreshContents } from './Knowledge';
import { effortAtLeast } from './ModelRouting';
import { parseWorkflow } from '../workflows/WorkflowDefinitions';
import { invalidateAgentConfigs } from '../config/AgentConfig';
import { relayDir } from '../utils/RelayHome';
import { log } from '../utils/Logger';

/**
 * Upgrading a project's `.relay/` from folder specialists (one agent per subject) to
 * Knowledge Packs: each specialist folds into a pack, Lead's hand-offs drop the retired
 * names, and workflows move to the universal roles and the review loop. Every change is a
 * Review Inbox card (`upgrade`) the user previews, applies or drops; nothing is written here
 * until then.
 */

/** The built-in roles: never folded, and what retired specialists map to. */
export const UNIVERSAL_ROLES = new Set(['Lead', 'Architect', 'UIDesigner', 'Coder', 'Reviewer', 'Tester', 'Researcher', 'Writer', 'Security']);

export interface LegacySpecialist {
  name: string;
  file: string;
  effort?: string;
  knowledge: string[];
}

export interface LegacyProjectStatus {
  root: string;
  specialists: LegacySpecialist[];
  leadNeedsUpdate: boolean;
  /** Workflow files (absolute paths) that use retired agents or a separate Review stage. */
  legacyWorkflows: string[];
  summaryText: string;
}

type UpgradePayload =
  | { type: 'fold'; root: string; name: string; file: string; packs: string[]; body?: string; minEffort?: string; security: boolean }
  | { type: 'lead'; root: string; file: string; text: string }
  | { type: 'workflow'; root: string; file: string; text: string };

const EFFORT_FLOOR = /^(medium|high|xhigh|max)$/i;
const SENSITIVE = /security|risk|deploy|auth/i;
const LEAD_NOTE = 'Domain specialists of this project were folded into Knowledge Packs in `.relay/knowledge/`';
const today = () => new Date().toISOString().slice(0, 10);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function readText(path: string): string | undefined {
  try { return fs.readFileSync(path, 'utf8'); } catch { return undefined; }
}

function mdFiles(dir: string, suffix: string): string[] {
  try { return fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith(suffix)).sort().map(f => nodePath.join(dir, f)); } catch { return []; }
}

/** Every project agent file: name, whether it extends another, and its fields. */
function projectAgents(root: string): Array<{ name: string; file: string; extends: boolean; meta: Record<string, string>; body: string }> {
  return mdFiles(nodePath.join(root, '.relay', 'agents'), '.agent.md').flatMap(file => {
    const raw = readRaw(readText(file) ?? '', file);
    if (typeof raw === 'string') { return []; }
    const name = unquote(raw.meta.name ?? '') || nodePath.basename(file).replace(/\.agent\.md$/i, '');
    return [{ name, file, extends: !!unquote(raw.meta.extends ?? ''), meta: raw.meta, body: raw.instructions }];
  });
}

/** Agents in the shared folder (the user's own: never retired). */
function sharedAgentNames(): Set<string> {
  return new Set(mdFiles(nodePath.join(relayDir(), 'agents'), '.agent.md').map(f => {
    const raw = readRaw(readText(f) ?? '', f);
    return (typeof raw !== 'string' && unquote(raw.meta.name ?? '')) || nodePath.basename(f).replace(/\.agent\.md$/i, '');
  }));
}

/** The universal role a retired specialist's workflow stage goes to. */
function roleFor(agent: string): string {
  if (/quant|research|analyst/i.test(agent)) { return 'Researcher'; }
  if (/test|qa\b/i.test(agent)) { return 'Tester'; }
  if (/architect/i.test(agent)) { return 'Architect'; }
  return 'Coder';
}

interface WfStage { name: string; fields: Array<[string, string]>; body: string }
interface WfDoc { front: string; preamble: string; stages: WfStage[] }

const FRONT = /^﻿?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
const FIELD = /^(agent|gate|on-fail|max-rounds|loop|critic|check)\s*:\s*(.*)$/i;

/** A workflow file split into its stages (fields kept in order, text after them). */
function splitWorkflow(text: string): WfDoc {
  const front = FRONT.exec(text)?.[0] ?? '';
  const rest = text.slice(front.length).replace(/\r\n/g, '\n');
  const [preamble, ...blocks] = rest.split(/^##\s+/m);
  return {
    front, preamble,
    stages: blocks.map(block => {
      const [head, ...lines] = block.split('\n');
      const fields: Array<[string, string]> = [];
      let i = 0;
      for (; i < lines.length; i++) {
        const kv = FIELD.exec(lines[i].trim());
        if (kv) { fields.push([kv[1].toLowerCase(), kv[2].trim()]); continue; }
        if (!lines[i].trim()) { continue; }
        break;
      }
      return { name: head.trim(), fields, body: lines.slice(i).join('\n').trim() };
    }),
  };
}

function joinWorkflow(doc: WfDoc): string {
  const stages = doc.stages.map(s => [`## ${s.name}`, ...s.fields.map(([k, v]) => `${k}: ${v}`), ...(s.body ? [s.body] : [])].join('\n'));
  return `${doc.front}${doc.preamble.trim() ? `${doc.preamble.trim()}\n\n` : ''}${stages.join('\n\n')}\n`;
}

const field = (s: WfStage, k: string) => { const f = s.fields.find(x => x[0] === k); return f ? unquote(f[1]).replace(/\s+#.*$/, '').trim() : undefined; };
const setField = (s: WfStage, k: string, v: string | undefined) => {
  s.fields = s.fields.filter(x => x[0] !== k);
  if (v !== undefined) { s.fields.push([k, v]); }
};

/** The Build/Fix stage and the separate Review stage that sends work back to it, when the workflow has that pair. */
function reviewPair(doc: WfDoc): { build: WfStage; review: WfStage } | undefined {
  for (const review of doc.stages) {
    if (!/^review$/i.test(review.name)) { continue; }
    const target = field(review, 'on-fail');
    const build = doc.stages.find(s => /^(build|fix)$/i.test(s.name) && s.name.toLowerCase() === target?.toLowerCase());
    if (build && field(build, 'loop')?.toLowerCase() !== 'review') { return { build, review }; }
  }
  return undefined;
}

/** A workflow moved to the universal roles and the review loop; undefined when nothing changes. */
function upgradeWorkflow(text: string, retired: (agent: string) => boolean): string | undefined {
  const doc = splitWorkflow(text);
  let changed = false;
  for (const s of doc.stages) {
    const agent = field(s, 'agent');
    if (agent && retired(agent)) {
      s.fields = s.fields.map(([k, v]) => [k, k === 'agent' ? roleFor(agent) : v]);
      changed = true;
    }
    const critic = field(s, 'critic');
    if (critic && retired(critic)) { setField(s, 'critic', 'Reviewer'); changed = true; }
  }
  const pair = reviewPair(doc);
  if (pair) {
    const { build, review } = pair;
    const reviewer = field(review, 'agent');
    const rounds = Number.parseInt(field(review, 'max-rounds') ?? '', 10) || 3;
    const others = build.fields.filter(([k]) => !['agent', 'loop', 'check', 'critic', 'max-rounds', 'gate', 'on-fail'].includes(k));
    build.fields = [['agent', 'Coder'], ['loop', 'review'], ['check', 'auto'], ['critic', reviewer && UNIVERSAL_ROLES.has(reviewer) && reviewer !== 'Coder' ? reviewer : 'Reviewer'],
      ['max-rounds', String(rounds)], ...others];
    if (review.body) { build.body = `${build.body}\n\nReview criteria (the critic checks each round):\n${review.body}`.trim(); }
    doc.stages = doc.stages.filter(s => s !== review);
    for (const s of doc.stages) {
      if (field(s, 'on-fail')?.toLowerCase() === review.name.toLowerCase()) { setField(s, 'on-fail', build.name); }
    }
    changed = true;
  }
  return changed ? joinWorkflow(doc) : undefined;
}

/** What makes a project's `.relay/` legacy; undefined when it is already on Knowledge Packs. */
export function detectLegacyProject(root: string | undefined): LegacyProjectStatus | undefined {
  if (!root || !fs.existsSync(nodePath.join(root, '.relay'))) { return undefined; }
  const agents = projectAgents(root);
  const specialists: LegacySpecialist[] = agents.filter(a => !a.extends && !UNIVERSAL_ROLES.has(a.name)).map(a => ({
    name: a.name, file: a.file, effort: unquote(a.meta.effort ?? '') || undefined, knowledge: parseList(a.meta.knowledge),
  }));
  const specNames = new Set(specialists.map(s => s.name));
  const lead = agents.find(a => a.name === 'Lead' && nodePath.basename(a.file) === 'Lead.agent.md');
  const leadNeedsUpdate = !!lead && specialists.some(s => parseList(lead.meta.handoffs).includes(s.name)
    || new RegExp(`\\b${escapeRe(s.name)} agent\\b|hand .* to .*\\b${escapeRe(s.name)}\\b`, 'i').test(lead.body));
  const legacyWorkflows = mdFiles(nodePath.join(root, '.relay', 'workflows'), '.md')
    .filter(f => upgradeWorkflow(readText(f) ?? '', retiredTest(root, specNames)) !== undefined);
  if (!specialists.length && !leadNeedsUpdate && !legacyWorkflows.length) { return undefined; }
  const parts = [
    specialists.length ? `${specialists.length} specialist agent${specialists.length === 1 ? '' : 's'} to fold into Knowledge Packs` : '',
    leadNeedsUpdate ? "Lead's hand-offs" : '',
    legacyWorkflows.length ? `${legacyWorkflows.length} workflow${legacyWorkflows.length === 1 ? '' : 's'} to move to the review loop` : '',
  ].filter(Boolean);
  return { root, specialists, leadNeedsUpdate, legacyWorkflows, summaryText: `This project's .relay/ predates Knowledge Packs: ${parts.join(', ')}.` };
}

/** Whether a stage's agent is retired: a folded specialist, or a name no kept agent has. */
function retiredTest(root: string, specNames: Set<string>): (agent: string) => boolean {
  let known: Set<string> | undefined;
  return agent => {
    if (UNIVERSAL_ROLES.has(agent)) { return false; }
    if (specNames.has(agent)) { return true; }
    known ??= new Set([...projectAgents(root).filter(a => a.extends || UNIVERSAL_ROLES.has(a.name)).map(a => a.name), ...sharedAgentNames()]);
    return !known.has(agent);
  };
}

/** The project pack folders a specialist's knowledge goes to (never shadowing a shared pack). */
function targetPacks(root: string, spec: LegacySpecialist): string[] {
  const parent = nodePath.join(root, '.relay', 'knowledge');
  const shared = nodePath.join(relayDir(), 'knowledge');
  const own = spec.knowledge.filter(k => fs.existsSync(nodePath.join(parent, k)) || !fs.existsSync(nodePath.join(shared, k)));
  return own.length ? own.map(k => (fs.existsSync(nodePath.join(parent, k)) ? k : areaSlug(k))) : [areaSlug(spec.name)];
}

/** The specialist's rules, when it has more than a bare `# Name` heading. */
function specialistBody(file: string): string | undefined {
  const raw = readRaw(readText(file) ?? '', file);
  const body = typeof raw === 'string' ? '' : raw.instructions.trim();
  const rest = body.replace(/^#{1,3}\s+.*$/m, '').trim();
  return rest ? body : undefined;
}

function conventionText(name: string, body: string): string {
  return `---\nverified: ${today()}\n---\n# ${name} conventions\n\n${body.replace(/^#{1,3}\s+.*\n+/, '')}\n`;
}

/** The free file name for a specialist's conventions in a pack (`taken`: names planned by earlier cards). */
function conventionFile(dir: string, name: string, taken = new Set<string>()): string {
  const free = (f: string) => !fs.existsSync(nodePath.join(dir, f)) && !taken.has(nodePath.join(dir, f));
  if (free('conventions.md')) { return 'conventions.md'; }
  const base = `${areaSlug(name)}-conventions`;
  for (let n = 1; ; n++) { const f = n === 1 ? `${base}.md` : `${base}-${n}.md`; if (free(f)) { return f; } }
}

/** A README's front matter with `key` set (the rest kept); a front matter block added when there is none. */
export function setFrontMatter(text: string, key: string, value: string): string {
  const m = FRONT.exec(text);
  if (!m) { return `---\n${key}: ${value}\n---\n${text}`; }
  const lines = m[0].replace(/\r\n/g, '\n').trimEnd().split('\n');
  const inner = lines.slice(1, -1);
  const at = inner.findIndex(l => new RegExp(`^${escapeRe(key)}\\s*:`, 'i').test(l));
  if (at >= 0) { inner[at] = `${key}: ${value}`; } else { inner.push(`${key}: ${value}`); }
  return `---\n${inner.join('\n')}\n---\n${text.slice(m[0].length)}`;
}

function frontValue(text: string, key: string): string | undefined {
  const m = FRONT.exec(text);
  const kv = m && new RegExp(`^${escapeRe(key)}\\s*:\\s*(.*)$`, 'im').exec(m[0]);
  return kv ? unquote(kv[1]) || undefined : undefined;
}

/** A pack's README with the specialist's effort floor and Security review applied. */
function upgradedReadme(text: string, minEffort: string | undefined, security: boolean): string {
  let next = text;
  if (minEffort) {
    const current = frontValue(next, 'min-effort');
    const raised = effortAtLeast(current, minEffort);
    if (raised && raised !== current) { next = setFrontMatter(next, 'min-effort', raised); }
  }
  if (security) {
    const list = parseList(frontValue(next, 'require-review'));
    if (!list.includes('Security')) { next = setFrontMatter(next, 'require-review', `[${[...list, 'Security'].join(', ')}]`); }
  }
  return next;
}

/** Lead's file with retired specialists out of its hand-offs and a note about packs on top. */
function upgradedLead(text: string, file: string, retired: Set<string>): string | undefined {
  const raw = readRaw(text, file);
  if (typeof raw === 'string') { return undefined; }
  const meta: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(raw.meta)) { meta[k] = unquote(v); }
  const kept = parseList(raw.meta.handoffs).filter(h => !retired.has(h));
  meta.handoffs = [...new Set([...[...UNIVERSAL_ROLES].filter(r => r !== 'Lead'), ...kept])];
  const note = `${LEAD_NOTE} and are resolved for each task automatically: hand domain work to Coder (or Researcher, Architect, ...) and the matching pack comes with it. For changes that need checking, use \`review_loop\`; for independent pieces, \`handoff_parallel\` with \`owns\` lanes.`;
  const body = raw.instructions.includes(LEAD_NOTE) ? raw.instructions : `${note}\n\n${raw.instructions}`;
  return agentFileText(meta, body);
}

async function showDiff(left: vscode.Uri, proposed: string, id: string, name: string, title: string): Promise<void> {
  const tmp = nodePath.join(os.tmpdir(), `relay-upgrade-${id}-${name}`);
  fs.writeFileSync(tmp, proposed);
  await vscode.commands.executeCommand('vscode.diff', left, vscode.Uri.file(tmp), title);
}

/** The text a fold card would write, for its preview. */
function foldPreview(p: Extract<UpgradePayload, { type: 'fold' }>): string {
  const parent = nodePath.join(p.root, '.relay', 'knowledge');
  const parts = p.packs.map((pack, i) => {
    const dir = nodePath.join(parent, pack);
    const readme = readText(nodePath.join(dir, 'README.md')) ?? `---\ntitle: ${pack}\ndescription: \ninclude: []\n---\n# ${pack}\n`;
    const conv = i === 0 && p.body ? `\n<!-- ${pack}/${conventionFile(dir, p.name)} -->\n${conventionText(p.name, p.body)}` : '';
    return `<!-- ${pack}/README.md -->\n${upgradedReadme(readme, p.minEffort, p.security)}${conv}`;
  });
  return `<!-- ${nodePath.basename(p.file)} is deleted; its knowledge goes to: -->\n\n${parts.join('\n\n')}`;
}

function keepFold(p: Extract<UpgradePayload, { type: 'fold' }>): string | undefined {
  const parent = nodePath.join(p.root, '.relay', 'knowledge');
  fs.mkdirSync(parent, { recursive: true });
  p.packs.forEach((pack, i) => {
    let dir = nodePath.join(parent, pack);
    if (!fs.existsSync(dir)) { dir = createArea(parent, pack, `Knowledge folded from the ${p.name} agent`, 'project', p.root).dir; }
    if (i === 0 && p.body) { fs.writeFileSync(nodePath.join(dir, conventionFile(dir, p.name)), conventionText(p.name, p.body)); }
    const readmePath = nodePath.join(dir, 'README.md');
    const readme = readText(readmePath) ?? `# ${pack}\n`;
    const next = upgradedReadme(readme, p.minEffort, p.security);
    if (next !== readme) { fs.writeFileSync(readmePath, next); }
    refreshContents(dir, 'project', p.root);
  });
  fs.rmSync(p.file, { force: true });
  invalidateAgentConfigs();
  log(`upgrade: folded ${p.name} into ${p.packs.join(', ')}`);
  return undefined;
}

/** Card, Apply and Preview for `upgrade` proposals. */
export function registerUpgradeHandlers(inbox: ReviewInbox): void {
  inbox.register('upgrade', {
    labels: ['Apply', 'Preview…'],
    card: (i: ReviewItem) => i.summary,
    keep: async (i: ReviewItem) => {
      const p = i.payload as UpgradePayload;
      if (p.type === 'fold') {
        if (!fs.existsSync(p.file)) { return `${nodePath.basename(p.file)} is gone.`; }
        return keepFold(p);
      }
      fs.mkdirSync(nodePath.dirname(p.file), { recursive: true });
      fs.writeFileSync(p.file, p.text);
      if (p.type === 'lead') { invalidateAgentConfigs(); }
      return undefined;
    },
    edit: async (i: ReviewItem) => {
      const p = i.payload as UpgradePayload;
      const name = nodePath.basename(p.file);
      if (p.type === 'fold') {
        await showDiff(vscode.Uri.file(p.file), foldPreview(p), i.id, `${areaSlug(p.name)}-pack.md`, `${name} ↔ Knowledge Pack ${p.packs[0]}`);
      } else {
        await showDiff(vscode.Uri.file(p.file), p.text, i.id, name, `${name}: now ↔ upgraded`);
      }
      return false;
    },
  });
}

/** Queue the upgrade cards for a project (any earlier upgrade cards replaced); how many were added. */
export function proposeProjectUpgrade(root: string, inbox: ReviewInbox): { added: number; summary: string } {
  for (const old of inbox.list().filter(i => i.kind === 'upgrade')) { inbox.drop(old.id); }
  const status = detectLegacyProject(root);
  if (!status) { return { added: 0, summary: '' }; }
  const add = (title: string, summary: string, payload: UpgradePayload) => inbox.add({ kind: 'upgrade', agent: 'Relay', title, summary, from: 'Upgrade .relay/', payload });
  let added = 0;
  const planned = new Set<string>();
  const parent = nodePath.join(root, '.relay', 'knowledge');
  for (const spec of status.specialists) {
    const packs = targetPacks(root, spec);
    const body = specialistBody(spec.file);
    if (body) { planned.add(nodePath.join(parent, packs[0], conventionFile(nodePath.join(parent, packs[0]), spec.name, planned))); }
    const minEffort = spec.effort && EFFORT_FLOOR.test(spec.effort) ? spec.effort.toLowerCase() : undefined;
    const security = SENSITIVE.test(spec.name) || packs.some(p => SENSITIVE.test(p));
    const extras = [minEffort ? `min-effort: ${minEffort}` : '', security ? 'require-review: [Security]' : '', body ? 'its rules become conventions' : ''].filter(Boolean);
    add(`Fold ${nodePath.basename(spec.file)} → Knowledge Pack ${packs[0]}`,
      `${spec.name} becomes knowledge in ${packs.join(', ')}${extras.length ? ` (${extras.join('; ')})` : ''}; the agent file is deleted.`,
      { type: 'fold', root, name: spec.name, file: spec.file, packs, body, minEffort, security });
    added++;
  }
  const retired = new Set(status.specialists.map(s => s.name));
  if (status.leadNeedsUpdate) {
    const file = nodePath.join(root, '.relay', 'agents', 'Lead.agent.md');
    const text = upgradedLead(readText(file) ?? '', file, retired);
    if (text) {
      add('Upgrade Lead.agent.md', `Hand-offs go to the universal roles (${status.specialists.map(s => s.name).join(', ')} retired); a note about Knowledge Packs, review_loop and handoff_parallel goes on top.`,
        { type: 'lead', root, file, text });
      added++;
    }
  }
  const isRetired = retiredTest(root, retired);
  for (const file of status.legacyWorkflows) {
    const text = upgradeWorkflow(readText(file) ?? '', isRetired);
    const parsed = text && parseWorkflow(text, file, 'project');
    if (!text || !parsed || typeof parsed === 'string') { log(`upgrade: skipped ${file}: ${typeof parsed === 'string' ? parsed : 'no change'}`); continue; }
    add(`Upgrade workflow ${nodePath.basename(file)}`, `Stages: ${parsed.stages.map(s => `${s.name} (${s.agent}${s.loop ? ', review loop' : ''})`).join(' → ')}.`,
      { type: 'workflow', root, file, text });
    added++;
  }
  return { added, summary: status.summaryText };
}

/** What Lead is asked when the user wants the prose cleaned up after the upgrade. */
export const POLISH_PROMPT = [
  "This project's `.relay/` was just upgraded: its folder-specialist agents were folded into Knowledge Packs in `.relay/knowledge/` (Relay resolves the matching packs for each task automatically), and its workflows now use the universal roles and `loop: review`.",
  'Inspect what is left: `.relay/agents/` (which agents remain) and each `.relay/agents/*.agent.md` (especially `Lead.agent.md`), `.relay/workflows/*.md`, `.relay/rules.md`, and `.relay/knowledge/**` (for example path or owner tables in `project-overview/overview.md`).',
  'Then hand ONE focused task to Coder (or Writer) to edit those `.relay/` Markdown files directly, in place: rewrite leftover prose, bullets and table columns that still name the retired specialist agents, or tell Lead to hand work to them, so they refer to the universal roles (Coder, Architect, UIDesigner, Reviewer, Tester, Researcher, Writer, Security), `review_loop`, `handoff_parallel` with `owns` lanes, and the matching Knowledge Packs instead. Keep every real project rule, shared-file constraint and verification command exactly as it is.',
  'Do not paste manual edit instructions for the user to copy: have Coder or Writer edit the `.relay/` files directly so the user can review and accept them with Keep/Undo.',
].join('\n\n');
