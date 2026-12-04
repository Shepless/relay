import { useEffect, useRef, useState } from 'react';
import type { GitCommit } from '../../../src/shared/contracts/git';
import type { Bridge } from '../bridge';
import { useView } from '../views';

/** Which kind of branch a commit is on: the project's own (0), a milestone's (1), a slice's (2). */
export type Level = 0 | 1 | 2;

export interface PlacedCommit extends GitCommit {
  row: number;
  col: number;
  level: Level;
  /** A commit that merged another branch in. */
  merge: boolean;
  /** Which line it is on: commits of one branch share it. */
  chain: number;
}

export interface GraphEdge {
  from: { row: number; col: number };
  to: { row: number; col: number };
  level: Level;
  /** merge: the lower branch takes the other in (from a merge commit to the tip of what was merged). fork: a branch's first commit back to where it started. straight: along one branch. */
  kind: 'straight' | 'merge' | 'fork';
}

export interface GraphLayout {
  commits: PlacedCommit[];
  edges: GraphEdge[];
  cols: number;
}

/**
 * Where each commit goes in the picture of the project's branches. Newest first, one row each. The branch
 * checked out runs down the first column; a branch merged into it (a milestone's) is beside it, and a
 * branch merged into that (a slice's) beside that. A branch not merged yet is placed by its name. Two
 * branches side by side in time get columns of their own.
 */
export function layoutGraph(commits: GitCommit[]): GraphLayout {
  const row = new Map(commits.map((commit, index) => [commit.hash, index]));
  const chainOf = new Map<string, number>();
  const chains: { level: Level; first: number; last: number; col: number }[] = [];
  const levelByName = (refs: string[]): Level | undefined => (refs.some((ref) => ref.startsWith('slice/')) ? 2 : refs.some((ref) => ref.startsWith('milestone/')) ? 1 : undefined);
  /** A branch, followed from one commit back along first parents, as far as commits no other branch has claimed. */
  const follow = (start: string, level: Level, from: number): void => {
    const id = chains.length;
    const chain = { level, first: from, last: from, col: 0 };
    chains.push(chain);
    let at: string | undefined = start;
    // (as far as the next commit that another branch has claimed, or that is where another branch ends)
    while (at !== undefined && row.has(at) && !chainOf.has(at) && (at === start || !commits[row.get(at) as number].refs.length)) {
      chainOf.set(at, id);
      chain.last = row.get(at) as number;
      at = commits[chain.last].parents[0];
    }
    // (it runs on to where it started: the commit of another branch it grew from)
    if (at !== undefined && row.has(at)) {
      chain.last = Math.max(chain.last, (row.get(at) as number) - 1);
    }
  };
  // The branch checked out first: it is the project's own line, down the first column
  const head = commits.find((commit) => commit.head) ?? commits.find((commit) => levelByName(commit.refs) === undefined) ?? commits[0];
  if (head) {
    follow(head.hash, 0, row.get(head.hash) as number);
  }
  commits.forEach((commit, index) => {
    if (!chainOf.has(commit.hash)) {
      // (a branch's newest commit, reached from no merge above it: placed by its name)
      follow(commit.hash, levelByName(commit.refs) ?? 1, index);
    }
    const level = chains[chainOf.get(commit.hash) as number].level;
    for (const merged of commit.parents.slice(1)) {
      if (row.has(merged) && !chainOf.has(merged)) {
        follow(merged, Math.min(2, level + 1) as Level, index);
      }
    }
  });
  // Columns: the first branch of the project's own level keeps column 0; every other takes the first column, at or past its level, free for all its rows
  const taken: { first: number; last: number }[][] = [];
  chains.forEach((chain, id) => {
    let col = chain.level === 0 && !chains.slice(0, id).some((other) => other.level === 0) ? 0 : Math.max(1, chain.level);
    while ((taken[col] ?? []).some((other) => chain.first <= other.last && other.first <= chain.last)) {
      col++;
    }
    chain.col = col;
    (taken[col] ??= []).push({ first: chain.first, last: chain.last });
  });
  const placed = commits.map((commit, index): PlacedCommit => {
    const chain = chains[chainOf.get(commit.hash) as number];
    return { ...commit, row: index, col: chain.col, level: chain.level, merge: commit.parents.length > 1, chain: chainOf.get(commit.hash) as number };
  });
  const edges: GraphEdge[] = [];
  for (const commit of placed) {
    commit.parents.forEach((parent, index) => {
      const to = row.has(parent) ? placed[row.get(parent) as number] : undefined;
      if (!to) {
        return;
      }
      const kind = to.col === commit.col ? 'straight' : index > 0 ? 'merge' : 'fork';
      edges.push({ from: { row: commit.row, col: commit.col }, to: { row: to.row, col: to.col }, level: kind === 'merge' ? to.level : commit.level, kind });
    });
  }
  return { commits: placed, edges, cols: Math.max(1, ...chains.map((chain) => chain.col + 1)) };
}

const ROW = 34;
const COL = 20;
const LEFT = 14;
const NARROW_PX = 900;
const LEVEL_WORD: Record<Level, string> = { 0: 'Your branch', 1: 'A milestone', 2: 'A slice' };

function useNarrow(override?: boolean): boolean {
  const [narrow, setNarrow] = useState(() => (typeof window !== 'undefined' ? window.innerWidth < NARROW_PX : false));
  useEffect(() => {
    if (override !== undefined || typeof window === 'undefined') {
      return;
    }
    const update = () => setNarrow(window.innerWidth < NARROW_PX);
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [override]);
  return override ?? narrow;
}

function refLevel(ref: string, head?: boolean): Level {
  if (head) {
    return 0;
  }
  return ref.startsWith('slice/') ? 2 : ref.startsWith('milestone/') ? 1 : 0;
}

function branchPills(commits: GitCommit[]): { ref: string; level: Level; head: boolean }[] {
  const seen = new Set<string>();
  const pills: { ref: string; level: Level; head: boolean }[] = [];
  for (const commit of commits) {
    for (const ref of commit.refs) {
      if (seen.has(ref)) {
        continue;
      }
      seen.add(ref);
      pills.push({ ref, level: refLevel(ref, commit.head && ref === commit.refs[0]), head: !!commit.head && ref === commit.refs[0] });
    }
  }
  return pills;
}

function ago(at: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  return minutes < 1 ? 'just now' : minutes < 60 ? `${minutes}m ago` : minutes < 60 * 24 ? `${Math.floor(minutes / 60)}h ago` : `${Math.floor(minutes / (60 * 24))}d ago`;
}

/** A commit's own words, with git's wording for "the other branch was brought in first" put plainly. */
export function plainSubject(subject: string): string {
  const brought = /^Merge (?:commit|branch) '([^']+)' into (.+)$/.exec(subject);
  return brought ? `Brought up to date with what was merged before it (${brought[2]})` : subject;
}

/** The project's branches as lines and nodes: each commit a node on its branch's line, merges joining the lines. */
export function GitGraphView({ commits, now, selected, onPick, compact }: { commits: GitCommit[]; now: number; /** The commit whose detail is shown beside the picture. */ selected?: string; onPick?(hash: string): void; /** Hides commit SHAs (used automatically on narrow viewports so commit messages stay legible). */ compact?: boolean }) {
  const hideHash = useNarrow(compact);
  const layout = layoutGraph(commits);
  const pills = branchPills(commits);
  const x = (col: number) => LEFT + col * COL;
  const y = (row: number) => row * ROW + ROW / 2;
  const width = LEFT + layout.cols * COL + 6;
  const path = (edge: GraphEdge): string => {
    const [x1, y1, x2, y2] = [x(edge.from.col), y(edge.from.row), x(edge.to.col), y(edge.to.row)];
    if (edge.kind === 'straight') {
      return `M${x1} ${y1}V${y2}`;
    }
    // (a merge leaves the merge commit and bends into the other branch's line; a branch's start runs down its own line and bends back to where it grew from)
    return edge.kind === 'merge' ? `M${x1} ${y1}C${x1} ${y1 + ROW * 0.7} ${x2} ${y1 + ROW * 0.3} ${x2} ${y1 + ROW}V${y2}` : `M${x1} ${y1}V${y2 - ROW}C${x1} ${y2 - ROW * 0.3} ${x2} ${y2 - ROW * 0.7} ${x2} ${y2}`;
  };
  if (!commits.length) {
    return <p className="sp-note">Nothing has been committed in this project yet.</p>;
  }
  return (
    <div className="gg" style={{ maxWidth: '100%', overflowX: 'hidden' }}>
      {pills.length ? (
        <div className="k-line gg-branches" role="list" aria-label="Branches" style={{ flexWrap: 'wrap', gap: 6, marginBottom: 10 }}>
          {pills.map((pill) => (
            <span
              key={pill.ref}
              role="listitem"
              className="k-chip"
              style={{
                maxWidth: '100%',
                minWidth: 0,
                overflow: 'hidden',
                border: '1px solid var(--k-line)',
                background: 'var(--k-card)',
                color: 'var(--k-fg)',
                borderRadius: 'var(--k-r-pill)',
                padding: '2px 10px',
                fontWeight: 500,
              }}
            >
              <i className={`gg-dot gg-l${pill.level}`} style={{ flex: 'none' }} aria-hidden="true" />
              <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {pill.head ? `${pill.ref} · your branch` : pill.ref}
              </span>
            </span>
          ))}
        </div>
      ) : null}
      <div className="gg-legend" style={{ flexWrap: 'wrap' }}>
        {([0, 1, 2] as Level[]).map((level) => (
          <span key={level}>
            <i className={`gg-dot gg-l${level}`} aria-hidden="true" /> {LEVEL_WORD[level]}
          </span>
        ))}
        <span>
          <i className="gg-dot gg-merge" aria-hidden="true" /> A merge
        </span>
      </div>
      <div className="gg-body" style={{ height: layout.commits.length * ROW }}>
        <svg className="gg-lines" width={width} height={layout.commits.length * ROW} aria-hidden="true">
          {layout.edges.map((edge, index) => (
            <path key={index} d={path(edge)} className={`gg-edge gg-l${edge.level}`} />
          ))}
          {layout.commits.map((commit) => (
            <circle key={commit.hash} cx={x(commit.col)} cy={y(commit.row)} r={commit.merge ? 5.5 : 4} className={`gg-node gg-l${commit.level}${commit.merge ? ' gg-merge' : ''}`} />
          ))}
        </svg>
        <ol className="gg-rows" style={{ paddingLeft: width + 6 }}>
          {layout.commits.map((commit) => (
            <li
              key={commit.hash}
              className={`gg-row${/^Relay\b/.test(commit.subject) ? ' gg-own' : ''}${commit.merge ? ' gg-is-merge' : ''}${selected === commit.hash ? ' gg-current' : ''}${onPick ? ' gg-pick' : ''}`}
              style={{ height: ROW, minWidth: 0 }}
              title={`${commit.subject}\n${commit.hash}`}
              {...(onPick ? { role: 'button', tabIndex: 0, 'aria-current': selected === commit.hash ? ('true' as const) : undefined, onClick: () => onPick(commit.hash), onKeyDown: (event) => (event.key === 'Enter' || event.key === ' ') && (event.preventDefault(), onPick(commit.hash)) } : {})}
            >
              {hideHash
                ? null
                : commit.refs.map((ref) => (
                    <span key={ref} className={`gg-ref gg-l${ref.startsWith('slice/') ? 2 : ref.startsWith('milestone/') ? 1 : 0}`}>
                      {ref}
                    </span>
                  ))}
              <span className="gg-subject">{plainSubject(commit.subject)}</span>
              {hideHash ? null : <code className="gg-hash">{commit.hash.slice(0, 7)}</code>}
              <span className="gg-when">{ago(commit.at, now)}</span>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}

/** The picture, kept fresh: read again when Relay records something with git, and every few seconds. */
/**
 * Which slice or milestone each commit belongs to, where that can be told: the commit that merged a slice
 * (or a milestone) and the commits of the branch it merged; and the commits of a branch still open, by
 * its name. `merges`: each slice's and milestone's merge commit, as recorded (a short id).
 */
export function ownersOf(commits: GitCommit[], merges: { commit: string; owner: string }[], branches: { ref: string; owner: string }[]): Map<string, string> {
  const layout = layoutGraph(commits);
  const byHash = new Map(layout.commits.map((commit) => [commit.hash, commit]));
  const owners = new Map<string, string>();
  const along = (chain: number, owner: string) => layout.commits.filter((commit) => commit.chain === chain && !owners.has(commit.hash)).forEach((commit) => owners.set(commit.hash, owner));
  for (const { commit: short, owner } of merges) {
    const merge = layout.commits.find((commit) => short.length >= 7 && commit.hash.startsWith(short));
    if (!merge) {
      continue;
    }
    owners.set(merge.hash, owner);
    // (the branch it merged in: its second parent's line)
    const merged = merge.parents[1] ? byHash.get(merge.parents[1]) : undefined;
    if (merged && merged.chain !== merge.chain) {
      along(merged.chain, owner);
    }
  }
  for (const { ref, owner } of branches) {
    const tip = layout.commits.find((commit) => commit.refs.includes(ref));
    if (tip) {
      along(tip.chain, owner);
    }
  }
  return owners;
}

export function GitGraph({ bridge, now, selected, onPick, onCommits, compact }: { bridge: Bridge; now: number; selected?: string; onPick?(hash: string): void; /** Told the commits it shows, each time they are read. */ onCommits?(commits: GitCommit[]): void; compact?: boolean }) {
  const commits = useView<GitCommit[]>(bridge, 'gitGraph');
  // (whoever shows the branches is told the commits each time they change)
  const told = useRef(onCommits);
  told.current = onCommits;
  useEffect(() => void (commits && told.current?.(commits)), [commits]);
  return commits ? <GitGraphView commits={commits} now={now} selected={selected} onPick={onPick} compact={compact} /> : <p className="sp-note">Reading the branches…</p>;
}
