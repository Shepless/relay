import type { StepSlotConfig, Workflow } from '@relay-v3/contract';
import type { ReactNode } from 'react';
import { openSettings } from '../../layouts/nav';
import { useLastReady, useView } from '../../transport/react';
import { Skeleton } from '../relay/Extras';
import { Icon } from '../relay/Icon';
import { formatEffortName, formatModelName } from '../relay/StepRunner';
import { HomeTile } from './HomeTile';

const WORKFLOWS_VIEW = { name: 'workflows' } as const;
const INTEGRATIONS_VIEW = { name: 'integrations' } as const;

const slotName = ({ model, effort }: StepSlotConfig): string => {
  const shownEffort = effort === undefined || effort === 'default' ? '' : effort === 'medium' ? 'Med' : formatEffortName(effort);
  return [formatModelName(model), shownEffort].filter(Boolean).join(' · ');
};

/** The primary build → review models of the `feature` workflow. */
function deliveryRoute(feature: Workflow | undefined): string {
  if (feature === undefined) return 'No feature workflow';
  const route = (['agent', 'review'] as const).flatMap((type) => {
    const step = feature.steps.find((each) => each.enabled && each.step_type === type);
    if (step === undefined) return [];
    const slot = step.models[0];
    return [slot === undefined ? 'No model picked' : slotName(slot)];
  });
  return route.join(' → ') || 'No model steps';
}

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** A view's value as one line: a grey bar while it is asked, a plain failure if it never answered. */
function useLine<V>(entry: { readonly status: string }, value: V | null, say: (value: V) => string) {
  if (value !== null) return say(value);
  if (entry.status === 'error') return <span role="alert" className="text-destructive">Couldn’t load</span>;
  return <Skeleton className="mt-1 h-2.5 w-3/4" />;
}

function SetupRow({ title, children, onClick }: { readonly title: string; readonly children: ReactNode; readonly onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="flex min-h-13 flex-1 cursor-pointer touch-row items-center gap-2 rounded-md px-2.5 py-1.5 text-left hover:bg-secondary focus-visible:outline-2 focus-visible:outline-primary">
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-[13px] font-medium">{title}</span>
        <span className="text-xs text-muted-foreground tabular-nums wrap-anywhere">{children}</span>
      </span>
      <Icon name="chevron-right" size={14} className="text-muted-foreground" />
    </button>
  );
}

/** What every project inherits from the host: the default delivery route, connections and house rules. */
export function GlobalSetupTile({ className }: { readonly className?: string }) {
  const workflows = useView(WORKFLOWS_VIEW);
  const integrations = useView(INTEGRATIONS_VIEW);
  const delivery = useLine(workflows, useLastReady(workflows), ({ workflows: rows }) =>
    deliveryRoute(rows.find((row) => row.workflow.slug === 'feature')?.workflow));
  const connections = useLine(integrations, useLastReady(integrations), ({ connections: all, mcpServers }) => {
    const registries = all.filter((each) => each.integrationKey === 'docker-registry').length;
    return `${plural(registries, 'registry', 'registries')} · ${plural(mcpServers.length, 'agent tool', 'agent tools')}`;
  });
  return (
    <HomeTile title="Global setup" className={className ?? ''}>
      <div className="-mx-2.5 -mb-1.5 flex flex-1 flex-col">
        <SetupRow title="Default delivery" onClick={() => openSettings('workflows')}>{delivery}</SetupRow>
        <SetupRow title="Connections" onClick={() => openSettings('connections')}>{connections}</SetupRow>
        <SetupRow title="House rules" onClick={() => openSettings('general', 'rules')}>Apply to every project</SetupRow>
      </div>
    </HomeTile>
  );
}
