import { useEffect, useState } from 'react';
import { MAIN_TARGET, type ProductView } from '../../../src/shared/contracts/product';
import type { Bridge } from '../bridge';
import { Button } from '../Button';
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

/** What is said under the control: whether it runs, where, and on what content. */
export function runLine(view: ProductView): string {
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
  return `${run.url ? `Running at ${run.url}` : 'Running'} · ${content}`;
}

/**
 * Home's "Run the product": pick what to run (main, or a milestone's work so far), start it, stop
 * it. One thing runs at a time. Until the project has a run recipe, the one step is to have Lead
 * work it out.
 */
export function RunControl({ view, actions }: { view: ProductView | undefined; actions: RunActions }) {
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
      <section className="run-control" aria-label="Run the product">
        <h3>Run the product</h3>
        <p className="rc-line">{view.problem ?? 'Relay does not know how to start this project yet. Lead can work it out once; after that, Start and Stop are here.'}</p>
        <div className="rc-row">
          <Button variant="primary" onClick={actions.setup}>
            Have Lead work it out
          </Button>
        </div>
      </section>
    );
  }
  // One line until there is something to say: what to run, and Start. Its state, its address and its log are
  // shown while it runs, and after a run that failed
  const quiet = !running && view.run?.state !== 'failed';
  return (
    <section className={`run-control${quiet ? ' rc-one' : ''}`} aria-label="Run the product">
      <div className="rc-row">
        <label className="rc-pick">
          <span>{quiet ? "Run" : "Run the product"}</span>
          <select value={target} disabled={!!running} onChange={(event) => setPicked(event.target.value)}>
            {offered.map((entry) => (
              <option key={entry.key} value={entry.key}>
                {entry.title}
              </option>
            ))}
          </select>
        </label>
        {running ? (
          <Button onClick={actions.stop}>Stop</Button>
        ) : (
          <Button variant="primary" onClick={() => actions.start(target)}>
            Start
          </Button>
        )}
      </div>
      {quiet ? null : (
        <p className={`rc-line rc-${view.run?.state ?? 'stopped'}`}>
          <i className="rc-dot" aria-hidden="true" />
          <span>{runLine(view)}</span>
        </p>
      )}
      <div className="rc-links" hidden={quiet}>
        {running?.state === 'running' && running.url ? (
          <Button variant="link" onClick={actions.open}>
            Open it
          </Button>
        ) : null}
        {view.run && view.run.state !== 'starting' ? (
          <Button variant="link" onClick={actions.log}>
            Show the log
          </Button>
        ) : null}
      </div>
    </section>
  );
}
