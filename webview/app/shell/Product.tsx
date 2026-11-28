import { useEffect, useRef, useState, type ReactElement } from 'react';
import { MAIN_TARGET, type ProductBackup, type ProductService } from '../../../src/shared/contracts/product';
import type { Bridge } from '../bridge';
import { ActionBar, PageTitle } from '../inside';
import { About, BarActions, Button, Code, Facts, Label, PaneBar, Panel, Setting, Settings, Switch } from '../kit';
import type { Running } from '../next/RunControl';
import { useView } from '../views';
import { inGroup, type SliceEntry } from './model';
import { SliceItem, StatusDot } from './Slices';

/**
 * Product (docs/plans/relay-app.md, B.3a and B.3b; the approved design's Product screens): each project's running
 * product has its own place. Its list: Overview, Your data › Backups, Set-up › How it runs, and its Services; its
 * pages: running or not and at which address, with Open in browser, Restart and Start or Stop; what is in it and what
 * is coming; each service's state, port and live log; the backups of the owner's data with Restore; and how it runs.
 */
export type ProductPick = { page: 'overview' } | { page: 'how' } | { page: 'backups' } | { page: 'service'; name: string };

/** What a page of Product can do, each one request to the host, answered with how it went. */
export interface ProductActions {
  restart(): Promise<void>;
  backupNow(): Promise<void>;
  restore(id: string): Promise<void>;
  restartService(name: string): Promise<void>;
  /** Opens a slice's own page. */
  openSlice(specPath: string): void;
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
const toneOf = (state: ProductService['state']) => (state === 'running' ? 'done' : state === 'exited' ? 'bad' : state === 'starting' ? 'work' : 'quiet');
const serviceSays = (service: ProductService) => (service.state === 'running' ? 'Running' : service.state === 'exited' ? `Stopped${service.exitCode !== null ? ` · exit code ${service.exitCode}` : ''}` : service.state === 'starting' ? 'Starting' : 'Stopped');

/** How the product stands, in a line: "Running at 127.0.0.1:3000 · since 08:02", "Stopped", "Not set up yet". */
export function productLine(running: Running): string {
  const view = running.view;
  if (!view?.recipe) {
    return 'Not set up yet';
  }
  const state = running.now.state;
  const run = view.run;
  if (state === 'running') {
    return `Running${run?.url ? ` at ${hostOf(run.url)}` : ''}${run?.startedAt ? ` · since ${timeOf(run.startedAt)}` : ''}`;
  }
  return state === 'starting' ? 'Starting…' : state === 'stopping' ? 'Stopping…' : state === 'failed' ? 'It did not start' : 'Stopped';
}

/** Product's list, in the left pane. */
export function ProductList({ running, services, backups, picked, onPick }: { running: Running; services: ProductService[]; backups: ProductBackup[]; picked: ProductPick; onPick(pick: ProductPick): void }) {
  const recipe = running.view?.recipe;
  const same = (a: ProductPick, b: ProductPick) => a.page === b.page && (a.page !== 'service' || (b.page === 'service' && a.name === b.name));
  const row = (key: string, pick: ProductPick, tone: string, title: string, sub: string, how: { end?: string; titleMono?: boolean; subMono?: boolean } = {}) => (
    <button type="button" key={key} className="rl-item rl-item-slice" aria-current={same(picked, pick) ? 'true' : undefined} onClick={() => onPick(pick)}>
      <StatusDot tone={tone} />
      <b className={how.titleMono ? 'rl-mono' : undefined}>{title}</b>
      <span className="rl-ago rl-mono">{how.end ?? ''}</span>
      <span className={`rl-sub${how.subMono ? ' rl-mono rl-oneline' : ''}`} title={how.subMono ? sub : undefined}>
        {sub}
      </span>
    </button>
  );
  const up = services.filter((service) => service.state === 'running').length;
  return (
    <>
      <PaneBar title="Product" />
      <div className="k-panel k-panel-plain">
        <div className="k-pb">{row('overview', { page: 'overview' }, running.now.state === 'running' ? 'done' : running.now.state === 'failed' ? 'bad' : running.now.state === 'starting' || running.now.state === 'stopping' ? 'work' : 'quiet', 'Overview', productLine(running))}</div>
      </div>
      {recipe ? (
        <Panel plain title="Your data" open hint={backups.length ? `${backups.length} kept` : undefined}>
          {row('backups', { page: 'backups' }, backups.length ? 'done' : 'quiet', 'Backups', backups.length ? `${backups.length} kept · last ${dayOf(backups[0].at).toLowerCase()}` : 'None yet')}
        </Panel>
      ) : null}
      <Panel plain title="Set-up" open>
        {row('how', { page: 'how' }, 'quiet', 'How it runs', recipe ? recipe.start : 'not worked out yet', { subMono: !!recipe })}
      </Panel>
      {services.length ? (
        <Panel plain title="Services" open hint={`${up} of ${services.length} running`}>
          {services.map((service) => row(`service:${service.name}`, { page: 'service', name: service.name }, toneOf(service.state), service.name, serviceSays(service), { end: service.port ? `:${service.port}` : undefined, titleMono: true }))}
        </Panel>
      ) : null}
    </>
  );
}

/** The page of whatever is picked in Product's list. */
export function ProductPage({ bridge, project, running, services, picked, onPick, act, entries, now }: { bridge: Bridge; project: string; running: Running; services: ProductService[]; picked: ProductPick; onPick(pick: ProductPick): void; act: ProductActions; entries: SliceEntry[]; now: number }) {
  const view = running.view;
  if (!view) {
    return <p className="rl-muted rl-mid">Loading…</p>;
  }
  if (!view.recipe) {
    return (
      <>
        <PageTitle>Product</PageTitle>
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
    const recipe = view.recipe;
    return (
      <>
        <PageTitle>How it runs</PageTitle>
        <ActionBar>
          <BarActions actions={[{ label: 'Change with Lead', title: 'Opens a chat with Lead: it tries new commands before saving them', run: () => running.setup() }]} />
        </ActionBar>
        <About where={`${project} · worked out by Lead, kept in Relay’s records for this project`} heading={`How ${project} runs`} />
        <Facts
          rows={[
            ['Start', <Code key="start">{recipe.start}</Code>],
            ['Stop', <Code key="stop">{recipe.stop}</Code>],
            ['Address', recipe.url ? <Code key="url">{recipe.url}</Code> : 'none'],
            ['Runs from', 'your project folder, with its live reload: slices appear as they’re added'],
            ['Your data', recipe.content?.length ? recipe.content.join(', ') : recipe.backup ? 'a database, backed up with its own command' : 'not listed'],
            ...(recipe.backup ? ([['Backed up with', <Code key="backup">{recipe.backup}</Code>]] as [string, ReactElement][]) : []),
          ]}
        />
        <p className="rl-muted">To change any of this, ask Lead: it tries the new commands before saving them.</p>
      </>
    );
  }
  // Overview
  const state = running.now.state;
  const on = state === 'running';
  const run = view.run;
  const week = Date.now() - 7 * 86_400_000;
  const reached = entries.filter((entry) => entry.phase === 'done' && (entry.at ?? 0) > week).sort((a, b) => (b.at ?? 0) - (a.at ?? 0)).slice(0, 4);
  const coming = inGroup(entries, 'active');
  return (
    <>
      <PageTitle>Product</PageTitle>
      {/* (the approved design's three, side by side while it runs: nothing of it is rare, and none hides under More) */}
      <ActionBar>
        {on && run?.url ? <Button onClick={() => running.open()}>Open in browser</Button> : null}
        {on ? (
          <Button title="Stops it with its stop command, then starts it again from your project" onClick={() => act.restart()}>
            Restart
          </Button>
        ) : null}
        {on || state === 'starting' ? (
          <Button icon="debug-stop" onClick={() => running.stop()}>
            Stop
          </Button>
        ) : (
          <Button variant="primary" icon="play" disabled={state === 'stopping'} onClick={() => running.start(MAIN_TARGET)}>
            Start
          </Button>
        )}
      </ActionBar>
      <About
        where={`${project} · the running product`}
        heading={on ? `Running${run?.url ? ` at ${hostOf(run.url)}` : ''}` : state === 'starting' ? 'Starting…' : state === 'stopping' ? 'Stopping…' : state === 'failed' ? 'It did not start' : 'Stopped'}
      >
        {on ? `Since ${run?.startedAt ? timeOf(run.startedAt) : 'a moment ago'}, from your project as it is now. Slices appear in it as they’re added, through its live reload${view.backups !== undefined && view.recipe.content?.length ? '; your data is backed up before each one' : ''}.` : 'Start it to try your project as it is now, with your real data.'}
      </About>
      {state === 'failed' && run?.reason ? (
        <section className="k-box k-box-bad">
          <h3>It did not start: {run.reason}</h3>
          <div className="k-line">
            <BarActions actions={[{ label: 'See what it printed', run: () => running.log() }]} />
          </div>
        </section>
      ) : null}
      {services.some((service) => service.state === 'exited') && on ? (
        <section className="k-box k-box-bad">
          <h3>{services.filter((service) => service.state === 'exited').map((service) => service.name).join(', ')} stopped</h3>
          <p className="rl-muted">The rest of the product is running. Its log says why it stopped.</p>
          <div className="k-line">
            <BarActions actions={[{ label: 'See its log', run: () => onPick({ page: 'service', name: services.find((service) => service.state === 'exited')?.name as string }) }]} />
          </div>
        </section>
      ) : null}
      {services.length > 1 ? (
        <>
          <Label>Services</Label>
          <div className="rl-tiles">
            {services.map((service) => (
              <button type="button" key={service.name} className="rl-tile" onClick={() => onPick({ page: 'service', name: service.name })}>
                <StatusDot tone={toneOf(service.state)} />
                <span className="rl-mono">{service.name}</span>
                {service.port ? <span className="rl-muted rl-mono">:{service.port}</span> : null}
              </button>
            ))}
          </div>
        </>
      ) : null}
      <Label>What’s in it, newest first</Label>
      {reached.length ? (
        <div className="rl-plist">
          {reached.map((entry) => (
            <SliceItem key={entry.slice.specPath} entry={entry} onPick={act.openSlice} now={now} />
          ))}
        </div>
      ) : (
        <p className="rl-muted">Nothing added in the last 7 days.</p>
      )}
      {coming.length ? (
        <>
          <Label>Coming next</Label>
          <div className="rl-plist">
            {coming.map((entry) => (
              <SliceItem key={entry.slice.specPath} entry={entry} onPick={act.openSlice} now={now} />
            ))}
          </div>
        </>
      ) : null}
    </>
  );
}

/** A service of the product: its state, port and live log, newest last, followed while Follow is on. */
function ServicePage({ bridge, project, service, running, act }: { bridge: Bridge; project: string; service: ProductService; running: Running; act: ProductActions }) {
  const live = useView<{ log: string }>(bridge, `serviceLog:${service.name}`);
  const [follow, setFollow] = useState(true);
  const [held, setHeld] = useState<string | undefined>();
  const log = follow ? live?.log : held;
  const box = useRef<HTMLPreElement>(null);
  // (followed: the newest line stays in sight)
  useEffect(() => {
    if (follow && box.current) {
      box.current.scrollTop = box.current.scrollHeight;
    }
  }, [follow, log]);
  const run = running.view?.run;
  return (
    <>
      <PageTitle>{service.name}</PageTitle>
      <ActionBar>
        <BarActions actions={[{ label: 'Restart', run: () => act.restartService(service.name) }]} />
      </ActionBar>
      <About where={`${project} · ${service.name === 'app' ? 'the product, as one service' : 'a service of the product'}`} heading={service.name} />
      {service.state === 'exited' ? (
        <section className="k-box k-box-bad">
          <h3>Stopped{service.exitCode !== null ? ` · exit code ${service.exitCode}` : ''}</h3>
          <p className="rl-muted">Its log below says why. Restart starts it again.</p>
        </section>
      ) : null}
      <Facts
        rows={[
          [
            'State',
            <span key="state" className="k-line">
              <StatusDot tone={toneOf(service.state)} />
              {serviceSays(service)}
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
  return (
    <>
      <PageTitle>Backups</PageTitle>
      <ActionBar>
        <BarActions actions={[knows ? { label: 'Back up now', run: () => act.backupNow() } : { label: 'Ask Lead where your data is', primary: true, run: () => running.setup() }]} />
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
                <BarActions actions={[{ label: 'Restore', run: () => act.restore(backup.id) }]} />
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
