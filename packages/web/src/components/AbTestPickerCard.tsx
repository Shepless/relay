import { ABTEST_MAX_SLICES, type AbTestCandidate, type AbTestCard, type RpcInput, type SliceId, type Workflow } from '@relay-v3/contract';
import { useEffect, useMemo, useState } from 'react';
import { Checkbox } from '../ui/checkbox';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { CardAction } from './BtwCard';
import { DEFAULT_ROUTE } from './lead-chat-state';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { Panel, PanelRow } from './relay/Panel';
import { SegmentedControl } from './relay/SegmentedControl';
import { isEffort, ModelPicker, type LeadRoute, type Provider } from './ModelPicker';
import { messageOf } from '../transport/error';

type Step = AbTestCard['stepName'];

/** What a replay is asked to run: the workflow step, the challenger route and the slices (none: the engine takes the latest). */
export type AbTestStart = Omit<Extract<RpcInput<'pipeline.abTest'>, { op: 'start' }>, 'op' | 'sessionId' | 'initiatedBy'>;

interface AbTestPickerCardProps {
  /** The delivery workflows in effect for the project; null until read. */
  readonly workflows: readonly Workflow[] | null;
  readonly providers: readonly Provider[];
  /** The challenger picker opened or closed: while open, the screen reads the models it does not have yet. */
  readonly onPickerOpenChange: (open: boolean) => void;
  /** Slices `@`-mentioned with the command: ticked once they turn out to be replayable. */
  readonly mentioned: readonly SliceId[];
  /** The slices `workflowSlug`'s `stepName` can replay (`pipeline.abTest` `candidates`); must stay the same function while the project is. */
  readonly loadCandidates: (workflowSlug: string, stepName: Step) => Promise<readonly AbTestCandidate[]>;
  /** Starts the replay; the screen closes the card once it resolves, and a failure is shown here, the card kept. */
  readonly onStart: (start: AbTestStart) => Promise<unknown>;
  readonly onDismiss: () => void;
}

// A workflow replays a step only where the engine does: an enabled step of the type a replay of that step stands in for.
const STEP_TYPE: Readonly<Record<Step, string>> = { build: 'agent', review: 'review' };
const STEPS = ['build', 'review'] as const satisfies readonly Step[];
const hasStep = (workflow: Workflow, step: Step): boolean => workflow.steps.some((each) => each.enabled && each.step_name === step && each.step_type === STEP_TYPE[step]);

interface Candidates {
  readonly slices: readonly AbTestCandidate[] | null;
  readonly error: string | null;
}

/** The candidates of one workflow step; null while they load (or while there is no step to read them for). */
function useCandidates(load: AbTestPickerCardProps['loadCandidates'], workflowSlug: string | null, step: Step | null): Candidates | null {
  const key = workflowSlug === null || step === null ? null : `${workflowSlug}\n${step}`;
  const [read, setRead] = useState<(Candidates & { readonly key: string }) | null>(null);
  useEffect(() => {
    if (key === null || workflowSlug === null || step === null) return undefined;
    let live = true;
    load(workflowSlug, step).then(
      (slices) => live && setRead({ key, slices, error: null }),
      (failure: unknown) => live && setRead({ key, slices: null, error: messageOf(failure) }),
    );
    return () => void (live = false);
  }, [load, key, workflowSlug, step]);
  return read !== null && read.key === key ? read : null;
}

/** What the owner has chosen so far, and what that makes of the workflows and slices on offer. */
function usePicker({ workflows, mentioned, loadCandidates }: Pick<AbTestPickerCardProps, 'workflows' | 'mentioned' | 'loadCandidates'>) {
  const delivery = useMemo(() => (workflows ?? []).filter((workflow) => workflow.kind === 'delivery'), [workflows]);
  const [slug, setSlug] = useState<string | null>(null);
  const [wantedStep, setWantedStep] = useState<Step>('build');
  const [route, setRoute] = useState<LeadRoute>(DEFAULT_ROUTE);
  const [ticked, setTicked] = useState<readonly SliceId[]>(() => mentioned.slice(0, ABTEST_MAX_SLICES));
  const workflow = delivery.find((each) => each.slug === slug) ?? delivery[0];
  const available = workflow === undefined ? [] : STEPS.filter((step) => hasStep(workflow, step));
  const step = available.includes(wantedStep) ? wantedStep : (available[0] ?? null);
  const read = useCandidates(loadCandidates, workflow?.slug ?? null, step);
  // a mentioned slice that cannot be replayed here is simply not offered, so only listed ones count
  const chosen = (read?.slices ?? []).filter((slice) => ticked.includes(slice.sliceId)).map((slice) => slice.sliceId);
  const toggle = (sliceId: SliceId, on: boolean) => setTicked(on ? [...chosen, sliceId] : chosen.filter((each) => each !== sliceId));
  return { delivery, workflow, available, step, wantedStep, setSlug, setWantedStep, route, setRoute, read, chosen, toggle };
}

type Picker = ReturnType<typeof usePicker>;

/** Starting the replay on what is chosen: ready once a challenger and at least one slice are, and why it failed when it did. */
function useStarter({ workflow, step, route, read, chosen }: Picker, onStart: AbTestPickerCardProps['onStart']) {
  const [starting, setStarting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const ready = workflow !== undefined && step !== null && route.runner !== '' && route.model !== '' && (read?.slices?.length ?? 0) > 0 && !starting;
  const start = async () => {
    if (!ready) return;
    setFailure(null);
    setStarting(true);
    const challenger = { runner: route.runner, model: route.model, ...(isEffort(route.effort) ? { effort: route.effort } : {}) };
    try {
      await onStart({ workflowSlug: workflow.slug, stepName: step, challenger, ...(chosen.length > 0 ? { sliceIds: chosen } : {}) });
    } catch (error) {
      setFailure(messageOf(error));
    } finally {
      setStarting(false);
    }
  };
  return { ready, starting, failure, start };
}

/**
 * Above the composer: sets up a replay A/B test (`/abtest`) in one place: a delivery workflow's `build` or `review`
 * step, the challenger route, and up to three finished slices to replay it on. Escape or Dismiss closes it.
 */
export function AbTestPickerCard({ workflows, providers, onPickerOpenChange, mentioned, loadCandidates, onStart, onDismiss }: AbTestPickerCardProps) {
  const picker = usePicker({ workflows, mentioned, loadCandidates });
  const { ready, starting, failure, start } = useStarter(picker, onStart);
  const { workflow, chosen } = picker;
  return (
    <section
      aria-label="A/B test"
      className="text-sm"
      onKeyDown={(event) => {
        // an Escape that closed a menu inside the card is already handled
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        event.preventDefault();
        onDismiss();
      }}
    >
      <Panel
        title={
          <>
            <Icon name="flask-conical" className="text-primary" />
            <span className="code shrink-0 text-primary">/abtest</span>
            <span className="small min-w-0 truncate font-normal text-muted-foreground">Replay a challenger model on finished slices</span>
          </>
        }
        actions={<CardAction icon="x" label="Dismiss (Esc)" onClick={onDismiss} />}
      >
      <PanelRow top className="flex-col items-stretch gap-3">
        {workflows === null ? (
          <p role="status" className="caption flex items-center gap-2 text-muted-foreground">
            <Icon name="loader-circle" size={14} className="motion-safe:animate-spin" /> Loading workflows…
          </p>
        ) : workflow === undefined ? (
          <p className="caption text-muted-foreground">This project has no delivery workflow to replay.</p>
        ) : (
          <Setup picker={picker} workflow={workflow} providers={providers} onPickerOpenChange={onPickerOpenChange} />
        )}
        {failure !== null && (
          <p role="alert" className="caption break-words text-destructive">
            {failure}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 max-md:flex-col-reverse max-md:items-stretch max-md:[&>button]:h-11 max-md:[&>button]:w-full">
          <span className="caption text-muted-foreground">
            {chosen.length === 0 ? `None ticked: the latest finished slices replay (up to ${ABTEST_MAX_SLICES})` : `${chosen.length} of ${ABTEST_MAX_SLICES} slices`}
          </span>
          <Button variant="primary" size="sm" loading={starting} disabled={!ready} onClick={start}>
            Start replay
          </Button>
        </div>
      </PanelRow>
      </Panel>
    </section>
  );
}

interface SetupProps {
  readonly picker: Picker;
  readonly workflow: Workflow;
  readonly providers: readonly Provider[];
  readonly onPickerOpenChange: (open: boolean) => void;
}

/** The workflow, its step, the challenger and the slices to replay on. */
function Setup({ picker, workflow, providers, onPickerOpenChange }: SetupProps) {
  const { delivery, available, step, wantedStep, route, read, chosen } = picker;
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Select value={workflow.slug} onValueChange={picker.setSlug}>
          <SelectTrigger size="sm" aria-label="Workflow" className="w-full min-w-0 sm:w-auto sm:max-w-56">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {delivery.map((each) => (
              <SelectItem key={each.slug} value={each.slug}>
                {each.title}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <SegmentedControl aria-label="Step" items={STEPS.map((each) => ({ value: each, label: each === 'build' ? 'Build' : 'Review', disabled: !available.includes(each) }))} value={step ?? wantedStep} onValueChange={(next) => picker.setWantedStep(next === 'review' ? 'review' : 'build')} />
        <span className="flex min-w-0 items-center gap-1.5 caption text-muted-foreground">
          Challenger
          <ModelPicker providers={providers} route={route} onChange={picker.setRoute} onOpenChange={onPickerOpenChange} />
        </span>
      </div>
      {!available.includes('review') && <p className="caption text-muted-foreground">{workflow.title} has no review step, so only its build can be replayed.</p>}
      {step === null ? (
        <p className="caption text-muted-foreground">{workflow.title} has no build or review step to replay.</p>
      ) : (
        <Slices read={read} step={step} ticked={chosen} full={chosen.length >= ABTEST_MAX_SLICES} onToggle={picker.toggle} />
      )}
    </>
  );
}

interface SlicesProps {
  readonly read: Candidates | null;
  readonly step: Step;
  readonly ticked: readonly SliceId[];
  readonly full: boolean;
  readonly onToggle: (sliceId: SliceId, on: boolean) => void;
}

/** The checklist of replayable slices: loading, failed, none, or each with a box (a fourth cannot be ticked). */
function Slices({ read, step, ticked, full, onToggle }: SlicesProps) {
  if (read === null) {
    return (
      <p role="status" className="caption flex items-center gap-2 text-muted-foreground">
        <Icon name="loader-circle" size={14} className="motion-safe:animate-spin" /> Loading finished slices…
      </p>
    );
  }
  if (read.error !== null || read.slices === null) {
    return (
      <p role="alert" className="caption break-words text-destructive">
        {read.error}
      </p>
    );
  }
  if (read.slices.length === 0) return <p className="caption text-muted-foreground">No finished slice has landed through this workflow’s {step} step yet.</p>;
  return (
    <ul aria-label="Slices to replay" className="flex max-h-40 flex-col divide-y divide-border overflow-y-auto rounded-md border border-border">
      {read.slices.map((slice) => {
        const on = ticked.includes(slice.sliceId);
        return (
          <li key={slice.sliceId}>
            <label className="flex min-h-11 min-w-0 cursor-pointer items-center gap-2 px-2 sm:pointer-fine:min-h-8">
              <Checkbox checked={on} disabled={!on && full} onCheckedChange={(next) => onToggle(slice.sliceId, next)} />
              {slice.code !== null && <span className="caption shrink-0 text-muted-foreground">{slice.code}</span>}
              <span className="min-w-0 flex-1 truncate">{slice.title}</span>
              {!slice.hasControl && <span className="caption shrink-0 text-muted-foreground">no Control</span>}
            </label>
          </li>
        );
      })}
    </ul>
  );
}
