import { useEffect, useState } from 'react';
import { MAIN_TARGET, type ProductView } from '../../../src/shared/contracts/product';
import type { Bridge } from '../bridge';
import { Box, Button, Field, Hint, Label, Line, Mark, Spinner } from '../kit';
import type { useFeedback } from '../feedback';
import { useQuery } from '../query';

/** What the control's buttons do: each one request to the host. */
export interface RunActions {
  start(target: string): void;
  stop(): void;
  open(): void;
  log(): void;
  setup(): void;
}

/** The project's product: its recipe, what can be run, and what is running, kept fresh. */
export function useProduct(bridge: Bridge): ProductView | undefined {
  return useQuery(bridge, async () => {
    const answer = await bridge.host('host.run.get', {});
    return answer.ok ? answer.value : undefined;
  }, { tables: ['product_runs', 'milestones', 'worktrees'], everyMs: 5000 }).value;
}

export function runActions(bridge: Bridge, tell: ReturnType<typeof useFeedback>['tell']): RunActions {
  return {
    start: (target) => void bridge.host('host.run.start', { target }).then((answer) => tell(answer)),
    stop: () => void bridge.host('host.run.stop', {}).then((answer) => tell(answer)),
    open: () => void bridge.host('host.run.open', {}),
    log: () => void bridge.host('host.run.log', {}),
    setup: () => void bridge.host('host.run.setup', {}).then((answer) => tell(answer, 'Lead is working it out, in a chat of its own.')),
  };
}

/** What a target is called: a slice by its number and title when the roadmap knows it, else as the engine names it. */
export type TargetNames = ReadonlyMap<string, string>;
export const targetName = (view: ProductView, key: string, names?: TargetNames): string => names?.get(key) ?? view.targets.find((entry) => entry.key === key)?.title ?? key;

/** What is said under the control: whether it runs, where, what it is when it is not merged yet, and on what content. */
export function runLine(view: ProductView, names?: TargetNames): string {
  const run = view.run;
  if (!run || run.state === 'stopped') {
    return 'Not running.';
  }
  if (run.state === 'starting') {
    return 'Starting…';
  }
  if (run.state === 'failed') {
    return `It did not start: ${run.reason ?? 'no reason was given'}.`;
  }
  const content = run.target === MAIN_TARGET ? 'on your own content' : run.copied ? 'on a copy of your content' : 'starting empty: Relay does not know where this project keeps its content';
  // (a slice under review is not merged anywhere: said, so it is never taken for the product as it is)
  const what = run.target.startsWith('slice:') ? ` · ${targetName(view, run.target, names).replace(/ \(your review\)$/, '')}, not merged yet` : '';
  return `${run.url ? `Running at ${run.url}` : 'Running'}${what} · ${content}`;
}

/**
 * Home's "Run the product": pick what to run (main, a milestone's work so far, or a slice that waits for your review), start it, stop
 * it. One thing runs at a time. Until the project has a run recipe, the one step is to have Lead
 * work it out.
 */
export function RunControl({ view, actions, names }: { view: ProductView | undefined; actions: RunActions; /** Slices by their number and title. */ names?: TargetNames }) {
  const running = view?.run && (view.run.state === 'running' || view.run.state === 'starting') ? view.run : undefined;
  const [picked, setPicked] = useState<string | undefined>();
  // What is running is what is picked; a milestone that is gone (merged) falls back to main
  const offered = view?.targets ?? [];
  const target = running?.target ?? (picked && offered.some((entry) => entry.key === picked) ? picked : (view?.run?.target && offered.some((entry) => entry.key === view.run?.target) ? view.run.target : MAIN_TARGET));
  useEffect(() => {
    if (running) {
      setPicked(running.target);
    }
  }, [running?.target]);
  if (!view) {
    return null;
  }
  if (!view.recipe) {
    return (
      <Box tight>
        <Label>Run the product</Label>
        <Hint>{view.problem ?? 'Relay does not know how to start this project yet. Lead can work it out once; after that, Start and Stop are here.'}</Hint>
        <Line>
          <Button variant="primary" onClick={actions.setup}>
            Have Lead work it out
          </Button>
        </Line>
      </Box>
    );
  }
  // One line until there is something to say: what to run, and Start. Its state, its address and its log are
  // shown while it runs, and after a run that failed
  const quiet = !running && view.run?.state !== 'failed';
  const state = view.run?.state ?? 'stopped';
  return (
    <Box tight>
      <Line>
        <Field name="Run" inline>
          <select className="k-input" aria-label="What to run" value={target} disabled={!!running} onChange={(event) => setPicked(event.target.value)}>
            {offered.map((entry) => (
              <option key={entry.key} value={entry.key}>
                {names?.get(entry.key) ?? entry.title}
              </option>
            ))}
          </select>
        </Field>
        {running ? (
          <Button onClick={actions.stop}>Stop</Button>
        ) : (
          <Button variant="primary" onClick={() => actions.start(target)}>
            Start
          </Button>
        )}
      </Line>
      {quiet ? null : (
        <Line>
          {state === 'starting' ? <Spinner /> : <Mark of={state === 'running' ? 'done' : state === 'failed' ? 'bad' : 'next'} />}
          <span className="k-hint k-grow">{runLine(view, names)}</span>
        </Line>
      )}
      {quiet ? null : (
        <Line>
          {running?.state === 'running' && running.url ? (
            <Button to size="sm" onClick={actions.open}>
              Open it
            </Button>
          ) : null}
          {view.run && view.run.state !== 'starting' ? (
            <Button variant="quiet" size="sm" icon="output" onClick={actions.log}>
              Show the log
            </Button>
          ) : null}
        </Line>
      )}
    </Box>
  );
}
