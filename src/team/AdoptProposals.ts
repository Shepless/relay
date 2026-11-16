import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';

import type { ReviewInbox, ReviewItem } from './ReviewInbox';
import { isAgentConfig } from './ProjectAdoption';
import { rulesTemplate } from './HouseRules';

/**
 * Proposals for adopting a project: its house rules, its skills (moved to `.relay/skills/`),
 * and the clean-up of the files they came from. Each is checked here and kept only when the
 * user approves its card.
 */

export interface RulesProposal { text: string }
export interface SkillsProposal { skills: Array<{ from: string; name?: string }> }
export interface CleanupProposal { files: string[]; why?: string }

const root = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
/** A project path, only when it stays inside the project. */
export function inProject(rel: string): string | undefined {
  const r = root();
  if (!r || !rel) { return undefined; }
  const abs = nodePath.resolve(r, rel);
  return abs === r || abs.startsWith(r + nodePath.sep) ? abs : undefined;
}
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'skill';

/** Copy a folder (links followed: skills are often linked from another folder); never into itself, never .git or node_modules. */
function copyDir(from: string, to: string): void {
  const real = fs.realpathSync(from);
  if (nodePath.resolve(to) === real || nodePath.resolve(to).startsWith(real + nodePath.sep)) { return; }
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(from)) {
    if (name === '.git' || name === 'node_modules') { continue; }
    const a = nodePath.join(from, name);
    const b = nodePath.join(to, name);
    let st: fs.Stats;
    try { st = fs.statSync(a); } catch { continue; } // (a broken link)
    if (st.isDirectory()) { copyDir(a, b); } else if (st.isFile() && !fs.existsSync(b)) { fs.copyFileSync(a, b); }
  }
}

/** Check and add an adoption proposal; what to tell the agent. */
export function proposeAdoption(inbox: ReviewInbox, kind: 'rules' | 'skills' | 'cleanup', agent: string, args: Record<string, unknown>, from: string,
  stream?: vscode.ChatResponseStream): { ok: boolean; report: string } {
  if (!root()) { return { ok: false, report: 'No project folder is open.' }; }
  if (kind === 'rules') {
    const text = String(args.text ?? '').trim();
    if (!text) { return { ok: false, report: 'The rules are empty.' }; }
    inbox.add({ kind, agent, title: 'House rules for this project', summary: `${text.split('\n').filter(l => l.trim()).length} line(s)`, from, payload: { text } satisfies RulesProposal }, stream);
    return { ok: true, report: 'Proposed the house rules (.relay/rules.md). The user keeps or drops them.' };
  }
  if (kind === 'skills') {
    const skills = (Array.isArray(args.skills) ? args.skills : []) as SkillsProposal['skills'];
    // (a skill folder or file: never the whole project or Relay's own folder)
    const bad = skills.filter(s => { const p = inProject(s?.from ?? ''); return !p || p === root() || p === nodePath.join(root()!, '.relay') || p.startsWith(nodePath.join(root()!, '.relay') + nodePath.sep) || !fs.existsSync(p); });
    if (!skills.length || bad.length) { return { ok: false, report: skills.length ? `Not found in the project: ${bad.map(b => b?.from).join(', ')}.` : 'Name the skill folders (or files) to move.' }; }
    inbox.add({ kind, agent, title: `Skills to move to .relay/skills (${skills.length})`, summary: skills.map(s => s.name ?? nodePath.basename(s.from)).join(', '), from, payload: { skills } satisfies SkillsProposal }, stream);
    return { ok: true, report: `Proposed moving ${skills.length} skill(s) to .relay/skills/. The user keeps or drops them.` };
  }
  const files = (Array.isArray(args.files) ? args.files : []).map(String);
  // Only other tools' agent setup, inside the project, that exists: never anything else
  const exists = (p: string) => { try { fs.lstatSync(p); return true; } catch { return false; } };
  const refused = files.filter(f => { const p = inProject(f); return !p || !isAgentConfig(nodePath.relative(root()!, p)) || !exists(p); });
  if (!files.length || refused.length) {
    return { ok: false, report: files.length ? `Clean-up can only delete other AI tools' agent setup files that exist in the project. Not allowed or not found: ${refused.join(', ')}.` : 'List the files to delete.' };
  }
  inbox.add({ kind, agent, title: `Clean up ${files.length} old agent file(s)`, summary: files.join(', '), from, payload: { files, why: args.why ? String(args.why) : undefined } satisfies CleanupProposal }, stream);
  return { ok: true, report: `Proposed deleting ${files.length} file(s). The user approves the clean-up; leave anything not fully carried over out of it.` };
}

/** Card, Keep and Edit for rules, skills and clean-up. */
export function registerAdoptionHandlers(inbox: ReviewInbox): void {
  inbox.register('rules', {
    labels: ['Keep', 'Preview'],
    card: i => `\`.relay/rules.md\`${fs.existsSync(inProject('.relay/rules.md') ?? '') ? ' (added after the rules it has)' : ''}\n\n${(i.payload as RulesProposal).text.split('\n').map(l => `> ${l}`).join('\n')}`,
    keep: async i => {
      const path = inProject('.relay/rules.md')!;
      fs.mkdirSync(nodePath.dirname(path), { recursive: true });
      if (!fs.existsSync(path)) { fs.writeFileSync(path, rulesTemplate('project', nodePath.basename(root()!))); }
      fs.appendFileSync(path, `${(i.payload as RulesProposal).text.trim()}\n`);
      return undefined;
    },
    edit: async i => {
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'markdown', content: (i.payload as RulesProposal).text }), { preview: true });
      return false;
    },
  });

  inbox.register('skills', {
    labels: ['Move', 'Show'],
    card: i => (i.payload as SkillsProposal).skills.map(s => `- \`${s.from}\` → \`.relay/skills/${slug(s.name ?? nodePath.basename(s.from).replace(/\.md$/i, ''))}/\``).join('\n')
      + '\n\nCopied as they are (the originals go with the clean-up). Relay offers them to every agent in the chat\'s Skills picker.',
    keep: async i => {
      for (const s of (i.payload as SkillsProposal).skills) {
        const src = inProject(s.from);
        if (!src || !fs.existsSync(src)) { return `${s.from} is no longer there.`; }
        const dest = inProject(`.relay/skills/${slug(s.name ?? nodePath.basename(s.from).replace(/\.md$/i, ''))}`)!;
        if (fs.statSync(src).isDirectory()) { copyDir(src, dest); } else {
          fs.mkdirSync(dest, { recursive: true });
          const target = nodePath.join(dest, 'SKILL.md');
          if (!fs.existsSync(target)) { fs.copyFileSync(src, target); }
        }
      }
      return undefined;
    },
    edit: async i => {
      const first = inProject((i.payload as SkillsProposal).skills[0]?.from ?? '');
      if (first) { await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(first)); }
      return false;
    },
  });

  inbox.register('cleanup', {
    labels: ['Delete files', 'Show'],
    card: i => {
      const p = i.payload as CleanupProposal;
      return `${p.why ? `${p.why}\n\n` : ''}${p.files.map(f => `- \`${f}\``).join('\n')}\n\nThey are in git, so a deletion can be undone there. Keep the other cards first: this removes the originals.`;
    },
    keep: async i => deleteFiles(i),
    edit: async i => {
      const first = inProject((i.payload as CleanupProposal).files[0] ?? '');
      if (first && fs.existsSync(first)) { await vscode.window.showTextDocument(vscode.Uri.file(first)); }
      return false;
    },
  });
}

async function deleteFiles(i: ReviewItem): Promise<string | undefined> {
  const p = i.payload as CleanupProposal;
  // (UI tests have no one to answer the confirmation)
  const ok = process.env.RELAY_E2E_NODE ? 'Delete' : await vscode.window.showWarningMessage(`Delete ${p.files.length} old agent file(s)? ${p.files.slice(0, 6).join(', ')}${p.files.length > 6 ? '…' : ''}`, { modal: true }, 'Delete');
  if (ok !== 'Delete') { return 'nothing was deleted.'; }
  const r = root()!;
  const realRoot = fs.realpathSync(r);
  const failed: string[] = [];
  for (const f of p.files) {
    const abs = inProject(f);
    // (checked again: the files may have changed since the proposal)
    if (!abs || !isAgentConfig(nodePath.relative(r, abs))) { continue; }
    // Where it really is (a linked folder on the way may point outside the project): only inside the project
    let realParent: string;
    try { realParent = fs.realpathSync(nodePath.dirname(abs)); } catch { continue; }
    if (realParent !== realRoot && !realParent.startsWith(realRoot + nodePath.sep)) { failed.push(`${f} (outside the project)`); continue; }
    // (a folder goes with what is in it; a link goes, not what it points to)
    try { fs.rmSync(abs, { force: true, recursive: true }); } catch (e) { failed.push(`${f} (${e instanceof Error ? e.message : String(e)})`); continue; }
    // Folders left empty go too (up to the project root)
    let dir = nodePath.dirname(abs);
    while (dir.startsWith(r + nodePath.sep) && fs.existsSync(dir) && !fs.readdirSync(dir).length) { fs.rmdirSync(dir); dir = nodePath.dirname(dir); }
  }
  if (failed.length) { return `not deleted: ${failed.join(', ')}.`; }
  return undefined;
}
