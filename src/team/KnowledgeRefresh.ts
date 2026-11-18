import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';

import type { ReviewInbox, ReviewItem } from './ReviewInbox';
import type { KnowledgeHealthService } from './KnowledgeHealthService';
import { projectAreas, areaOwners } from './AgentKnowledge';
import { refreshContents } from './Knowledge';
import { withVerified } from './KnowledgeHealth';
import { getAgentDefinitions } from '../config/AgentConfig';
import { openChatAndSend } from '../chat/OpenChatAndSend';

/** A corrected knowledge file (or its removal), proposed by a refresh. */
export interface KnowledgeUpdate { area: string; file: string; content?: string; delete?: boolean; why?: string }

const today = () => new Date().toISOString().slice(0, 10);

/** A file inside a folder (no escaping it). */
function fileIn(area: string, file: string): { path: string; dir: string } | undefined {
  const a = projectAreas().find(x => x.name === area);
  if (!a || !file) { return undefined; }
  const path = nodePath.resolve(a.dir, file);
  return path.startsWith(a.dir + nodePath.sep) ? { path, dir: a.dir } : undefined;
}

/** Check and add a knowledge update; what to tell the agent. */
export function proposeUpdate(inbox: ReviewInbox, agent: string, args: Record<string, unknown>, from: string, stream?: vscode.ChatResponseStream): { ok: boolean; report: string } {
  const u: KnowledgeUpdate = { area: String(args.area ?? ''), file: String(args.file ?? ''), content: args.content === undefined ? undefined : String(args.content), delete: !!args.delete, why: args.why ? String(args.why) : undefined };
  const target = fileIn(u.area, u.file);
  if (!target) { return { ok: false, report: `"${u.file}" is not a file of the knowledge folder "${u.area}".` }; }
  if (['README.md'].includes(nodePath.basename(target.path))) { return { ok: false, report: 'README.md is the contents page Relay keeps; propose changes to the topic files.' }; }
  if (!u.delete && !u.content?.trim()) { return { ok: false, report: 'Give the corrected file content (the whole file), or delete: true.' }; }
  if (u.delete && !fs.existsSync(target.path)) { return { ok: false, report: `${u.file} does not exist.` }; }
  inbox.add({ kind: 'knowledge-update', agent, title: `${u.delete ? 'Remove' : 'Update'} ${u.area}/${u.file}`, summary: u.why ?? '', from, payload: u }, stream);
  return { ok: true, report: `Proposed ${u.delete ? 'removing' : 'updating'} ${u.area}/${u.file}. The user keeps or drops it.` };
}

/** "Still true": the file's verified date becomes today (no card: nothing in it changes). */
export function markVerified(health: KnowledgeHealthService, args: Record<string, unknown>, stream?: vscode.ChatResponseStream): { ok: boolean; report: string } {
  const area = String(args.area ?? '');
  const file = String(args.file ?? '');
  const target = fileIn(area, file);
  if (!target || !fs.existsSync(target.path)) { return { ok: false, report: `"${file}" is not a file of the knowledge folder "${area}".` }; }
  fs.writeFileSync(target.path, withVerified(fs.readFileSync(target.path, 'utf8'), today()));
  health.clear(area, file);
  stream?.markdown(`\n\n_${area}/${file}: checked, still true (verified ${today()})._\n\n`);
  return { ok: true, report: `${area}/${file} marked verified today.` };
}

/** The card for a knowledge update: why, and how much changes; Keep writes it (verified today). */
export function registerUpdateHandler(inbox: ReviewInbox, health: KnowledgeHealthService): void {
  inbox.register('knowledge-update', {
    labels: ['Keep', 'Show diff'],
    card: i => {
      const u = i.payload as KnowledgeUpdate;
      const target = fileIn(u.area, u.file);
      const before = target && fs.existsSync(target.path) ? fs.readFileSync(target.path, 'utf8').split('\n') : [];
      const after = u.content?.split('\n') ?? [];
      const removed = before.filter(l => !after.includes(l)).length;
      const added = after.filter(l => !before.includes(l)).length;
      return `${u.why ? `${u.why}\n\n` : ''}${u.delete ? `Removes \`${u.area}/${u.file}\`.` : `\`${u.area}/${u.file}\`: +${added} −${removed} lines. **Show diff** to read it before keeping.`}`;
    },
    keep: async i => keepUpdate(i, health),
    edit: async i => {
      const u = i.payload as KnowledgeUpdate;
      const target = fileIn(u.area, u.file);
      if (!target) { return false; }
      const tmp = nodePath.join(os.tmpdir(), `relay-proposed-${i.id}-${nodePath.basename(u.file)}`);
      fs.writeFileSync(tmp, u.delete ? '' : u.content ?? '');
      const left = fs.existsSync(target.path) ? vscode.Uri.file(target.path) : vscode.Uri.file(tmp);
      await vscode.commands.executeCommand('vscode.diff', left, vscode.Uri.file(tmp), `${u.area}/${u.file}: now ↔ proposed`);
      return false;
    },
  });
}

function keepUpdate(i: ReviewItem, health: KnowledgeHealthService): Promise<string | undefined> {
  const u = i.payload as KnowledgeUpdate;
  const target = fileIn(u.area, u.file);
  if (!target) { return Promise.resolve(`the folder ${u.area} or its file ${u.file} is gone.`); }
  if (u.delete) { fs.rmSync(target.path, { force: true }); } else {
    fs.mkdirSync(nodePath.dirname(target.path), { recursive: true });
    // notes.md stays a plain list; topic files record when they were verified
    const body = u.content!.trim() + '\n';
    fs.writeFileSync(target.path, nodePath.basename(target.path) === 'notes.md' ? body : withVerified(body, today()));
  }
  const area = projectAreas().find(a => a.name === u.area);
  if (area) { refreshContents(area.dir, area.scope, area.root); }
  health.clear(u.area, u.file);
  return Promise.resolve(undefined);
}

/** What the folder's owner is asked to do with the flagged items. */
export function refreshPrompt(area: { name: string; title: string; dir: string }, items: string[]): string {
  return [
    ...(items.length
      ? [`Refresh the knowledge folder "${area.title}" (${area.dir}). The free health check flagged these items as possibly out of date:`, '', ...items.map(t => `- ${t}`), '']
      : [`Refresh the knowledge folder "${area.title}". Check every topic file in "${area.title}" (${area.dir}) against the current codebase and sources:`, '']),
    'For each item, check it against the truth now: read the code it points to, and for sources look at what changed in the newer release (release notes, changelog, model card).',
    '- Still true: call mark_verified for that file.',
    '- Wrong or outdated: call propose_knowledge_update with the corrected whole file. Correct or delete the wrong statements; never leave an old statement next to a new one that contradicts it.',
    '  Point to the code as path:line rather than copying values the code holds, and give each source with the date you read it.',
    '- notes.md with many notes: fold the lasting ones into the topic files (propose_knowledge_update for each), then propose notes.md cleared to its heading.',
    'Do not edit the files yourself: I approve each change. End with a short list: what was still true, what you proposed to change, and anything you could not check.',
  ].join('\n');
}

/** `Relay: Refresh Knowledge…`: a folder's flagged items to its owner (else Researcher, else the default agent) in a new chat. */
export async function refreshKnowledge(health: KnowledgeHealthService, area?: string): Promise<void> {
  if (!health.list().length) { await health.check(); }
  const summary = health.summary();
  // (an area asked for by name is refreshed even with nothing flagged: every topic file is checked)
  if (!summary.length && !area) { void vscode.window.showInformationMessage('Relay: nothing in the knowledge folders looks out of date.'); return; }
  const chosen = area ?? (summary.length === 1 ? summary[0].area : (await vscode.window.showQuickPick(
    summary.map(s => ({ label: s.title, description: `${s.count} to check${s.owner ? ` · ${s.owner}` : ''}`, area: s.area })), { title: 'Refresh knowledge', placeHolder: 'Which folder?' }))?.area);
  if (!chosen) { return; }
  const a = projectAreas().find(x => x.name === chosen);
  if (!a) { return; }
  const items = health.list().filter(i => i.area === chosen).map(i => i.text);
  const defs = getAgentDefinitions();
  const agent = areaOwners().get(chosen)?.[0] ?? (defs.has('Researcher') ? 'Researcher' : [...defs.values()].find(d => d.isDefault)?.name);
  if (!agent) { void vscode.window.showInformationMessage('Relay: no agent to refresh it with.'); return; }
  await openChatAndSend(agent, refreshPrompt(a, items));
}
