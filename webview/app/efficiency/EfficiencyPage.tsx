import { useMemo } from 'react';
import type { Bridge } from '../bridge';
import { ActionBar, PageTitle } from '../inside';
import { Select, Tabs } from '../kit';
import type { ProjectRow } from '../projects';
import type { EfficiencyRoute, EfficiencyTab, RelayRoute } from '../shell/routes';
import { Reports } from './Reports';
import { Trends } from './Trends';
import { useEfficiencyRows } from './useEfficiency';

const TABS: { id: EfficiencyTab; label: string }[] = [
  { id: 'trends', label: 'Trends' },
  { id: 'reports', label: 'Reports' },
];

/**
 * What the slices cost, across every project or one: a project filter and the Trends and Reports tabs. The tab and the
 * project are in the address (the `efficiency` route), so Back and a shared link return to them.
 */
export function EfficiencyPage({ route, projects, bridge, onRoute }: { route: EfficiencyRoute; projects: ProjectRow[] | undefined; bridge: Bridge; onRoute(next: RelayRoute): void }) {
  const data = useEfficiencyRows(projects, route.scope, bridge);
  const options = useMemo(() => [{ value: 'all', label: 'All projects' }, ...(projects ?? []).map((row) => ({ value: row.id, label: row.name }))], [projects]);
  return (
    <div className="ef-page">
      <PageTitle>Efficiency</PageTitle>
      <ActionBar>
        {projects?.length ? <Select label="Project" value={route.scope} options={options} onChange={(scope) => onRoute({ kind: 'efficiency', tab: route.tab, scope })} /> : null}
      </ActionBar>
      <Tabs label="Efficiency" tabs={TABS} value={route.tab} onChange={(tab) => onRoute({ ...route, tab, report: undefined })} />
      {data.unread.length ? <p className="ef-unread">Not read: {data.unread.join(', ')}</p> : null}
      {route.tab === 'reports' ? <Reports data={data} route={route} projects={projects} onRoute={onRoute} /> : <Trends data={data} />}
    </div>
  );
}
