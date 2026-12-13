import type { RpcOutput, SliceId } from '@relay-v3/contract';
import { useCallback, useState } from 'react';

export type Diff = RpcOutput<'git.diff'>;
export type DiffFileData = Diff['files'][number];
export type DiffLineData = DiffFileData['hunks'][number]['lines'][number];

/** Which numbering a comment is anchored to: removed lines only have an old number, everything else a new one. */
export type Side = 'old' | 'new';

/** A run of lines in one file, on one side. `from <= to`. */
export interface Anchor {
  readonly path: string;
  readonly side: Side;
  readonly from: number;
  readonly to: number;
}

/** A comment the owner has written but not yet sent. */
export interface Draft extends Anchor {
  readonly id: string;
  readonly text: string;
}

/** The open composer: a new comment, or the edit of one (`editId`, whose draft stays untouched until it is submitted). */
export interface Composer extends Anchor {
  readonly editId?: string;
  readonly text: string;
}

/** The line a row stands for, or null for a row with no number on its own side. */
export function lineAnchor(line: DiffLineData): { readonly side: Side; readonly n: number } | null {
  if (line.kind === 'del') return line.oldLine === null ? null : { side: 'old', n: line.oldLine };
  return line.newLine === null ? null : { side: 'new', n: line.newLine };
}

export const covers = (anchor: Anchor, path: string, side: Side, n: number): boolean =>
  anchor.path === path && anchor.side === side && n >= anchor.from && n <= anchor.to;

/** A second line picked while a comment is open widens its range (on the same file and side); anything else leaves it. */
export function extend(anchor: Anchor, path: string, side: Side, n: number): Anchor {
  if (anchor.path !== path || anchor.side !== side) return anchor;
  return { ...anchor, from: Math.min(anchor.from, n), to: Math.max(anchor.to, n) };
}

/** `L84` or `L84–85`; a removed line says so. */
export function lineLabel({ side, from, to }: Anchor): string {
  const range = from === to ? `L${from}` : `L${from}–${to}`;
  return side === 'old' ? `${range} (removed)` : range;
}

export const diffTotals = (diff: Diff): string => `${diff.totalFiles} ${diff.totalFiles === 1 ? 'file' : 'files'}`;

/** The drafts as the one note that goes back to the builder, grouped by file in the order written. */
export function formatDrafts(drafts: readonly Draft[]): string {
  const byPath = new Map<string, Draft[]>();
  for (const draft of drafts) byPath.set(draft.path, [...(byPath.get(draft.path) ?? []), draft]);
  const files = [...byPath].map(([path, each]) => [path, ...each.map((draft) => `- ${lineLabel(draft)}: ${draft.text.trim()}`)].join('\n'));
  return ['Review comments on the diff:', ...files].join('\n\n');
}

const storageKey = (sliceId: SliceId): string => `relay:diff-drafts:${sliceId}`;

const isDraft = (value: unknown): value is Draft => {
  const draft = value as Partial<Draft> | null;
  return typeof draft === 'object' && draft !== null && typeof draft.id === 'string' && typeof draft.path === 'string' && typeof draft.text === 'string'
    && (draft.side === 'old' || draft.side === 'new') && typeof draft.from === 'number' && typeof draft.to === 'number';
};

function readDrafts(sliceId: SliceId): readonly Draft[] {
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(storageKey(sliceId)) ?? '[]');
    return Array.isArray(stored) ? stored.filter(isDraft) : [];
  } catch {
    return []; // unreadable storage or a payload from another version: start with none
  }
}

function writeDrafts(sliceId: SliceId, drafts: readonly Draft[]): void {
  try {
    if (drafts.length === 0) sessionStorage.removeItem(storageKey(sliceId));
    else sessionStorage.setItem(storageKey(sliceId), JSON.stringify(drafts));
  } catch {
    // storage full or blocked: the drafts live on in memory for this tab's session
  }
}

let counter = 0;
const nextId = (): string => `draft-${Date.now().toString(36)}-${(counter += 1)}`;

export interface Drafts {
  readonly drafts: readonly Draft[];
  readonly add: (anchor: Anchor, text: string) => void;
  readonly edit: (id: string, anchor: Anchor, text: string) => void;
  readonly remove: (id: string) => void;
  readonly clear: () => void;
}

/** A slice's drafts, kept in `sessionStorage` so a reload or a switch of tab does not lose them. */
export function useDrafts(sliceId: SliceId): Drafts {
  const [drafts, setDrafts] = useState<readonly Draft[]>(() => readDrafts(sliceId));
  const update = useCallback((change: (now: readonly Draft[]) => readonly Draft[]) => {
    setDrafts((now) => {
      const next = change(now);
      writeDrafts(sliceId, next);
      return next;
    });
  }, [sliceId]);
  // Write storage eagerly so an async resolve that settles after unmount still clears sent drafts.
  const clear = useCallback(() => {
    writeDrafts(sliceId, []);
    setDrafts([]);
  }, [sliceId]);
  return {
    drafts,
    add: (anchor, text) => update((now) => [...now, { path: anchor.path, side: anchor.side, from: anchor.from, to: anchor.to, id: nextId(), text }]),
    edit: (id, anchor, text) => update((now) => now.map((draft) =>
      (draft.id === id ? { ...draft, path: anchor.path, side: anchor.side, from: anchor.from, to: anchor.to, text } : draft))),
    remove: (id) => update((now) => now.filter((draft) => draft.id !== id)),
    clear,
  };
}
