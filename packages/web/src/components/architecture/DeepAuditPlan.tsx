// What a Deep audit will read and on which models, shown before anything is spent on it.
import type { RpcInput } from '@relay-v3/contract';
import { useCallback, useRef, useState, type ReactNode } from 'react';
import { Modal } from '../../ui/modal';
import { Button } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { ModelBadge } from '../relay/StepRunner';
import type { ArchitectureView } from './tone';

export type DeepPlan = NonNullable<ArchitectureView['deepPlan']>;
export type DeepPlanState =
  | { readonly status: 'planning' }
  | { readonly status: 'failed' }
  | { readonly status: 'shown'; readonly plan: DeepPlan };

const TITLES: Readonly<Record<DeepPlan['state'], string>> = {
  ready: 'Start this Deep audit?',
  confirm: 'Start this Deep audit?',
  blocked: "This Deep audit can't start",
  current: 'Already up to date',
};

/** Whether the owner may start what the plan describes. */
const startable = (plan: DeepPlan): boolean => (plan.state === 'ready' || plan.state === 'confirm') && plan.planId !== null;

function titleOf(state: DeepPlanState): string {
  if (state.status === 'planning') return 'Planning the Deep audit';
  if (state.status === 'failed') return "Couldn't plan the Deep audit";
  return TITLES[state.plan.state];
}

const Fact = ({ term, children }: { readonly term: string; readonly children: ReactNode }) => (
  <>
    <dt className="text-muted-foreground">{term}</dt>
    <dd className="m-0 flex min-w-0 items-center gap-1.5">{children}</dd>
  </>
);

const Model = ({ slot }: { readonly slot: NonNullable<DeepPlan['architect']> }) => (
  <ModelBadge model={slot.model} runner={slot.runner} effort={slot.effort ?? undefined} size={14} />
);

function Models({ architect, reader }: Pick<DeepPlan, 'architect' | 'reader'>) {
  if (!architect || !reader) return null;
  const same = architect.runner === reader.runner && architect.model === reader.model && architect.effort === reader.effort;
  if (same) return <Fact term="AI model"><Model slot={architect} /></Fact>;
  return (
    <>
      <Fact term="Architect"><Model slot={architect} /></Fact>
      <Fact term="Code readers"><Model slot={reader} /></Fact>
    </>
  );
}

function PlanBody({ plan }: { readonly plan: DeepPlan }) {
  const note = plan.state === 'current' ? 'The last Deep audit already covered this version of the code.' : plan.reason;
  return (
    <>
      {note && <p role={plan.state === 'current' ? undefined : 'alert'} className="m-0 text-muted-foreground wrap-anywhere">{note}</p>}
      {startable(plan) && (
        <dl className="m-0 grid grid-cols-[112px_minmax(0,1fr)] gap-x-3 gap-y-2 tabular-nums">
          <Fact term="Source files">{plan.files}</Fact>
          <Fact term="Folder groups">{plan.savedChunks > 0 ? `${plan.chunks} · ${plan.savedChunks} already saved` : plan.chunks}</Fact>
          <Models architect={plan.architect} reader={plan.reader} />
        </dl>
      )}
    </>
  );
}

interface PlanDialogProps {
  readonly state: DeepPlanState; readonly onStart: (planId: string) => void; readonly onRetry: () => void; readonly onClose: () => void;
}

function PlanActions({ state, onStart, onRetry, onClose }: PlanDialogProps) {
  const start = state.status === 'shown' && startable(state.plan) ? state.plan.planId : null;
  return (
    <div className="flex gap-2 border-t border-hairline px-4 py-3 max-md:pb-5 max-md:[&>button]:flex-1 md:justify-end">
      <Button onClick={onClose}>{state.status === 'shown' && start === null ? 'Close' : 'Cancel'}</Button>
      {state.status === 'failed' && <Button variant="primary" onClick={onRetry}>Try again</Button>}
      {start !== null && <Button variant="primary" onClick={() => onStart(start)}>Start Deep audit</Button>}
    </div>
  );
}

export function DeepAuditPlan({ state, ...actions }: Omit<PlanDialogProps, 'state'> & { readonly state: DeepPlanState | null }) {
  if (!state) return null;
  return (
    <Modal
      size="dialog" open onOpenChange={(open) => !open && actions.onClose()} title={titleOf(state)}
      description="What a Deep audit will read, and which AI models it uses" footer={<PlanActions state={state} {...actions} />}
    >
      <div className="flex flex-col gap-3 px-4 py-3 text-[13px] leading-5">
        {state.status === 'planning' && (
          <div aria-busy="true" className="flex flex-col gap-2">
            <span role="status" className="sr-only">Planning the Deep audit…</span>
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-4 w-1/2" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        )}
        {state.status === 'failed' && <p role="alert" className="m-0 text-muted-foreground">Relay couldn't check what the audit would read. Nothing was spent.</p>}
        {state.status === 'shown' && <PlanBody plan={state.plan} />}
      </div>
    </Modal>
  );
}

/** The plan of a Deep audit the engine refused to start, such as one that changed since it was shown. */
export const refusedPlanOf = ({ deepPlan, checking }: ArchitectureView): DeepPlan | null =>
  (!checking.active && deepPlan && checking.error?.slice(0, 240) === deepPlan.reason ? deepPlan : null);

/** The plan dialog in front of a Deep audit: a small plan starts itself, any other waits for the owner. */
export function useDeepPlan(act: (payload: RpcInput<'architecture.act'>) => Promise<ArchitectureView>, start: (planId: string) => void) {
  const [plan, setPlan] = useState<DeepPlanState | null>(null);
  /** A reply to a dialog since closed is dropped. */
  const asked = useRef(0);
  const request = useCallback(() => {
    const seq = ++asked.current;
    setPlan({ status: 'planning' });
    act({ op: 'planDeep' }).then(({ deepPlan }) => {
      if (seq !== asked.current) return;
      if (!deepPlan) setPlan({ status: 'failed' });
      else if (deepPlan.state === 'ready' && deepPlan.planId !== null) {
        setPlan(null);
        start(deepPlan.planId);
      } else setPlan({ status: 'shown', plan: deepPlan });
    }).catch(() => { if (seq === asked.current) setPlan({ status: 'failed' }); });
  }, [act, start]);
  const close = useCallback(() => {
    asked.current += 1;
    setPlan(null);
  }, []);
  return { plan, setPlan, request, close };
}
