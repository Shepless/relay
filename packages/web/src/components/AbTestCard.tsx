import { parseSurfaceDetails } from '@relay-v3/contract';
import { OwnerSurface, TechnicalDetails } from './relay/OwnerSurface';
import type { AbTestArm, AbTestCard as AbTestRun, AbTestTrial, CostSource, RpcInput, RunId } from '@relay-v3/contract';
import { useState } from 'react';
import { controlSummary } from './abtest-scorecard';
import { API_VALUE_LABEL, costText, span } from './efficiency/format';
import { CardStatus, CardActions, CardError, InlineCard, useCardAction } from './InlineCard';
import { Button } from './relay/Button';
import { plainTitle } from './display-subject';
import { Icon } from './relay/Icon';
import { ModelBadge } from './relay/StepRunner';
import { StatusIcon, type StatusTone } from './relay/Status';

/** Where a challenger that won goes (`pipeline.abTest` `apply`). */
export type AbTestTarget = Extract<RpcInput<'pipeline.abTest'>, { op: 'apply' }>['target'];

/** What an A/B test card does, given by the screen that knows the project; a feed without them only shows the run. */
export interface AbTestActions {
  /** Stops the run (`pipeline.stop` `run`). */
  readonly stop: (runId: RunId) => Promise<unknown>;
  /** Settles an ended run (`pipeline.abTest` `apply`). */
  readonly apply: (runId: RunId, target: AbTestTarget) => Promise<unknown>;
  /** Opens a trial's Challenger transcript (a trial whose Challenger has a session). */
  readonly openTrial: (run: AbTestRun, trial: AbTestTrial) => void;
}

const RUN_STYLE: Readonly<Record<AbTestRun['state'], { readonly tone: StatusTone; readonly word: string }>> = {
  running: { tone: 'building', word: 'Running' },
  completed: { tone: 'completed', word: 'Completed' },
  failed: { tone: 'failed', word: 'Failed' },
  stopped: { tone: 'archived', word: 'Stopped' },
};

const TRIAL_TONE: Readonly<Record<AbTestTrial['status'], StatusTone>> = { pending: 'planned', running: 'building', completed: 'completed', failed: 'failed', stopped: 'archived' };
const TRIAL_WORD: Readonly<Record<AbTestTrial['status'], string>> = { pending: 'Pending', running: 'Running', completed: 'Completed', failed: 'Failed', stopped: 'Stopped' };

const DASH = '—';
const tenths = (value: number | null): string => (value === null ? DASH : value.toFixed(1));

type Slot = AbTestRun['challenger'];

/** The distinct models in `slots`, one badge each. */
function ModelCell({ slots }: { readonly slots: readonly Slot[] }) {
  const unique = new Map(slots.map((slot) => [JSON.stringify([slot.runner, slot.model, slot.effort]), slot]));
  if (unique.size === 0) return DASH;
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      {[...unique].map(([key, slot]) => (
        <ModelBadge key={key} model={slot.model} runner={slot.runner} effort={slot.effort ?? undefined} size={14} className="inline-flex min-w-0 items-center gap-1" />
      ))}
    </div>
  );
}

/** How one arm of a trial ended, in a word: a build passed or not; a review's verdict, or that it gave none. */
function armWord(arm: AbTestArm | null, step: AbTestRun['stepName']): string {
  if (arm === null) return DASH;
  if (step === 'build') return arm.passed ? 'Passed' : 'Failed';
  return arm.verdict?.replaceAll('_', ' ') ?? 'No verdict';
}

/**
 * A replay A/B test Lead or the owner started from this chat: the challenger route against the Control the slices' own
 * runs recorded, head to head, each trial (the Challenger's opens its transcript), and Stop while it runs or how to settle it
 * once it ended. The engine rewrites the one card in place.
 */
export function AbTestCard({ run, actions }: { readonly run: AbTestRun; readonly actions: AbTestActions | null }) {
  // the card is rewritten with its decision a moment after `apply` answers; until then the answer settles it
  const [applied, setApplied] = useState<AbTestTarget | null>(null);
  const running = run.state === 'running';
  const style = RUN_STYLE[run.state];
  const decided = run.decision?.target ?? applied;
  const workflowTitle = plainTitle(run.workflowTitle);
  const heading = <strong className="min-w-0 flex-1">{workflowTitle} · {run.stepName} model comparison</strong>;
  const details = (
    <>
      <Scorecard run={run} />
      <ol className="-mx-2 flex min-w-0 flex-col gap-0.5" aria-label="Trials">
        {run.trials.map((trial) => (
          <li key={trial.sliceId} className="min-w-0">
            <TrialRow trial={trial} step={run.stepName} onOpen={actions !== null && typeof trial.challenger?.sessionId === 'string' ? () => actions.openTrial(run, trial) : null} />
            {trial.challenger?.error && <TechnicalDetails details={trial.challenger.error} />}
          </li>
        ))}
      </ol>
    </>
  );
  if (run.state === 'failed' && decided === null) {
    return <div className="flex min-w-0 flex-col gap-2">
      {heading}
      <FailedTest run={run} actions={actions} onDismiss={() => setApplied('keep')} />
      {run.trials.length > 0 && details}
    </div>;
  }
  if (decided !== null) {
    const kept = decided === 'keep';
    const summary = kept ? workflowTitle : decided === 'project' ? 'Challenger for this project' : 'Challenger globally';
    return (
      <InlineCard label={kept ? 'Control kept' : 'Applied'} summary={summary} success>
        {heading}
        {details}
      </InlineCard>
    );
  }
  return (
    <InlineCard
      icon={<Icon name="flask-conical" />}
      badge={<>
        {heading}
        <CardStatus tone={style.tone}>{style.word}</CardStatus>
      </>}
    >
      {details}
      {actions && <RunActions runId={run.runId} running={running} actions={actions} onApplied={setApplied} />}
    </InlineCard>
  );
}

function FailedTest({ run, actions, onDismiss }: {
  run: AbTestRun;
  actions: AbTestActions | null;
  onDismiss: () => void;
}) {
  const action = useCardAction();
  const { sentence, details, highlights } = parseSurfaceDetails(run.error ?? '');
  const detail = details ?? sentence;
  return <>
    <OwnerSurface surface={{ code: 'abtest.failed', detail, highlights }}
      onDismiss={actions && !action.pending ? () => action.run(() => actions.apply(run.runId, 'keep'), onDismiss) : undefined} />
    <CardError error={action.error} />
  </>;
}

/** Stop while the run goes; once it ended, where the Challenger goes. One action at a time, and why it failed if it did. */
function RunActions({ runId, running, actions, onApplied }: { readonly runId: RunId; readonly running: boolean; readonly actions: AbTestActions; readonly onApplied: (target: AbTestTarget) => void }) {
  const action = useCardAction();
  const apply = (target: AbTestTarget) => action.run(() => actions.apply(runId, target), () => onApplied(target));
  return (
    <>
      <CardActions>
        {running ? (
          <Button size="sm" icon="square" disabled={action.pending} onClick={() => action.run(() => actions.stop(runId))}>
            {action.pending ? 'Stopping…' : 'Stop'}
          </Button>
        ) : (
          <>
            <Button variant="primary" icon="check" size="sm" disabled={action.pending} onClick={() => apply('project')}>
              Apply to project
            </Button>
            <Button size="sm" disabled={action.pending} onClick={() => apply('global')}>
              Apply globally
            </Button>
            <Button variant="ghost" size="sm" disabled={action.pending} onClick={() => apply('keep')}>
              Keep control
            </Button>
          </>
        )}
      </CardActions>
      <CardError error={action.error} />
    </>
  );
}

const COST_SOURCE = (source: CostSource | null): CostSource => source ?? 'unknown';

/** The two arms' totals side by side; a metric only one arm has (a Control's repairs) leaves the other's cell empty. */
function Scorecard({ run }: { readonly run: AbTestRun }) {
  const { summary, stepName, state } = run;
  const built = stepName === 'build';
  const completed = run.trials.filter(trial => trial.status === 'completed');
  const control = controlSummary(run);
  const { controls, baselineOnly } = control;
  const challengers = completed.filter(trial => trial.challenger !== null).length;
  const comparable = state === 'completed' && controls > 0 && controls === summary.completedTrials
    && challengers === controls && completed.length === controls;
  const lead = comparable ? summary.challengerPassed - summary.controlPassed : 0;
  const winner = 'font-semibold text-primary';
  const rows: readonly (readonly [string, string, string])[] = [
    [built ? 'Passed' : 'Verdicts', `${control.passed}/${controls}`, `${summary.challengerPassed}/${challengers}`],
    ['Avg duration', span(control.avgMs), span(summary.challengerAvgMs)],
    built ? ['Avg repairs', tenths(control.avgRepairs), DASH] : ['Avg findings', tenths(control.avgFindings), tenths(summary.challengerAvgFindings)],
  ];
  return (
    <table className="small w-full table-fixed tabular-nums [overflow-wrap:anywhere] [&_tr]:border-b [&_tr]:border-hairline">
      <caption className="sr-only">Control against Challenger</caption>
      <thead>
        <tr className="caption text-left text-muted-foreground">
          <th scope="col" className="w-[28%] py-1.5 font-normal">{summary.completedTrials}/{run.trials.length} trials</th>
          <th scope="col" className="font-medium">
            Control
            {baselineOnly && controls > 0 && <span className="block font-normal">Baseline</span>}
          </th>
          <th scope="col" className="font-medium">Challenger</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <th scope="row" className="caption py-1 text-left font-normal text-muted-foreground">Model</th>
          <td className="py-1"><ModelCell slots={run.trials.flatMap((trial) => (trial.control?.route ? [trial.control.route] : []))} /></td>
          <td className="py-1"><ModelCell slots={[run.challenger]} /></td>
        </tr>
        {rows.map(([label, recorded, challenger], index) => (
          <tr key={label}>
            <th scope="row" className="py-1 caption text-left font-normal text-muted-foreground">{label}</th>
            <td className={index === 0 && lead < 0 ? winner : undefined}>{controls ? recorded : DASH}</td>
            <td className={index === 0 && lead > 0 ? winner : undefined}>{challengers ? challenger : DASH}</td>
          </tr>
        ))}
        <tr>
          <th scope="row" className="py-1 caption text-left font-normal text-muted-foreground">{API_VALUE_LABEL}</th>
          {controls ? <CostCell usd={control.totalCostUsd} source={COST_SOURCE(control.costSource)} /> : <td>{DASH}</td>}
          {!challengers ? <td className="py-1 align-top">{DASH}</td> : <CostCell usd={summary.challengerTotalCostUsd} source={COST_SOURCE(summary.challengerCostSource)} />}
        </tr>
      </tbody>
    </table>
  );
}

function CostCell({ usd, source }: { readonly usd: number; readonly source: CostSource }) {
  return (
    <td className="py-1 align-top">
      <span className={source === 'unknown' ? 'text-muted-foreground' : undefined}>{costText(usd, source)}</span>
    </td>
  );
}

const ROW = 'flex min-h-11 w-full min-w-0 items-center gap-3 rounded-md px-2 py-1.5 text-left md:min-h-8';

/** A trial: how it stands, its slice, and how each arm did; it opens the Challenger's transcript once that has a session. */
function TrialRow({ trial, step, onOpen }: { readonly trial: AbTestTrial; readonly step: AbTestRun['stepName']; readonly onOpen: (() => void) | null }) {
  const title = plainTitle(trial.code === null ? trial.title : `${trial.code} ${trial.title}`);
  const done = trial.status === 'completed';
  const awaiting = trial.status === 'pending' || trial.status === 'running';
  const body = (
    <>
      <span role="img" aria-label={TRIAL_WORD[trial.status]} className="inline-flex">
        <StatusIcon tone={TRIAL_TONE[trial.status]} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="small truncate" title={title}>{title}</span>
        {(done || (awaiting && trial.control !== null)) && (
          <span className="caption flex min-w-0 flex-wrap tabular-nums gap-x-3 text-muted-foreground">
            <span>Control {armWord(trial.control, step)}</span>
            {done && <span>Challenger {armWord(trial.challenger, step)}</span>}
          </span>
        )}
      </span>
    </>
  );
  if (onOpen === null) return <div className={ROW}>{body}</div>;
  return (
    <Button variant="ghost" className={`${ROW} h-auto cursor-pointer justify-start font-normal`} onClick={onOpen} aria-label={`Open ${title} Challenger transcript`}>
      {body}
      <Icon name="chevron-right" className="text-muted-foreground" />
    </Button>
  );
}
