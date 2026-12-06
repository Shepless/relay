import { useState } from 'react';
import { MAIN_TARGET, type ProductRefresh, type ProductService, type ProductStart, type ProductStep } from '../../../../src/shared/contracts/product';
import { failedWhen, portFound, serviceQuiet, staleSaid, stepTime } from '../../../../src/shared/runStart';
import { Button, StepRow, StepSub } from '../../kit';
import type { Running } from '../../next/RunControl';
import { serviceSaid } from '../model';
import type { ProductActions } from '../Product';
import { StatusDot } from '../Slices';

/** One step of a start (the kit's `StepRow`): its mark, its name (and its short command), its time; under it, its latest line, or the services it starts. */
export function StartStep({ step, now, services, starting, onPick }: { step: ProductStep; now: number; services: ProductService[]; starting: boolean; onPick(name: string): void }) {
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
export function ServiceRows({ services, starting, onPick }: { services: ProductService[]; starting: boolean; onPick(name: string): void }) {
  return (
    <>
      {services.map((service) => {
        const said = serviceSaid(service);
        return (
          <div
            key={service.name}
            className="run-svc"
            role="button"
            tabIndex={0}
            title="Its state and live log"
            onClick={() => onPick(service.name)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onPick(service.name);
              }
            }}
          >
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
export function StartFailed({ project, start, running, act }: { project: string; start: ProductStart; running: Running; act: ProductActions }) {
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
export function RefreshFailed({ refresh, act }: { refresh: ProductRefresh; act: ProductActions }) {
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
