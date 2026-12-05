import { useEffect, useState } from 'react';
import type { MilestoneRow } from '../../../src/shared/contracts/efficiency';
import type { Bridge } from '../bridge';
import { bridgeTo, closeBridge, type ProjectRow } from '../projects';

const VIEW = 'efficiency:milestones';
/** The key of the one project read over the main bridge when there is no project list. */
const MAIN = '\u0001main';

export interface EfficiencyRows {
  /** Every milestone of the projects in scope, the oldest finished first. */
  rows: MilestoneRow[];
  /** Names of the projects in scope that could not be read (their engine is down). */
  unread: string[];
  loading: boolean;
  /** The line to a project's engine, for what a later tab asks of it. */
  bridgeOf(projectId: string): Bridge | undefined;
}

/**
 * What each project in scope says its slices cost, one line per project as All Projects Home reads them (`bridgeTo`,
 * `closeBridge`). The page is the only opener of those lines. With no project list the one project is read over
 * `mainBridge`.
 */
export function useEfficiencyRows(projects: ProjectRow[] | undefined, scope: string, mainBridge: Bridge): EfficiencyRows {
  const listed = projects !== undefined && projects.length > 0;
  const inScope = listed ? projects.filter((row) => scope === 'all' || row.id === scope) : [];
  const readable = inScope.filter((row) => row.up && !row.problem).map((row) => row.id);
  const key = listed ? readable.join('\n') : MAIN;
  const [opened, setOpened] = useState<{ key: string; lines: Record<string, Bridge> }>({ key: '\0', lines: {} });
  const lines = opened.key === key ? opened.lines : {};
  const [got, setGot] = useState<Record<string, MilestoneRow[]>>({});
  useEffect(() => {
    const ids = listed ? (key ? key.split('\n') : []) : [MAIN];
    const mine: string[] = [];
    const stops: (() => void)[] = [];
    const next: Record<string, Bridge> = {};
    for (const id of ids) {
      const line = id === MAIN ? mainBridge : bridgeTo(id);
      if (!line) {
        continue;
      }
      if (id !== MAIN) {
        mine.push(id);
      }
      next[id] = line;
      const take = (value: unknown) => setGot((current) => ({ ...current, [id]: Array.isArray(value) ? (value as MilestoneRow[]) : [] }));
      const now = line.peekView?.(VIEW);
      if (now !== undefined) {
        take(now);
      }
      stops.push(line.watchView(VIEW, take));
    }
    setOpened({ key, lines: next });
    return () => {
      stops.forEach((stop) => stop());
      mine.forEach((id) => closeBridge(id));
    };
  }, [key, listed, mainBridge]);

  // (until its lines are opened, nothing is yet known to be unread)
  const settled = opened.key === key;
  const shown = (listed ? readable : [MAIN]).filter((id) => !settled || lines[id]);
  const rows = shown.flatMap((id) => got[id] ?? []).sort((a, b) => a.finishedAt - b.finishedAt);
  const unread = settled ? inScope.filter((row) => !lines[row.id]).map((row) => row.name) : [];
  const loading = !settled || shown.some((id) => got[id] === undefined);
  return { rows, unread, loading, bridgeOf: (projectId) => (listed ? lines[projectId] : mainBridge) };
}
