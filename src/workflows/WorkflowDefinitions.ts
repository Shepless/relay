import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { relayDir } from '../utils/RelayHome';
import { recordsRoot } from '../runtime/records';

/**
 * Workflows: named stages that Relay runs in order, each by one agent, with a gate that
 * decides when the work moves on. Files in `~/.relay/workflows/` (every project) and a
 * project's `.relay/workflows/` (its own, or `extends:` a shared one):
 *
 *   ---
 *   name: Feature
 *   description: Plan, build, review, test, PR
 *   command: feature            # started with /feature <request> in a Relay chat
 *   ---
 *   ## Plan
 *   agent: Lead
 *   gate: you                   # you | verdict | check <command> | confirm | paid | none (default)
 *                               # (confirm and paid ask you before the stage starts, e.g. a deploy)
 *   Write a plan for the request...
 *
 *   ## Review
 *   agent: Reviewer
 *   gate: verdict               # must answer VERDICT: APPROVED
 *   on-fail: Build              # where a failed gate sends the work (default: this stage)
 *   max-rounds: 3               # failed gates before you are asked (default 3)
 */

export type Gate =
  | { kind: 'none' }
  | { kind: 'you' }
  | { kind: 'verdict' }
  | { kind: 'check'; command: string }
  | { kind: 'paid' }
  | { kind: 'confirm' };

export interface Stage {
  name: string;
  agent: string;
  gate: Gate;
  /** The stage a failed gate goes back to (default: this one). */
  onFail?: string;
  maxRounds: number;
  /**
   * Engine-driven loops: `review` (generator + check + critic) or `signoff` (the stage's agent
   * drafts a spec, rival critics object once, one revision, the user decides open must-fixes,
   * then Relay writes it into `.relay/` with `agreed-hash` stamped).
   */
  loop?: 'review' | 'signoff';
  /** Primary critic agent when `loop` is set (default: `Reviewer`). */
  critic?: string;
  /** Project check command (`auto`, `none`, or explicit shell command) when `loop: review` is set. */
  check?: string;
  /** What the stage's agent is asked to do. */
  instructions: string;
}

export interface Workflow {
  name: string;
  description?: string;
  /** Typed as /<command> in a Relay chat. */
  command: string;
  stages: Stage[];
  scope: 'shared' | 'project';
  file: string;
}

const FRONT = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const unquote = (s: string) => s.trim().replace(/^(['"])(.*)\1$/, '$2');
// (a trailing "# comment" is not part of a name: the file's own example writes them)
const bare = (s: string) => unquote(s.replace(/\s+#.*$/, ''));
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

export function parseGate(text: string | undefined): Gate | string {
  const t = unquote(text ?? '').replace(/\s+#.*$/, '').trim();
  if (!t || t === 'none') { return { kind: 'none' }; }
  if (t === 'you') { return { kind: 'you' }; }
  if (t === 'verdict') { return { kind: 'verdict' }; }
  if (t === 'paid') { return { kind: 'paid' }; }
  if (t === 'confirm') { return { kind: 'confirm' }; }
  const check = /^check\s+(.+)$/.exec(t);
  if (check) { return { kind: 'check', command: check[1].trim() }; }
  return `unknown gate "${t}" (you, verdict, check <command>, confirm, paid or none)`;
}

/**
 * One workflow file; an error message instead when it is not usable. `base`: the workflow
 * an `extends:` file builds on (its stages, replaced or added to by the file's own).
 */
export function parseWorkflow(text: string, file: string, scope: Workflow['scope'], base?: Workflow): Workflow | string {
  const m = FRONT.exec(text);
  const meta: Record<string, string> = {};
  for (const line of (m?.[1] ?? '').split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (kv) { meta[kv[1].toLowerCase()] = kv[1].toLowerCase() === 'command' ? bare(kv[2]) : unquote(kv[2]); }
  }
  const body = m ? text.slice(m[0].length) : text;
  const stages: Stage[] = [];
  for (const block of body.split(/^##\s+/m).slice(1)) {
    const [head, ...rest] = block.split(/\r?\n/);
    const name = head.trim();
    const fields: Record<string, string> = {};
    const lines: string[] = [];
    let inFields = true;
    for (const line of rest) {
      const kv = inFields ? /^(agent|gate|on-fail|max-rounds|loop|critic|check)\s*:\s*(.*)$/i.exec(line.trim()) : null;
      if (kv) { fields[kv[1].toLowerCase()] = kv[2].trim(); continue; }
      if (inFields && !line.trim()) { continue; }
      inFields = false;
      lines.push(line);
    }
    const gate = parseGate(fields.gate);
    if (typeof gate === 'string') { return `${file}: stage "${name}": ${gate}`; }
    const prior = base?.stages.find(s => s.name.toLowerCase() === name.toLowerCase());
    const loopRaw = fields.loop !== undefined ? unquote(fields.loop).replace(/\s+#.*$/, '').trim().toLowerCase() : undefined;
    if (loopRaw && loopRaw !== 'review' && loopRaw !== 'signoff' && loopRaw !== 'none') {
      return `${file}: stage "${name}": unknown loop "${loopRaw}" (review, signoff or none)`;
    }
    const loop: Stage['loop'] = loopRaw !== undefined ? (loopRaw === 'review' || loopRaw === 'signoff' ? loopRaw : undefined) : prior?.loop;
    const critic = fields.critic !== undefined ? (unquote(fields.critic).replace(/\s+#.*$/, '').trim() || undefined) : prior?.critic;
    const check = fields.check !== undefined ? (unquote(fields.check).replace(/\s+#.*$/, '').trim() || undefined) : prior?.check;
    const agent = bare(fields.agent ?? '') || prior?.agent;
    if (!agent) { return `${file}: stage "${name}" has no agent: line`; }
    stages.push({
      name, agent,
      gate: fields.gate ? gate : prior?.gate ?? gate,
      onFail: fields['on-fail'] ? bare(fields['on-fail']) : prior?.onFail,
      maxRounds: Math.max(1, Number.parseInt(fields['max-rounds'] ?? '', 10) || prior?.maxRounds || 3),
      ...(loop ? { loop } : {}),
      ...(critic ? { critic } : {}),
      ...(check ? { check } : {}),
      instructions: lines.join('\n').trim() || prior?.instructions || '',
    });
  }
  // An extension: the base's stages, each replaced by the file's stage of the same name; new ones go at the end
  const merged = base
    ? [...base.stages.map(s => stages.find(x => x.name.toLowerCase() === s.name.toLowerCase()) ?? s),
      ...stages.filter(x => !base.stages.some(s => s.name.toLowerCase() === x.name.toLowerCase()))]
    : stages;
  if (!merged.length) { return `${file}: no stages (each starts with "## Name")`; }
  for (const s of merged) {
    if (s.onFail && !merged.some(x => x.name.toLowerCase() === s.onFail!.toLowerCase())) { return `${file}: stage "${s.name}": on-fail "${s.onFail}" is not a stage`; }
  }
  const name = meta.name || base?.name || nodePath.basename(file).replace(/\.md$/i, '');
  return {
    name, description: meta.description || base?.description,
    command: slug(meta.command || base?.command || name),
    stages: merged, scope, file,
  };
}

/** `~/.relay/workflows` (shared), then each project's `.relay/workflows` (wins on equal names). */
export function workflowDirs(workspaceFolders: string[], home = os.homedir()): Array<{ dir: string; scope: Workflow['scope'] }> {
  return [
    { dir: nodePath.join(relayDir(home), 'workflows'), scope: 'shared' },
    ...workspaceFolders.map(ws => ({ dir: nodePath.join(recordsRoot(ws), 'workflows'), scope: 'project' as const })),
  ];
}

/** Every workflow (by command), later folders winning; `extends:` builds on the one known so far. */
export function loadWorkflows(dirs: ReturnType<typeof workflowDirs>): { workflows: Map<string, Workflow>; errors: string[] } {
  const workflows = new Map<string, Workflow>();
  const errors: string[] = [];
  for (const { dir, scope } of dirs) {
    let files: string[];
    try { files = fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith('.md')).sort(); } catch { continue; }
    // (an extends: file waits for its base, which may come later in the same folder)
    let pending = files.map(f => nodePath.join(dir, f));
    while (pending.length) {
      const waiting: string[] = [];
      const missing: string[] = [];
      for (const file of pending) {
        let text: string;
        try { text = fs.readFileSync(file, 'utf8'); } catch (e: any) { errors.push(`${file}: ${e?.message ?? e}`); continue; }
        const ext = /^extends\s*:\s*(.+)$/m.exec(FRONT.exec(text)?.[1] ?? '')?.[1];
        const base = ext ? [...workflows.values()].find(w => w.name.toLowerCase() === unquote(ext).toLowerCase() || w.command === slug(unquote(ext))) : undefined;
        if (ext && !base) { waiting.push(file); missing.push(`${file}: extends "${unquote(ext)}": no workflow of that name`); continue; }
        const wf = parseWorkflow(text, file, scope, base);
        if (typeof wf === 'string') { errors.push(wf); } else {
          if (base && base.command !== wf.command) { workflows.delete(base.command); }
          workflows.set(wf.command, wf);
        }
      }
      if (waiting.length === pending.length) { errors.push(...missing); break; }
      pending = waiting;
    }
  }
  return { workflows, errors };
}

/** A prompt that starts a workflow: `/feature add dark mode` → the workflow and the request. */
export function matchWorkflow(prompt: string, workflows: Map<string, Workflow>): { workflow: Workflow; request: string } | undefined {
  const m = /^\s*\/([\w-]+)\b\s*([\s\S]*)$/.exec(prompt);
  const workflow = m ? workflows.get(m[1].toLowerCase()) : undefined;
  return workflow ? { workflow, request: m![2].trim() } : undefined;
}
