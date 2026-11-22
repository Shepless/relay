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
function useProduct(bridge: Bridge): { view: ProductView | undefined; reload(): Promise<void> } {
  // (read again the moment its record changes: a product that starts in a blink must not be shown as stopped for seconds after)
  const query = useQuery(bridge, async () => {
    const answer = await bridge.host('host.run.get', {});
    return answer.ok ? answer.value : undefined;
  }, { tables: ['product_runs', 'milestones', 'worktrees', 'slices'] });
  return { view: query.value, reload: query.reload };
}

function runActions(bridge: Bridge, tell: ReturnType<typeof useFeedback>['tell']): RunActions {
  return {
    start: (target) => void bridge.host('host.run.start', { target }).then((answer) => tell(answer)),
    stop: () => void bridge.host('host.run.stop', {}).then((answer) => tell(answer)),
    open: () => void bridge.host('host.run.open', {}),
    log: () => void bridge.host('host.run.log', {}),
    setup: () => void bridge.host('host.run.setup', {}).then((answer) => tell(answer, 'Lead is working it out, in a chat of its own.')),
  };
}

/**
 * The product's running state: THE one, for every button that starts or stops it (Home's Run, a slice's review
 * box, anything added later). Each of them is given this and draws from `now`; none keeps a state of its own, so a
 * click on one shows on all of them at once.
 */
export interface Running extends RunActions {
  view: ProductView | undefined;
  /** What is running, starting or stopping right now, and which target: the engine's word, with a click said the moment it is made. */
  now: { target: string | null; state: 'stopped' | 'starting' | 'running' | 'stopping' | 'failed' };
}

/** What was just clicked, until the engine's own word for it arrives. */
export type Asked = { what: 'start'; target: string } | { what: 'stop' } | undefined;

/** The one reading of the running state: the engine's while it starts or stops something, else a click not yet answered, else the engine's. */
export function nowOf(view: ProductView | undefined, asked: Asked): Running['now'] {
  const run = view?.run;
  if (run && (run.state === 'starting' || run.state === 'stopping')) {
    return { target: run.target, state: run.state };
  }
  if (asked) {
    return asked.what === 'start' ? { target: asked.target, state: 'starting' } : { target: run?.target ?? null, state: 'stopping' };
  }
  return { target: run?.target ?? null, state: run?.state ?? 'stopped' };
}

/** The running state from a view and its actions, with nothing just clicked: for a screen drawn from fixed data. */
export const runningOf = (view: ProductView | undefined, actions: RunActions, asked?: Asked): Running => ({ ...actions, view, now: nowOf(view, asked) });

/** The product's running state, kept in one place for the whole app (see `Running`). Called once, by the shell. */
export function useRunning(bridge: Bridge, tell: ReturnType<typeof useFeedback>['tell'], more: Partial<RunActions> = {}): Running {
  const { view, reload } = useProduct(bridge);
  const [asked, setAsked] = useState<Asked>();
  const base = runActions(bridge, tell);
  // A click is shown at once, and stays shown until the start or stop has ended AND how the product now stands has
  // been read: never dropped in between, where the button would fall back to what it said before the click
  const settle = (answer: Parameters<typeof tell>[0]) => void reload().then(() => (setAsked(undefined), tell(answer)), () => (setAsked(undefined), tell(answer)));
  return {
    ...base,
    ...more,
    start: (target) => (setAsked({ what: 'start', target }), void bridge.host('host.run.start', { target }).then(settle)),
    stop: () => (setAsked({ what: 'stop' }), void bridge.host('host.run.stop', {}).then(settle)),
    view,
    now: nowOf(view, asked),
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
  if (run.state === 'starting' || run.state === 'stopping') {
    return `${run.state === 'starting' ? 'Starting' : 'Stopping'} ${targetName(view, run.target, names).replace(/ \((your review|in progress|what is merged)\)$/, '')}…`;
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
export function RunControl({ run, names }: { /** The app's one running state, with what starts and stops it. */ run: Running; /** Slices by their number and title. */ names?: TargetNames }) {
  const { view, now } = run;
  const actions = run;
  // (the run as it is shown: the engine's record of it, standing as the one running state says)
  const shown = view?.run || now.state !== 'stopped' ? { ...(view?.run ?? { url: null, reason: null, copied: false, startedAt: 0 }), target: now.target ?? view?.run?.target ?? MAIN_TARGET, state: now.state } : null;
  const running = shown && shown.state !== 'stopped' && shown.state !== 'failed' ? shown : undefined;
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
  const state = now.state;
  // (under way: its start or stop command is running, or was just asked for)
  const moving: 'start' | 'stop' | undefined = state === 'starting' ? 'start' : state === 'stopping' ? 'stop' : undefined;
  const quiet = state === 'stopped';
  return (
    <Box tight>
      <Line>
        <Field name="Run" inline>
          <select className="k-input" aria-label="What to run" value={target} disabled={!!running || !!moving} onChange={(event) => setPicked(event.target.value)}>
            {offered.map((entry) => (
              <option key={entry.key} value={entry.key}>
                {names?.get(entry.key) ?? entry.title}
              </option>
            ))}
          </select>
        </Field>
        {moving ? (
          <Button disabled>
            <Spinner /> {moving === 'start' ? 'Starting…' : 'Stopping…'}
          </Button>
        ) : running ? (
          <Button onClick={actions.stop}>Stop</Button>
        ) : (
          <Button variant="primary" onClick={() => actions.start(target)}>
            Start
          </Button>
        )}
      </Line>
      {quiet ? null : (
        <Line>
          {moving ? <Spinner /> : <Mark of={state === 'running' ? 'done' : state === 'failed' ? 'bad' : 'next'} />}
          <span className="k-hint k-grow">{runLine({ ...view, run: shown }, names)}</span>
        </Line>
      )}
      {quiet ? null : (
        <Line>
          {running?.state === 'running' && running.url ? (
            <Button to size="sm" onClick={actions.open}>
              Open it
            </Button>
          ) : null}
          {view.run && !moving ? (
            <Button variant="quiet" size="sm" icon="output" onClick={actions.log}>
              Show the log
            </Button>
          ) : null}
        </Line>
      )}
    </Box>
  );
}
