import { stepTitle } from '../../shared/steps';
import { previewOf } from '../../shared/blobRef';
import type { ActivityEntry, ActivityPart, FileHistoryRow } from '../../shared/contracts/slices';
import type { Item } from '../../shared/contracts/journal';
import { isWorking } from '../activity';
import type { FileChanges } from '../slices/FileChanges';
import type { SliceRecords } from '../slices/SliceRecords';
import type { JournalStore } from '../store/JournalStore';
import type { OrchestrationStore } from '../store/OrchestrationStore';
import { activityOf as doingOf } from './dashboard';

export interface ActivityDeps {
  store: OrchestrationStore;
  journal: JournalStore;
  sliceRecords: SliceRecords;
  fileChanges: FileChanges;
}

export type Actor = ActivityEntry['actors'][number];

export const RELAY: Actor = { name: 'Relay', sessionId: null };
export const words = (text: string): ActivityPart => ({ words: text });
export const name = (text: string): ActivityPart => ({ name: text });
export const plainOf = (parts: ActivityPart[]) => parts.map((part) => ('words' in part ? part.words : 'name' in part ? part.name : 'code' in part ? part.code : 'commit' in part ? part.commit : `+${part.added} −${part.removed}`)).join('');
export const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
export const firstLine = (text: string) => text.split('\n').find((line) => line.trim())?.trim() ?? '';

/** The first line of a slice's Activity, the same whichever way it is built: the plan it was built from, as written, with how many checks. */
export function planTaken(at: number, plan: { text: string; checks: number }): ActivityEntry {
  const parts = [words(`took the plan as written${plan.checks ? ` · ${plan.checks} check${plan.checks === 1 ? '' : 's'}` : ''}`)];
  return { at, step: 'Plan', try: 1, kind: 'plan', actors: [RELAY], parts, text: plainOf(parts), detail: plan.text.trim() ? { text: plan.text } : null, links: {} };
}

/** A task's files, each once: its lines over the task's turns, and its reason (null: none given). */
export function changedBy(fileChanges: FileChanges, runId: string, taskId: string): { path: string; added: number; removed: number; why: string | null }[] {
  const byPath = new Map<string, { path: string; added: number; removed: number; why: string | null }>();
  for (const row of fileChanges.ofRun(runId).filter((one) => one.taskId === taskId)) {
    const file = byPath.get(row.path) ?? { path: row.path, added: 0, removed: 0, why: null };
    file.added += row.added;
    file.removed += row.removed;
    file.why = row.why ?? file.why;
    byPath.set(row.path, file);
  }
  return [...byPath.values()];
}

/** One step behind an entry, in a few words: a file read, or a command run. */
export function everyStep(item: Item, cwd: string | null): { parts: ActivityPart[]; path?: string } {
  const base = (cwd ?? '').replace(/\/+$/, '');
  const inside = (file: string) => (base && file.startsWith(`${base}/`) ? file.slice(base.length + 1) : file);
  const located = Array.isArray(item.payload.locations) ? (item.payload.locations as { path?: unknown }[]).find((one) => typeof one.path === 'string')?.path : undefined;
  const raw = (item.payload.rawInput ?? {}) as { command?: unknown };
  // (a command over 64 KB is in a file: its first line is in the start the row keeps)
  const command = previewOf(raw.command);
  if (item.payload.toolKind === 'execute' && typeof command === 'string' && command.trim()) {
    return { parts: [words('ran '), { code: firstLine(command) }] };
  }
  if (typeof located === 'string' && item.payload.toolKind !== 'execute') {
    return { parts: [words('read '), { code: inside(located) }], path: inside(located) };
  }
  return { parts: [words(lowerFirst(inside(stepTitle(item)).replace(new RegExp(`${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`, 'g'), '')))] };
}

/**
 * What a slice's agent at work is doing this minute: "<Agent>: <its latest step>", the one rule for the live line on
 * Home's Working rows and on the Board's cards (stage 3 decision 3). The agent is the one given a task in the job
 * that is in the middle of a reply (else the agent in charge, when it is); its step is the latest tool it used in
 * that reply, as its chat words it, or what the chat says it is doing when it has used none yet. Null when no
 * agent of the job is replying.
 */
export function liveStep(deps: Pick<ActivityDeps, 'store' | 'journal'>, runId: string): string | null {
  const { store, journal } = deps;
  const run = store.getRun(runId);
  if (!run) {
    return null;
  }
  const candidates = [
    ...store
      .listRunDispatches(runId)
      .filter((go) => isWorking(go) && !!go.sessionId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((go) => go.sessionId as string),
    run.coordinatorSessionId,
  ];
  for (const id of candidates) {
    const session = journal.getSession(id);
    const turn = journal.runningTurn(id);
    if (!session || !turn) {
      continue;
    }
    const items = journal.listTurnItems(turn.id);
    const tool = items.filter((item) => item.kind === 'tool_call' && !item.hidden).at(-1);
    const base = (session.cwd ?? '').replace(/\/+$/, '');
    const said = tool ? firstLine(stepTitle(tool)).split(`${base}/`).join('') : doingOf(session, [turn], items).activity;
    return `${session.agentName}: ${said.length > 80 ? `${said.slice(0, 79)}…` : said}`;
  }
  return null;
}

/** Every recorded change to a file of a project, newest first: which slice and job, the agent, the try, its lines and why. */
export function fileHistory(deps: Pick<ActivityDeps, 'fileChanges' | 'store'> & { specOf(sliceId: string): string | undefined }, project: string, file: string): FileHistoryRow[] {
  return deps.fileChanges.ofPath(project, file).map((row) => ({
    specPath: row.sliceId ? (deps.specOf(row.sliceId) ?? null) : null,
    runId: row.runId,
    agent: row.agent,
    try: deps.fileChanges.tryOf(row.runId, row.at),
    added: row.added,
    removed: row.removed,
    why: row.why,
    at: row.at,
  }));
}
