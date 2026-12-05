import type { Bridge } from '../bridge';
import { ListDetail, Spinner } from '../kit';
import type { ProjectRow } from '../projects';
import type { EfficiencyRoute, RelayRoute } from '../shell/routes';
import { MilestonePanel, trendsOf } from './MilestonePanel';
import { Report } from './Report';
import { SliceUsage } from './SliceUsage';
import { useSliceUsage } from './useSliceUsage';
import { useReport } from './useReport';
import type { EfficiencyRows } from './useEfficiency';

const HERE: EfficiencyRoute = { kind: 'efficiency', tab: 'reports', scope: 'all' };
const fileOf = (specPath: string): string => specPath.replace(/\\/g, '/').split('/').pop() ?? specPath;

function UsageBody({ bridge, specPath, merged }: { bridge: Bridge; specPath: string; merged: boolean }) {
  return <SliceUsage usage={useSliceUsage(bridge, specPath)} merged={merged} />;
}

/**
 * The reports tab: milestones newest first on the left, the chosen one's report on the right (the newest when the
 * address names none), and a slice's usage in the slide drawer. The choice is in the address (`route.report`).
 */
export function Reports({ data, route = HERE, projects, onRoute }: { data: EfficiencyRows; route?: EfficiencyRoute; projects?: ProjectRow[]; onRoute?(next: RelayRoute): void }) {
  const named = route.report;
  const rows = data.rows;
  const index = named ? rows.findIndex((row) => row.projectId === named.projectId && row.milestoneId === named.milestoneId) : rows.length - 1;
  const row = rows[index];
  const report = useReport(row ? data.bridgeOf(row.projectId) : undefined, row?.milestoneId);
  if (data.loading) {
    return (
      <p className="ef-note" role="status">
        <Spinner /> Reading…
      </p>
    );
  }
  if (!rows.length) {
    return <p className="ef-note">No finished work yet.</p>;
  }
  const stale = !!named && !row;
  const go = (report: EfficiencyRoute['report']) => onRoute?.({ ...route, report });
  const projectOf = (id: string) => projects?.find((p) => p.id === id) ?? { id, name: id };
  const slice = row && named?.slice ? report?.slices.find((s) => fileOf(s.specPath) === named.slice) : undefined;
  const bridge = row ? data.bridgeOf(row.projectId) : undefined;
  return (
    <ListDetail
      label="Milestones"
      list={rows
        .map((r, i) => (
          <MilestonePanel key={`${r.projectId}:${r.milestoneId}`} row={r} project={projectOf(r.projectId)} trends={trendsOf(rows, i)} current={i === index} onPick={() => go({ projectId: r.projectId, milestoneId: r.milestoneId })} />
        ))
        .reverse()}
      chosen={!!named}
      backLabel="All milestones"
      onBack={() => go(undefined)}
      drawer={
        row && slice && bridge
          ? {
              key: slice.specPath,
              label: `${row.tag} · ${slice.sliceId} ${slice.title}`,
              onClose: () => go({ projectId: row.projectId, milestoneId: row.milestoneId }),
              children: () => (
                <div className="rp-drawer">
                  <h2>
                    {row.tag} · {slice.sliceId}
                    <span>{slice.title}</span>
                  </h2>
                  <UsageBody bridge={bridge} specPath={slice.specPath} merged={row.allMerged} />
                  <button type="button" className="rp-open" onClick={() => onRoute?.({ kind: 'project', projectId: row.projectId, section: 'roadmap', drawer: { kind: 'slice', specPath: slice.specPath, tab: 'usage' } })}>
                    Open the slice
                  </button>
                </div>
              ),
            }
          : null
      }
    >
      {stale ? <p className="ef-note">That milestone is not in the list.</p> : null}
      {row ? <Report row={row} trends={trendsOf(rows, index)} report={report} onSlice={(specPath) => go({ projectId: row.projectId, milestoneId: row.milestoneId, slice: fileOf(specPath) })} /> : null}
    </ListDetail>
  );
}
