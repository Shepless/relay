import type { Item } from '../../../src/shared/contracts/journal';

export type StepKind = 'run' | 'read' | 'edit' | 'know' | 'relay' | 'think';
export interface Step {
  id: string;
  kind: StepKind;
  /** In plain words: the agent's own one line for a command, or what Relay's tool did. */
  text: string;
  /** A file it read or changed, shown as code after the words. */
  path?: string;
  live: boolean;
}

/** What Relay's own tools did, when the agent gave no line of its own; read from the tool's input. */
// (Relay's tools as the AI tools name them: "mcp__relay__inbox", "Run mcp_relay_knowledge_get"; never a path in .relay/)
const RELAY_TOOL = /\bmcp_{1,2}relay_{1,2}(\w+)/;
/** Steps that are only an agent finding or ticking its own tools: not shown. */
const SILENT_TOOLS = /^(ToolSearch|TodoWrite|update_steps|Run update_steps)$/;

export function stepOf(item: Item, cwd: string | null, title: (item: Item) => string): Step | undefined {
  const live = item.payload.state === 'running' || item.payload.state === 'pending';
  if (item.kind === 'reasoning') {
    const text = typeof item.payload.text === 'string' ? item.payload.text.trim() : '';
    return text ? { id: item.itemId, kind: 'think', text, live: false } : undefined;
  }
  const raw = (item.payload.rawInput ?? {}) as Record<string, unknown>;
  const said = typeof raw.toolSummary === 'string' && raw.toolSummary.trim() ? raw.toolSummary.trim() : typeof raw.description === 'string' && raw.description.trim() ? raw.description.trim() : undefined;
  const name = String(item.payload.title ?? item.payload.runnerTool ?? '').split('\n')[0];
  if (SILENT_TOOLS.test(name) || SILENT_TOOLS.test(String(item.payload.runnerTool ?? ''))) {
    return undefined;
  }
  const relay = RELAY_TOOL.exec(name)?.[1];
  const toolKind = String(item.payload.toolKind ?? '');
  const kind: StepKind = relay ? (relay.startsWith('knowledge') ? 'know' : 'relay') : toolKind === 'read' || toolKind === 'search' || toolKind === 'fetch' ? 'read' : toolKind === 'edit' || toolKind === 'delete' || toolKind === 'move' ? 'edit' : 'run';
  const located = Array.isArray(item.payload.locations) ? (item.payload.locations as { path?: unknown }[]).find((location) => typeof location.path === 'string')?.path : undefined;
  const file = typeof located === 'string' ? located : name.startsWith('File ') ? name.slice(5) : undefined;
  const shown = file && cwd && file.startsWith(`${cwd.replace(/\/+$/, '')}/`) ? file.slice(cwd.replace(/\/+$/, '').length + 1) : file;
  if (said) {
    return { id: item.itemId, kind, text: said, live };
  }
  if (relay === 'knowledge_get' && typeof raw.pack === 'string') {
    return { id: item.itemId, kind, text: `Read ${raw.pack} knowledge`, live };
  }
  if (!relay && (kind === 'read' || kind === 'edit') && shown) {
    return { id: item.itemId, kind, text: kind === 'read' ? 'Read' : 'Edited', path: shown, live };
  }
  return { id: item.itemId, kind, text: title(item), live };
}

/** "12 commands · 4 files read · 3 knowledge": what a reply's work was, by kind. */
export function workCounts(steps: Step[]): string {
  const n = (kind: StepKind) => steps.filter((step) => step.kind === kind).length;
  const said = (count: number, one: string, many: string) => (count ? `${count} ${count === 1 ? one : many}` : '');
  return [said(n('run'), 'command', 'commands'), said(n('read'), 'file read', 'files read'), said(n('edit'), 'file edited', 'files edited'), n('know') ? `${n('know')} knowledge` : '', n('relay') ? `${n('relay')} in Relay` : ''].filter(Boolean).join(' · ');
}

/** "2m 44s", "50s". */
export function took(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
}

/** The file an agent showed the owner with Relay's "show a file", from that step; or undefined. */
/** The slice a call of Relay's slice_build started, by its plan's path: only one that went through (not refused). */
export function builtSlice(item: Item): string | undefined {
  if (item.kind !== 'tool_call' || item.payload.state !== 'completed') {
    return undefined;
  }
  const name = String(item.payload.title ?? item.payload.runnerTool ?? '');
  const raw = (item.payload.rawInput ?? {}) as Record<string, unknown>;
  return RELAY_TOOL.exec(name)?.[1] === 'slice_build' && typeof raw.slice === 'string' && raw.slice.trim() ? raw.slice.trim() : undefined;
}

export function shownFile(item: Item): string | undefined {
  if (item.kind !== 'tool_call') {
    return undefined;
  }
  const name = String(item.payload.title ?? item.payload.runnerTool ?? '');
  if (RELAY_TOOL.exec(name)?.[1] !== 'show_file') {
    return undefined;
  }
  const raw = (item.payload.rawInput ?? {}) as Record<string, unknown>;
  const path = typeof raw.path === 'string' ? raw.path : typeof raw.file === 'string' ? raw.file : undefined;
  return path?.trim() || undefined;
}
