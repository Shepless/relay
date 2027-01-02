import type { RpcOutput } from '@relay-v3/contract';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export type Diff = RpcOutput<'git.diff'>;
export type DiffFileData = Diff['files'][number];
export type DiffLineData = DiffFileData['hunks'][number]['lines'][number];

/** `file` with the next page of its lines: a hunk the page break cut is joined again. */
export function appendPage(file: DiffFileData, page: DiffFileData): DiffFileData {
  const hunks = [...file.hunks];
  for (const hunk of page.hunks) {
    const last = hunks[hunks.length - 1];
    if (last?.header === hunk.header) hunks[hunks.length - 1] = { ...last, lines: [...last.lines, ...hunk.lines] };
    else hunks.push(hunk);
  }
  const { nextLine: _read, ...whole } = file;
  return { ...whole, hunks, ...(page.nextLine === undefined ? {} : { nextLine: page.nextLine }) };
}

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

/** What a comment shows as in Lead Chat's composer: `src/a.ts:L84–85`. */
export const chipLabel = (anchor: Anchor): string => `${anchor.path}:${lineLabel(anchor)}`;

export const diffTotals = (diff: Diff): string => `${diff.totalFiles} ${diff.totalFiles === 1 ? 'file' : 'files'}`;

/** The drafts as the one note that goes back to the builder, grouped by file in the order written. */
export function formatDrafts(drafts: readonly Draft[]): string {
  const byPath = new Map<string, Draft[]>();
  for (const draft of drafts) byPath.set(draft.path, [...(byPath.get(draft.path) ?? []), draft]);
  const files = [...byPath].map(([path, each]) => [path, ...each.map((draft) => `- ${lineLabel(draft)}: ${draft.text.trim()}`)].join('\n'));
  return ['Review comments on the diff:', ...files].join('\n\n');
}

/**
 * The files read one at a time with `Load diff`, held by the screen that owns the diff so the inline list and the full-screen
 * modal show and search the same lines. A new diff revision drops them: they were read against the old one.
 */
export interface FullFiles {
  /** The diff's files, each replaced by its own read once loaded. */
  readonly files: readonly DiffFileData[];
  readonly onLoaded: (file: DiffFileData) => void;
}

export function useFullFiles(diff: Diff): FullFiles {
  const [state, setState] = useState<{ readonly basis: Diff; readonly byPath: Readonly<Record<string, DiffFileData>> }>({ basis: diff, byPath: {} });
  const byPath = state.basis === diff ? state.byPath : null;
  // a read started on an older revision can settle after a newer one is shown: it is dropped, never let reset the basis
  const latest = useRef(diff);
  useEffect(() => { latest.current = diff; }, [diff]);
  const onLoaded = useCallback((file: DiffFileData) => {
    if (latest.current !== diff) return;
    setState((now) => ({ basis: diff, byPath: { ...(now.basis === diff ? now.byPath : {}), [file.path]: file } }));
  }, [diff]);
  const files = useMemo(() => (byPath === null ? diff.files : diff.files.map((file) => byPath[file.path] ?? file)), [diff.files, byPath]);
  return { files, onLoaded };
}

/** The files opened in each diff read, so that a switch of tab keeps them and a new revision starts over. */
const viewedBy = new WeakMap<Diff, ReadonlySet<string>>();

export function useViewed(diff: Diff) {
  const [, bump] = useState(0);
  const onViewed = useCallback((path: string) => {
    const now = viewedBy.get(diff);
    if (now?.has(path)) return;
    viewedBy.set(diff, new Set(now).add(path));
    bump((n) => n + 1);
  }, [diff]);
  return { viewed: viewedBy.get(diff) ?? new Set<string>(), onViewed };
}

const storageKey = (scope: string): string => `relay:diff-drafts:${scope}`;

export const isDraft = (value: unknown): value is Draft => {
  const draft = value as Partial<Draft> | null;
  return typeof draft === 'object' && draft !== null && typeof draft.id === 'string' && typeof draft.path === 'string' && typeof draft.text === 'string'
    && (draft.side === 'old' || draft.side === 'new') && typeof draft.from === 'number' && typeof draft.to === 'number';
};

function readDrafts(scope: string): readonly Draft[] {
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(storageKey(scope)) ?? '[]');
    return Array.isArray(stored) ? stored.filter(isDraft) : [];
  } catch {
    return []; // unreadable storage or a payload from another version: start with none
  }
}

function writeDrafts(scope: string, drafts: readonly Draft[]): void {
  try {
    if (drafts.length === 0) sessionStorage.removeItem(storageKey(scope));
    else sessionStorage.setItem(storageKey(scope), JSON.stringify(drafts));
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

/** The drafts of one slice or release (`scope`), kept in `sessionStorage` so a reload or a switch of tab does not lose them. */
export function useDrafts(scope: string): Drafts {
  const [drafts, setDrafts] = useState<readonly Draft[]>(() => readDrafts(scope));
  const update = useCallback((change: (now: readonly Draft[]) => readonly Draft[]) => {
    setDrafts((now) => {
      const next = change(now);
      writeDrafts(scope, next);
      return next;
    });
  }, [scope]);
  // Write storage eagerly so an async resolve that settles after unmount still clears sent drafts.
  const clear = useCallback(() => {
    writeDrafts(scope, []);
    setDrafts([]);
  }, [scope]);
  return {
    drafts,
    add: (anchor, text) => update((now) => [...now, { path: anchor.path, side: anchor.side, from: anchor.from, to: anchor.to, id: nextId(), text }]),
    edit: (id, anchor, text) => update((now) => now.map((draft) =>
      (draft.id === id ? { ...draft, path: anchor.path, side: anchor.side, from: anchor.from, to: anchor.to, text } : draft))),
    remove: (id) => update((now) => now.filter((draft) => draft.id !== id)),
    clear,
  };
}
