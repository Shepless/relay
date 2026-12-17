import type { AbTestArm, AbTestCard as AbTestRun, AbTestTrial, CostSource, RpcInput, RunId } from '@relay-v3/contract';
import { useState, type ReactNode } from 'react';
import { RelayLoader } from '../ui/relay-logo';
import { CostSourceBadge, costText } from './efficiency/CostSourceBadge';
import { routeOf, span } from './efficiency/format';
import { CardStatus, CardActions, CardError, InlineCard, pastOutcome, useCardAction } from './InlineCard';
import { Button } from './relay/Button';
import { plainTitle } from './display-subject';
import { Icon } from './relay/Icon';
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

const DECISION_WORD: Readonly<Record<AbTestTarget, string>> = {
  project: 'Challenger applied to this project',
  global: 'Challenger applied globally',
  keep: 'Control kept',
};

const DASH = '—';
const tenths = (value: number | null): string => (value === null ? DASH : value.toFixed(1));

const slotRoute = (slot: AbTestRun['challenger']): string => routeOf({ ...slot, effort: slot.effort ?? null, speed: slot.speed ?? null });

const orNull = (values: readonly (number | undefined)[]): number | null => {
  const known = values.filter((value): value is number => value !== undefined);
  return known.length === 0 ? null : known.reduce((sum, value) => sum + value, 0) / known.length;
};

/** One arm's side of the scorecard: how many it passed of how many it covers, its averages and what it cost. */
interface Totals {
  readonly passed: number;
  readonly of: number;
  readonly avgMs: number | null;
  readonly avgRepairs: number | null;
  readonly avgFindings: number | null;
  readonly costUsd: number;
  readonly costSource: CostSource | null;
}

/**
 * The Control's side. The engine's totals only cover completed trials, so before any has completed the Control's own
 * recorded runs (known from the start) stand in as its baseline; a test whose slices recorded no Control has none.
 */
function controlTotals({ summary, trials }: AbTestRun): Totals {
  const arms = summary.completedTrials > 0 ? [] : trials.flatMap((trial) => (trial.control === null ? [] : [trial.control]));
  if (arms.length === 0) {
    return { passed: summary.controlPassed, of: summary.completedTrials, avgMs: summary.controlAvgMs, avgRepairs: summary.controlAvgRepairs, avgFindings: summary.controlAvgFindings, costUsd: summary.controlTotalCostUsd, costSource: summary.controlCostSource };
  }
  // Arms with no cost source carry no cost, so only the known sources decide whether the total is mixed.
  const sources = new Set(arms.flatMap((arm) => (arm.costSource === null ? [] : [arm.costSource])));
  return {
    passed: arms.filter((arm) => arm.passed).length,
    of: arms.length,
    avgMs: arms.reduce((sum, arm) => sum + arm.durationMs, 0) / arms.length,
    avgRepairs: orNull(arms.map((arm) => arm.repairCount)),
    avgFindings: orNull(arms.map((arm) => arm.findingsCount)),
    costUsd: arms.reduce((sum, arm) => sum + arm.costUsd, 0),
    costSource: sources.size === 0 ? null : sources.size === 1 ? ([...sources][0] ?? null) : 'mixed',
  };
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
  const challenger = slotRoute(run.challenger);
  const controls = [...new Set(run.trials.flatMap((trial) => (trial.control?.route ? [slotRoute(trial.control.route)] : [])))];
  const route = controls.length === 0 ? `Challenger ${challenger}` : `Control ${controls.join(', ')} · Challenger ${challenger}`;
  return (
    <InlineCard
      icon={running ? <RelayLoader label="A/B test running" /> : <Icon name="Flask" />}
      badge={
        <>
          <CardStatus tone={style.tone}>{style.word}</CardStatus>
          <span className="caption ml-auto text-muted-foreground">
            {run.summary.completedTrials}/{run.trials.length} trials
          </span>
        </>
      }
      settled={decided === null ? undefined : settledOutcome(decided)}
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="label truncate" title={workflowTitle}>
          {workflowTitle} · {run.stepName}
        </span>
        <span className="caption truncate text-muted-foreground" title={route}>
          {route}
        </span>
      </div>
      <Scorecard run={run} />
      <ol className="-mx-2 flex min-w-0 flex-col gap-0.5" aria-label="Trials">
        {run.trials.map((trial) => (
          <li key={trial.sliceId} className="min-w-0">
            <TrialRow trial={trial} step={run.stepName} onOpen={actions !== null && typeof trial.challenger?.sessionId === 'string' ? () => actions.openTrial(run, trial) : null} />
          </li>
        ))}
      </ol>
      {run.error !== null && <p className="small break-words text-destructive">{run.error}</p>}
      {actions !== null && decided === null && <RunActions runId={run.runId} running={running} actions={actions} onApplied={setApplied} />}
    </InlineCard>
  );
}

const settledOutcome = (target: AbTestTarget): ReactNode =>
  target === 'keep' ? (
    pastOutcome(DECISION_WORD.keep)
  ) : (
    <>
      <Icon name="Check" className="text-success" />
      <span>{DECISION_WORD[target]}</span>
    </>
  );

/** Stop while the run goes; once it ended, where the Challenger goes. One action at a time, and why it failed if it did. */
function RunActions({ runId, running, actions, onApplied }: { readonly runId: RunId; readonly running: boolean; readonly actions: AbTestActions; readonly onApplied: (target: AbTestTarget) => void }) {
  const action = useCardAction();
  const apply = (target: AbTestTarget) => action.run(() => actions.apply(runId, target), () => onApplied(target));
  return (
    <>
      <CardActions>
        {running ? (
          <Button size="sm" icon="Stop" disabled={action.pending} onClick={() => action.run(() => actions.stop(runId))}>
            {action.pending ? 'Stopping…' : 'Stop'}
          </Button>
        ) : (
          <>
            <Button variant="primary" size="sm" disabled={action.pending} onClick={() => apply('project')}>
              Apply to this project
            </Button>
            <Button size="sm" disabled={action.pending} onClick={() => apply('global')}>
              Apply globally
            </Button>
            <Button size="sm" disabled={action.pending} onClick={() => apply('keep')}>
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
  const { summary, stepName } = run;
  const built = stepName === 'build';
  const control = controlTotals(run);
  // nothing of the Challenger is known until a trial completes, so it reads as pending rather than as zeros
  const pending = run.state === 'running' && summary.completedTrials === 0;
  const challenger = (value: string): string => (pending ? DASH : value);
  const rows: readonly (readonly [string, string, string])[] = [
    [built ? 'Passed' : 'Verdicts', `${control.passed}/${control.of}`, challenger(`${summary.challengerPassed}/${summary.completedTrials}`)],
    ['Avg duration', span(control.avgMs), challenger(span(summary.challengerAvgMs))],
    built ? ['Avg repairs', tenths(control.avgRepairs), DASH] : ['Avg findings', tenths(control.avgFindings), challenger(tenths(summary.challengerAvgFindings))],
  ];
  return (
    <table className="small w-full table-fixed">
      <caption className="sr-only">Control against Challenger</caption>
      <thead>
        <tr className="caption text-left text-muted-foreground">
          <th scope="col" className="w-[28%] font-normal" />
          <th scope="col" className="font-medium">Control</th>
          <th scope="col" className="font-medium">Challenger</th>
        </tr>
      </thead>
      <tbody className="tabular-nums">
        {rows.map(([label, control, challenger]) => (
          <tr key={label}>
            <th scope="row" className="py-1 caption text-left font-normal text-muted-foreground">{label}</th>
            <td className="py-1">{control}</td>
            <td className="py-1">{challenger}</td>
          </tr>
        ))}
        <tr>
          <th scope="row" className="py-1 caption text-left font-normal text-muted-foreground">Cost</th>
          <CostCell usd={control.costUsd} source={COST_SOURCE(control.costSource)} />
          {pending ? <td className="py-1 align-top">{DASH}</td> : <CostCell usd={summary.challengerTotalCostUsd} source={COST_SOURCE(summary.challengerCostSource)} />}
        </tr>
      </tbody>
    </table>
  );
}

function CostCell({ usd, source }: { readonly usd: number; readonly source: CostSource }) {
  return (
    <td className="py-1 align-top">
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
        <span className={source === 'unknown' ? 'text-muted-foreground' : undefined}>{costText(usd, source)}</span>
        <CostSourceBadge source={source} />
      </div>
    </td>
  );
}

const ROW = 'flex min-h-11 w-full min-w-0 items-center gap-3 rounded-md px-2 py-1.5 text-left md:min-h-8';

/** A trial: how it stands, its slice, and how each arm did; it opens the Challenger's transcript once that has a session. */
function TrialRow({ trial, step, onOpen }: { readonly trial: AbTestTrial; readonly step: AbTestRun['stepName']; readonly onOpen: (() => void) | null }) {
  const title = plainTitle(trial.code === null ? trial.title : `${trial.code} ${trial.title}`);
  const body = (
    <>
      <span role="img" aria-label={TRIAL_WORD[trial.status]} className="inline-flex">
        <StatusIcon tone={TRIAL_TONE[trial.status]} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="small truncate" title={title}>{title}</span>
        {trial.status === 'completed' && (
          <span className="caption flex min-w-0 flex-wrap tabular-nums gap-x-3 text-muted-foreground">
            <span>Control {armWord(trial.control, step)}</span>
            <span>Challenger {armWord(trial.challenger, step)}</span>
          </span>
        )}
        {typeof trial.challenger?.error === 'string' && <span className="caption line-clamp-2 break-words text-destructive">{trial.challenger.error}</span>}
      </span>
    </>
  );
  if (onOpen === null) return <div className={ROW}>{body}</div>;
  return (
    <Button variant="ghost" className={`${ROW} h-auto cursor-pointer justify-start font-normal`} onClick={onOpen} aria-label={`Open ${title} Challenger transcript`}>
      {body}
      <Icon name="CaretRight" className="text-muted-foreground" />
    </Button>
  );
}
