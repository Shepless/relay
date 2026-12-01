import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { MAIN_TARGET, type ProductRefresh, type ProductService, type ProductStart, type ProductStep, type RunRecipe } from '../../../src/shared/contracts/product';
import { parseRefresh, refreshDid, refreshText, whenOf } from '../../../src/shared/refresh';
import { clockOf, failedWhen, portFound, staleSaid, serviceQuiet, slowOf, slowRest, startIntro, stepTime, tookOf } from '../../../src/shared/runStart';
import type { Bridge } from '../bridge';
import { ActionBar, PageTitle } from '../inside';
import { About, BarActions, Button, Code, Facts, Field, Label, Setting, Settings, StepClock, StepRow, StepRows, StepSub, Switch, TextInput } from '../kit';
import type { Running } from '../next/RunControl';
import { useNow } from '../ui';
import { useView } from '../views';
import { runSaid, serviceSaid } from './model';
import { StatusDot } from './Slices';

/**
 * Run (named Product until 2026-11-29; docs/plans/relay-app.md, B.3a and B.3b; the approved design's Product screens): each project's running
 * product has its own place: one page (the owner, 2026-11-29), its state said once with Open in browser, Restart and
 * Start or Stop; its services; your data; how it runs. A service's live log, the backups with Restore, and how it runs
 * in full each open in place, with a way back.
 *
 * While it starts (docs/design/mockups/run-starting.html, signed off 2026-11-30): the clock and how long the last
 * start took; the steps of its start, each with its time and latest line, its services under the step that starts
 * them; past the usual time, one line on what it still waits for. A start that failed: what failed, what Lead found,
 * the last lines, and buttons that say what they do; Stop stays while it left services running.
 *
 * Whether it runs is the engine's one rule (`ProductRuns.standing`): one started outside Relay is running too
 * ("Running · started outside Relay"), with Open, Restart and Stop, never Start. Every word of a start is
 * `src/shared/runStart.ts`'s; a service's, `serviceSaid`. What was added lately is not listed here (the owner,
 * 2026-11-30): that is the Project page's Done.
 */
export type ProductPick = { page: 'overview' } | { page: 'how' } | { page: 'backups' } | { page: 'service'; name: string };

/** What a page of Product can do, each one request to the host, answered with how it went. */
export interface ProductActions {
  restart(): Promise<void>;
  backupNow(): Promise<void>;
  restore(id: string): Promise<void>;
  restartService(name: string): Promise<void>;
  /** "Let Lead fix it, then start again" (and, for its port, "Let Lead free the port, then start"). */
  fix?(): Promise<void>;
  /** How it runs › Save: refused with why, and which field. */
  saveRecipe?(recipe: RunRecipe): Promise<{ problem: string | null; field?: string }>;
  /** "Restart it with the new command". */
  restartNew?(): Promise<void>;
}

/** The address without its scheme: "127.0.0.1:3000". */
const hostOf = (url: string | null | undefined) => (url ?? '').replace(/^https?:\/\//, '').replace(/\/$/, '');
const timeOf = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
const dayOf = (at: number) => {
  const date = new Date(at);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  const same = (a: Date, b: Date) => a.toDateString() === b.toDateString();
  return `${same(date, today) ? 'Today' : same(date, yesterday) ? 'Yesterday' : date.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })} ${timeOf(at)}`;
};
const sizeOf = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${Math.round(bytes / 1e6)} MB` : bytes >= 1e3 ? `${Math.round(bytes / 1e3)} KB` : `${bytes} bytes`);

/** Run: its one page, and the pages it opens in place (a service, the backups, how it runs). */
export function ProductPage({ bridge, project, running, services, picked, onPick, act, now: given }: { bridge: Bridge; project: string; running: Running; services: ProductService[]; picked: ProductPick; onPick(pick: ProductPick): void; act: ProductActions; /** The time now (a test, a mock-up); else read every second while it starts. */ now?: number }) {
  const view = running.view;
  // (the start's clock: read every second while it starts, and only then)
  const ticking = useNow(running.now.state === 'starting' && given === undefined, 1000);
  const now = given ?? ticking;
  const [restarting, setRestarting] = useState(false);
  const doRestart = () => {
    if (restarting) {
      return;
    }
    setRestarting(true);
    void act.restart().finally(() => setRestarting(false));
  };
  if (!view) {
    return <p className="rl-muted rl-mid">Loading…</p>;
  }
  if (!view.recipe) {
    return (
      <>
        <PageTitle>Run</PageTitle>
        <ActionBar>
          <BarActions actions={[{ label: 'Ask Lead to set it up', primary: true, run: () => running.setup() }]} />
        </ActionBar>
        <div className="rl-mid rl-empty">
          <b>Relay doesn’t know how to run {project} yet</b>
          <p className="rl-muted">{view.problem ?? 'Lead can work out the start and stop commands, the address and where your data lives, once. After that you start and stop it here.'}</p>
        </div>
      </>
    );
  }
  if (picked.page === 'service') {
    const service = services.find((one) => one.name === picked.name);
    return service ? <ServicePage bridge={bridge} project={project} service={service} running={running} act={act} /> : <p className="rl-muted rl-mid">That service is not running any more.</p>;
  }
  if (picked.page === 'backups') {
    return <BackupsPage project={project} running={running} act={act} />;
  }
  if (picked.page === 'how') {
    return <HowPage project={project} recipe={view.recipe} running={running} act={act} />;
  }
  // Overview: the one page (the owner, 2026-11-29): its state once, with its buttons; then its services, your data
  // and how it runs, a short part each, whose details open in place
  const state = running.now.state;
  const on = state === 'running';
  const run = view.run;
  // (Relay's own start, step by step: shown while it starts, and after it failed)
  const start = run?.start && (state === 'starting' ? run.state === 'starting' : state === 'failed' ? !!run.start.failure : false) ? run.start : undefined;
  const failure = state === 'failed' ? start?.failure : undefined;
  // (the same word as the pill on the Project page: the one way the running state is said, `runSaid`)
  const { word, note } = runSaid({ state, url: null, outside: on && run?.outside, goneAt: state === 'stopped' ? run?.goneAt : undefined });
  // (the services that went wrong: one that finished its job is not one of them, `serviceSaid`)
  const failed = services.filter((service) => serviceSaid(service).failed);
  const backups = view.backups ?? [];
  const knows = !!view.recipe.content?.length || !!view.recipe.backup;
  const pick = (name: string) => onPick({ page: 'service', name });
  // (a failed start can leave services up: Stop stays, and says how many)
  const left = services.filter((service) => service.state === 'running' || service.state === 'starting').length;
  const after = (): ReactNode => {
    if (state === 'starting' && start) {
      return (
        <StepClock time={clockOf(now - start.beganAt)} more={start.lastGoodMs ? `last start took ${tookOf(start.lastGoodMs)}` : undefined} />
      );
    }
    if (failure && start) {
      return <span className="rl-muted">{failure.kind === 'port' ? dayOf(failure.at).toLowerCase() : `after ${clockOf(failure.at - start.beganAt)}`}</span>;
    }
    if (on) {
      const took = !run?.outside && run?.start?.tookMs ? ` · started in ${tookOf(run.start.tookMs)}` : '';
      return (
        <span className="k-line">
          {run?.url ? <Code>{hostOf(run.url)}</Code> : null}
          {note ? <span className="rl-muted">{note}</span> : run?.startedAt ? <span className="rl-muted">since {timeOf(run.startedAt)}{took}</span> : null}
        </span>
      );
    }
    return note ? <span className="rl-muted">{note}</span> : undefined;
  };
  const rest = (
    <div className="run-rest">
      <Label>Your data</Label>
      <div className="k-line">
        <span className="rl-muted">{!knows ? 'Relay doesn’t know where your data is yet, so nothing is backed up.' : backups.length ? `${backups.length} ${backups.length === 1 ? 'backup' : 'backups'} kept · the last ${dayOf(backups[0].at).toLowerCase()}` : 'No backups yet. One is taken before the next piece of work reaches it.'}</span>
        <Button size="sm" onClick={() => onPick({ page: 'backups' })}>
          {knows ? 'Backups' : 'Set it up'}
        </Button>
      </div>
      <Label>How it runs</Label>
      <div className="k-line">
        <span className="rl-muted" title={view.recipe.start}>
          From your project folder, with its own start command{view.recipe.url ? `, at ${hostOf(view.recipe.url)}` : ''}. Slices appear in it as they’re added.
        </span>
        <Button size="sm" onClick={() => onPick({ page: 'how' })}>
          Details
        </Button>
      </div>
    </div>
  );
  const slow = state === 'starting' && start ? slowOf(start, services, now, run?.url ?? null) : undefined;
  const intro = state === 'starting' && start ? startIntro(project, start) : undefined;
  return (
    <>
      {/* (its state is the page's name, said once; beside it, where and since when, or the start's clock) */}
      <PageTitle after={after()}>{word}</PageTitle>
      {/* (the approved design's three, side by side while it runs: nothing of it is rare, and none hides under More) */}
      <ActionBar>
        {on && run?.url ? (
          <Button icon="link-external" onClick={() => running.open()}>
            Open in browser
          </Button>
        ) : null}
        {on ? (
          <Button disabled={restarting} title="Stops it with its stop command, then starts it again from your project" onClick={doRestart}>
            {restarting ? 'Restarting…' : 'Restart'}
          </Button>
        ) : null}
        {on || state === 'starting' || (failure && left) ? (
          <Button icon="debug-stop" title={failure ? `Stops the ${left} ${left === 1 ? 'service' : 'services'} this start left running` : 'Stops it with its stop command'} onClick={() => running.stop()}>
            Stop
          </Button>
        ) : failure ? null : (
          <Button variant="primary" icon="play" disabled={state === 'stopping'} onClick={() => running.start(MAIN_TARGET)}>
            Start
          </Button>
        )}
      </ActionBar>
      {intro ? (
        <p className="run-intro">
          {intro.lead}
          {intro.now ? (
            <>
              {' '}Now: <b>{intro.now}</b>.
            </>
          ) : null}
          {intro.after ? ` ${intro.after}` : ''}
        </p>
      ) : null}
      {slow ? (
        <div className="run-slow">
          <span className="rl-dot rl-dot-needs" aria-hidden="true" />
          <span>
            Slower than last time. Still waiting for <b>{slow.waitsFor}</b>
            {slowRest(slow)}
          </span>
          {slow.service ? (
            <Button variant="quiet" size="sm" onClick={() => pick(slow.service as string)}>
              {slow.service}’s output
            </Button>
          ) : null}
        </div>
      ) : null}
      {failure && start ? <StartFailed project={project} start={start} running={running} act={act} /> : null}
      {on || state === 'starting' || failure || state === 'stopping' ? null : <p className="rl-muted">Start it to try {project} as it is now, with your real data.</p>}
      {state === 'failed' && !failure && run?.reason ? (
        <section className="k-box k-box-bad">
          <h3>It did not start: {run.reason}</h3>
          <div className="k-line">
            <BarActions actions={[{ label: 'See what it printed', run: () => running.log() }]} />
          </div>
        </section>
      ) : null}
      {failed.length && on ? (
        <section className="k-box k-box-bad">
          <h3>{failed.map((service) => service.name).join(', ')} stopped</h3>
          <p className="rl-muted">The rest of the product is running. Its log says why it stopped.</p>
          <div className="k-line">
            <BarActions actions={[{ label: 'See its log', run: () => pick(failed[0].name) }]} />
          </div>
        </section>
      ) : null}
      {on && run?.start?.note && !run.outside ? <p className="rl-muted">{run.start.note}</p> : null}
      {/* (brought up to date by itself after a merge: its one quiet line, or the failure box) */}
      {on && view.refresh ? view.refresh.failure ? <RefreshFailed refresh={view.refresh} act={act} /> : <p className="rl-muted run-refreshed">{view.refresh.line}</p> : null}
      {start && (state === 'starting' || failure) ? (
        <StepRows label="The start, step by step">
          {start.steps.map((step, index) => (
            <StartStep key={index} step={step} now={now} services={services} starting={state === 'starting'} onPick={pick} />
          ))}
        </StepRows>
      ) : services.length ? (
        <>
          <Label>Services</Label>
          <div className="run-svcs run-svcs-plain">
            <ServiceRows services={services} starting={false} onPick={pick} />
          </div>
        </>
      ) : null}
      {rest}
    </>
  );
}

/** One step of a start (the kit's `StepRow`): its mark, its name (and its short command), its time; under it, its latest line, or the services it starts. */
function StartStep({ step, now, services, starting, onPick }: { step: ProductStep; now: number; services: ProductService[]; starting: boolean; onPick(name: string): void }) {
  const state = step.state === 'failed' ? 'bad' : step.state === 'skipped' ? 'ahead' : step.state;
  const host = step.address ? step.name.replace(/^Wait for (.+) to answer$/, '$1') : '';
  const shows = step.state !== 'ahead' && step.state !== 'skipped';
  const listed = step.services && services.length > 0 && shows;
  return (
    <StepRow state={state} name={step.name} shown={step.shown} time={stepTime(step, now)}>
      {listed ? (
        <div className="run-svcs">
          <ServiceRows services={services} starting={starting} onPick={onPick} />
        </div>
      ) : null}
      <StepSub line={!listed && shows ? step.line : null} wait={step.state === 'now' ? (step.address ? `${host} does not answer yet` : 'waiting for it to finish') : null} />
    </StepRow>
  );
}

/** The product's services, a row each: how it stands, its name, its port, its word, and the latest line it printed. Each opens its live log. */
function ServiceRows({ services, starting, onPick }: { services: ProductService[]; starting: boolean; onPick(name: string): void }) {
  return (
    <>
      {services.map((service) => {
        const said = serviceSaid(service);
        return (
          <div key={service.name} className="run-svc" role="button" tabIndex={0} title="Its state and live log" onClick={() => onPick(service.name)} onKeyDown={(event) => (event.key === 'Enter' || event.key === ' ') && onPick(service.name)}>
            <StatusDot tone={said.tone} />
            <span className="run-svc-name">{service.name}</span>
            <span className="run-svc-port">{service.port ? `:${service.port}` : ''}</span>
            <span className={`run-svc-word${said.failed ? ' bad' : ''}`}>{said.word}</span>
            {service.line ? (
              <span className="run-line" title={service.line}>
                {service.line}
              </span>
            ) : (
              <span className="run-line run-line-none">{serviceQuiet(service, starting)}</span>
            )}
          </div>
        );
      })}
    </>
  );
}

/**
 * A start that failed (never a bare Retry): what failed and where; what Lead found when it read the output (or, for a
 * port in use, what Relay found); the last lines; and buttons that say what they do.
 */
function StartFailed({ project, start, running, act }: { project: string; start: ProductStart; running: Running; act: ProductActions }) {
  const failure = start.failure;
  if (!failure) {
    return null;
  }
  const port = failure.kind === 'port' && failure.holder;
  return (
    <section className="k-box k-box-bad rl-failure">
      <div className="k-line">
        <span className="k-chip k-chip-accent k-chip-bad">Failed</span>
        <span className="k-hint">{failedWhen(start)}</span>
      </div>
      <h3>{failure.what}</h3>
      {failure.before ? <p className="rl-muted">{staleSaid(failure.before)}</p> : null}
      {port ? <p className="rl-muted">Relay looks at the port before it starts anything, so nothing of {project} was started.</p> : null}
      {start.note ? <p className="rl-muted">{start.note}</p> : null}
      <div className="rl-tried">
        <div className="k-label">
          <span>{port ? 'What Relay found' : 'What Lead found'}</span>
        </div>
        <div className="rl-tried-row">
          <b>{port ? 'Relay' : 'Lead'}</b>
          {port ? (
            <p>{portFound(port)}</p>
          ) : failure.looking ? (
            <p className="k-line">
              <span className="k-spin" aria-hidden="true" />
              Reading what it printed…
            </p>
          ) : (
            <p>{failure.found ?? 'No agent could read it. The last lines are below.'}</p>
          )}
        </div>
      </div>
      {failure.lines ? (
        <details className="k-fold" open>
          <summary>
            <b>The output</b>
            <span className="rl-muted">{failure.service ? `the last lines ${failure.service} printed` : 'the last lines it printed'}</span>
          </summary>
          <pre className="rl-out">{failure.lines}</pre>
        </details>
      ) : null}
      {failure.looking ? null : port ? (
        <div className="k-line">
          <Button variant="primary" title={`Lead checks what the program is and stops it only if it belongs to ${project}; otherwise it says so`} onClick={() => act.fix?.()}>
            Let Lead free the port, then start
          </Button>
          <Button title="Once you have closed that program" onClick={() => running.start(MAIN_TARGET)}>
            Start it again
          </Button>
        </div>
      ) : (
        <div className="k-line">
          <Button variant="primary" title={`Lead finds what stops it and sends the fix through a slice, then starts ${project} again`} onClick={() => act.fix?.()}>
            Let Lead fix it, then start again
          </Button>
          <Button title="Runs its start command again, unchanged" onClick={() => running.start(MAIN_TARGET)}>
            Start it again as it is
          </Button>
          <Button variant="quiet" onClick={() => running.log()}>
            Open the full output
          </Button>
        </div>
      )}
    </section>
  );
}

/**
 * A refresh after a merge that failed, in the same box as a start that failed (never a bare Retry): what failed, what
 * Lead found when it read it, the last lines, and buttons that say what they do.
 */
function RefreshFailed({ refresh, act }: { refresh: ProductRefresh; act: ProductActions }) {
  const [restarting, setRestarting] = useState(false);
  const failure = refresh.failure;
  if (!failure) {
    return null;
  }
  const doRestart = () => {
    if (restarting) {
      return;
    }
    setRestarting(true);
    void act.restart().finally(() => setRestarting(false));
  };
  return (
    <section className="k-box k-box-bad rl-failure">
      <div className="k-line">
        <span className="k-chip k-chip-accent k-chip-bad">Failed</span>
        <span className="k-hint">the refresh after {refresh.after} merged</span>
      </div>
      <h3>{failure.what}</h3>
      {refresh.did.length ? <p className="rl-muted">Done before it failed: {refresh.did.join(', ')}.</p> : null}
      <div className="rl-tried">
        <div className="k-label">
          <span>What Lead found</span>
        </div>
        <div className="rl-tried-row">
          <b>Lead</b>
          {failure.looking ? (
            <p className="k-line">
              <span className="k-spin" aria-hidden="true" />
              Reading what it printed…
            </p>
          ) : (
            <p>{failure.found ?? 'No agent could read it. The last lines are below.'}</p>
          )}
        </div>
      </div>
      {failure.lines ? (
        <details className="k-fold" open>
          <summary>
            <b>The output</b>
            <span className="rl-muted">the last lines it printed</span>
          </summary>
          <pre className="rl-out">{failure.lines}</pre>
        </details>
      ) : null}
      {failure.looking ? null : (
        <div className="k-line">
          <Button variant="primary" title="Lead finds what stops the refresh and puts it right, then brings the product up to date" onClick={() => act.fix?.()}>
            Let Lead fix the refresh
          </Button>
          <Button disabled={restarting} title="Stops it with its stop command, then starts it again from your project: it runs the new code" onClick={doRestart}>
            {restarting ? 'Restarting…' : 'Restart it instead'}
          </Button>
        </div>
      )}
    </section>
  );
}

/** The fields of how it runs that can be changed here: Start, Stop and Address, Backup and Restore when it has them, and After a merge. */
type RecipeField = 'start' | 'stop' | 'url' | 'backup' | 'restore' | 'refresh';

/**
 * How it runs, in full; Edit changes it in place (the owner, 2026-11-30: there was nowhere to change the start
 * command). Save goes through the engine's one check (`ProductRuns.saveRecipe`), the same as Lead's; a refusal is said
 * under its field, in one line. Saved while it runs, it offers to restart it with the new command.
 */
export function HowPage({ project, recipe, running, act, editing: startEditing, refusedAtFirst }: { project: string; recipe: RunRecipe; running: Running; act: ProductActions; /** Opened in its edit state, with a refusal already said (a test, a mock-up). */ editing?: boolean; refusedAtFirst?: { field?: string; problem: string } }) {
  const draftFrom = (source: RunRecipe): Record<RecipeField, string> => ({ start: source.start, stop: source.stop, url: source.url ?? '', backup: source.backup ?? '', restore: source.restore ?? '', refresh: refreshText(source.refresh) });
  const [editing, setEditing] = useState(!!startEditing);
  const [draft, setDraft] = useState<Record<RecipeField, string>>(() => draftFrom(recipe));
  const [refused, setRefused] = useState<{ field?: string; problem: string } | undefined>(refusedAtFirst);
  const [saved, setSaved] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const doRestartNew = () => {
    if (restarting || !act.restartNew) {
      return;
    }
    setRestarting(true);
    void act.restartNew().finally(() => setRestarting(false));
  };
  const fields: [RecipeField, string][] = [['start', 'Start'], ['stop', 'Stop'], ['url', 'Address'], ...(recipe.backup ? ([['backup', 'Backup']] as [RecipeField, string][]) : []), ...(recipe.restore ? ([['restore', 'Restore']] as [RecipeField, string][]) : [])];
  const save = async () => {
    // (After a merge, one rule a line; left empty where it had rules or said none: none needed)
    const read = parseRefresh(draft.refresh);
    if (read.problem) {
      setRefused({ field: 'refresh', problem: read.problem });
      return;
    }
    const refresh = read.rules ?? (recipe.refresh ? [] : undefined);
    const next: RunRecipe = { ...recipe, start: draft.start.trim(), stop: draft.stop.trim(), url: draft.url.trim() || undefined, backup: draft.backup.trim() || undefined, restore: draft.restore.trim() || undefined, refresh };
    const answer = await act.saveRecipe?.(next);
    if (answer?.problem) {
      setRefused({ field: answer.field, problem: answer.problem });
      return;
    }
    setRefused(undefined);
    setEditing(false);
    setSaved(true);
  };
  if (editing) {
    return (
      <>
        <PageTitle>How it runs</PageTitle>
        <ActionBar>
          <BarActions actions={[{ label: 'Cancel', run: () => (setEditing(false), setRefused(undefined)) }, { label: 'Save', primary: true, run: save }]} />
        </ActionBar>
        <About where={`${project} · kept in Relay’s records for this project`} heading={`How ${project} runs`}>
          Relay checks each command before it is saved, without running it.
        </About>
        <div className="k-stack">
          {fields.map(([field, name]) => (
            <Field key={field} name={name}>
              <TextInput label={name} value={draft[field]} onChange={(value) => setDraft({ ...draft, [field]: value })} />
              {refused && (refused.field === field || (!refused.field && field === 'start')) ? <span className="run-refused">{refused.problem}</span> : null}
            </Field>
          ))}
          <Field name="After a merge" help="Done by itself to the running product after each merge that changes those files. One rule a line: the paths, then run a command, restart services, or restart all; after #, what it does in a few words.">
            <textarea className="k-input" rows={3} aria-label="After a merge" value={draft.refresh} placeholder="backend/scripts/*.py: run scripts/dev/reload-daemons.sh # reloaded the daemons" onChange={(event) => setDraft({ ...draft, refresh: event.target.value })} />
            {refused?.field === 'refresh' ? <span className="run-refused">{refused.problem}</span> : null}
          </Field>
        </div>
      </>
    );
  }
  return (
    <>
      <PageTitle>How it runs</PageTitle>
      <ActionBar>
        <BarActions actions={[{ label: 'Change with Lead', title: 'Opens a chat with Lead: it tries new commands before saving them', run: () => running.setup() }, { label: 'Edit', run: () => (setDraft(draftFrom(recipe)), setRefused(undefined), setEditing(true), setSaved(false)) }]} />
      </ActionBar>
      <About where={`${project} · worked out by Lead, kept in Relay’s records for this project`} heading={`How ${project} runs`} />
      {saved && running.now.state === 'running' ? (
        <div className="k-line">
          <span className="rl-muted">Saved. The product still runs with the command before.</span>
          <Button variant="primary" disabled={restarting} title="Stops it, then starts it with the new command; if that fails, the one before is put back" onClick={doRestartNew}>
            {restarting ? 'Restarting…' : 'Restart it with the new command'}
          </Button>
        </div>
      ) : null}
      <Facts
        rows={[
          ['Start', <Code key="start">{recipe.start}</Code>],
          ['Stop', <Code key="stop">{recipe.stop}</Code>],
          ['Address', recipe.url ? <Code key="url">{recipe.url}</Code> : 'none'],
          ['Runs from', 'your project folder, with its live reload: slices appear as they’re added'],
          ['Your data', recipe.content?.length ? recipe.content.join(', ') : recipe.backup ? 'a database, backed up with its own command' : 'not listed'],
          ...(recipe.backup ? ([['Backed up with', <Code key="backup">{recipe.backup}</Code>]] as [string, ReactElement][]) : []),
          ...(recipe.restore ? ([['Restored with', <Code key="restore">{recipe.restore}</Code>]] as [string, ReactElement][]) : []),
          [
            'After a merge',
            !recipe.refresh ? (
              'not set yet: Lead works it out the first time a merge changes files while it runs'
            ) : !recipe.refresh.length ? (
              'nothing: it reloads by itself'
            ) : (
              <span key="refresh" className="k-stack">
                {recipe.refresh.map((rule, index) => (
                  <span key={index} className="k-line">
                    <Code>{whenOf(rule).join(', ')}</Code>
                    <span>{refreshDid(rule)}</span>
                  </span>
                ))}
              </span>
            ),
          ],
        ]}
      />
      <p className="rl-muted">Edit changes it here; Relay checks each command before it is saved. Or ask Lead: it tries the new commands before saving them.</p>
    </>
  );
}

/** A service of the product: its state, port and live log, newest last, followed while Follow is on. */
function ServicePage({ bridge, project, service, running, act }: { bridge: Bridge; project: string; service: ProductService; running: Running; act: ProductActions }) {
  const live = useView<{ log: string }>(bridge, `serviceLog:${service.name}`);
  const [follow, setFollow] = useState(true);
  const [held, setHeld] = useState<string | undefined>();
  const [restarting, setRestarting] = useState(false);
  const log = follow ? live?.log : held;
  const box = useRef<HTMLPreElement>(null);
  // (followed: the newest line stays in sight)
  useEffect(() => {
    if (follow && box.current) {
      box.current.scrollTop = box.current.scrollHeight;
    }
  }, [follow, log]);
  const doRestart = () => {
    if (restarting) {
      return;
    }
    setRestarting(true);
    void act.restartService(service.name).finally(() => setRestarting(false));
  };
  const run = running.view?.run;
  const stands = serviceSaid(service);
  return (
    <>
      <PageTitle>{service.name}</PageTitle>
      <ActionBar>
        <BarActions actions={[{ label: restarting ? 'Restarting…' : 'Restart', disabled: restarting, run: doRestart }]} />
      </ActionBar>
      <About where={`${project} · ${service.name === 'app' ? 'the product, as one service' : 'a service of the product'}`} heading={service.name} />
      {stands.failed ? (
        <section className="k-box k-box-bad">
          <h3>{stands.word}</h3>
          <p className="rl-muted">Its log below says why. Restart starts it again.</p>
        </section>
      ) : null}
      <Facts
        rows={[
          [
            'State',
            <span key="state" className="k-line">
              <StatusDot tone={stands.tone} />
              {stands.word}
            </span>,
          ],
          ...(service.port ? ([['Port', <Code key="port">{String(service.port)}</Code>]] as [string, ReactElement][]) : []),
          ...(run?.startedAt ? ([['Started', `${timeOf(run.startedAt)}${new Date(run.startedAt).toDateString() === new Date().toDateString() ? ' today' : ''}`]] as [string, string][]) : []),
        ]}
      />
      <Label
        end={
          <span className="k-line">
            <span className="rl-muted">Follow</span>
            <Switch label="Follow the log" on={follow} onChange={(on) => (setFollow(on), setHeld(on ? undefined : live?.log))} />
          </span>
        }
      >
        {service.name === 'app' ? 'What starting it printed · newest last' : 'Log · newest last'}
      </Label>
      <pre ref={box} className="rl-svclog" aria-label="Log">
        {log === undefined ? 'Reading its log…' : log.trim() || 'It has printed nothing yet.'}
      </pre>
    </>
  );
}

/** Your data › Backups: what is backed up and how, Back up now, and Restore for each of the last 10. */
function BackupsPage({ project, running, act }: { project: string; running: Running; act: ProductActions }) {
  const recipe = running.view?.recipe;
  const backups = running.view?.backups ?? [];
  const knows = !!recipe?.content?.length || !!recipe?.backup;
  const [backingUp, setBackingUp] = useState(false);
  const [restoring, setRestoring] = useState<string | null>(null);
  const doBackup = () => {
    if (backingUp) {
      return;
    }
    setBackingUp(true);
    void act.backupNow().finally(() => setBackingUp(false));
  };
  const doRestore = (id: string) => {
    if (restoring) {
      return;
    }
    setRestoring(id);
    void act.restore(id).finally(() => setRestoring(null));
  };
  return (
    <>
      <PageTitle>Backups</PageTitle>
      <ActionBar>
        <BarActions actions={[knows ? { label: backingUp ? 'Backing up…' : 'Back up now', disabled: backingUp || !!restoring, run: doBackup } : { label: 'Ask Lead where your data is', primary: true, run: () => running.setup() }]} />
      </ActionBar>
      <About where={`${project} · your data`} heading="Backups">
        Taken before each new piece of work reaches the running product, so a change that damages your data can be undone. The last 10 are kept.
      </About>
      {knows ? (
        <Facts
          rows={[
            ['What is backed up', recipe?.content?.length ? recipe.content.join(', ') : 'its database'],
            ['How', recipe?.backup ? <Code key="how">{recipe.backup}</Code> : 'the files are copied'],
            ['Kept in', 'Relay’s own folder for this project (backups)'],
          ]}
        />
      ) : (
        <section className="k-box k-box-needs">
          <h3>Relay doesn’t know where your data is yet</h3>
          <p className="rl-muted">Lead can find where the product keeps it (files, or a database with its own backup command) and add it to how the product runs. Until then nothing is backed up.</p>
        </section>
      )}
      {knows ? (
        backups.length ? (
          <Settings>
            {backups.map((backup) => (
              <Setting key={backup.id} name={dayOf(backup.at)} help={`${backup.why} · ${sizeOf(backup.bytes)}`}>
                <BarActions actions={[{ label: restoring === backup.id ? 'Restoring…' : 'Restore', disabled: backingUp || !!restoring, run: () => doRestore(backup.id) }]} />
              </Setting>
            ))}
          </Settings>
        ) : (
          <p className="rl-muted">No backups yet. The first is taken before the next piece of work reaches the product, or now with Back up now.</p>
        )
      ) : null}
    </>
  );
}
